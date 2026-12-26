import crypto from 'node:crypto';
import { Errors } from '../../utils/errors.js';
import { estimateEtaSeconds } from '../../utils/geo.js';
import { validateLatLng, validateOptionalPositiveNumber } from '../../utils/validate.js';
import { ORDER_STATUS, validateTransition } from './state-machine.js';

function shortId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function hashPayload(payload) {
  const canonical = JSON.stringify({
    restaurant_id: payload.restaurant_id || null,
    items: payload.items || [],
    total: payload.total ?? null,
    dropoff: payload.dropoff || null,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function createOrdersService({ db, config, locationStore, hub, surgeService, onOrderReady }) {
  function recordEvent({ orderId, eventType, fromStatus = null, toStatus = null, actorId = null, actorRole = null, metadata = null }) {
    db.prepare(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      orderId,
      eventType,
      fromStatus,
      toStatus,
      actorId,
      actorRole,
      metadata ? JSON.stringify(metadata) : null,
      Date.now(),
    );
  }

  function serializeOrder(row, { includeTimeline = true } = {}) {
    if (!row) return null;
    const riderLoc = row.assigned_rider_id ? locationStore?.getRiderLocation(row.assigned_rider_id) : null;
    const restaurant = db
      .prepare('SELECT id, name, cuisine, lat, lng FROM restaurants WHERE id = ?')
      .get(row.restaurant_id);
    const riderRow = row.assigned_rider_id
      ? db.prepare('SELECT id, name, vehicle_type, capacity, active_orders, status FROM riders WHERE id = ?').get(row.assigned_rider_id)
      : null;

    let items = [];
    try {
      items = JSON.parse(row.items_json || '[]');
    } catch {
      items = [];
    }

    const timeline = includeTimeline
      ? db
          .prepare('SELECT event_type, from_status, to_status, actor_role, metadata_json, created_at FROM order_events WHERE order_id = ? ORDER BY id ASC')
          .all(row.id)
          .map((e) => ({
            event_type: e.event_type,
            from_status: e.from_status,
            to_status: e.to_status,
            actor_role: e.actor_role,
            metadata: e.metadata_json ? JSON.parse(e.metadata_json) : null,
            created_at: e.created_at,
          }))
      : undefined;

    return {
      id: row.id,
      status: row.status,
      total: Number(row.total),
      subtotal: Number(row.subtotal),
      delivery_fee: Number(row.delivery_fee),
      surge_multiplier: Number(row.surge_multiplier),
      currency: row.currency,
      payment_status: row.payment_status,
      customer_id: row.customer_id,
      restaurant_id: row.restaurant_id,
      restaurant_name: restaurant?.name || row.restaurant_id,
      assigned_rider_id: row.assigned_rider_id,
      rider: riderRow
        ? {
            id: riderRow.id,
            name: riderRow.name,
            vehicle_type: riderRow.vehicle_type,
            capacity: riderRow.capacity,
            active_orders: riderRow.active_orders,
            status: riderLoc?.status || riderRow.status,
          }
        : null,
      rider_location: riderLoc,
      batch_id: row.batch_id,
      idempotency_key: row.idempotency_key,
      items,
      pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
      dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
      delivery_address: row.delivery_address,
      eta_seconds: row.eta_seconds,
      promised_eta_seconds: row.promised_eta_seconds,
      delay_reason: row.delay_reason,
      cancel_reason: row.cancel_reason,
      version: row.version,
      placed_at: row.placed_at,
      paid_at: row.paid_at,
      accepted_at: row.accepted_at,
      ready_at: row.ready_at,
      assigned_at: row.assigned_at,
      picked_up_at: row.picked_up_at,
      delivered_at: row.delivered_at,
      cancelled_at: row.cancelled_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      ...(includeTimeline ? { timeline } : {}),
    };
  }

  function createOrder({ body, idempotencyKey, actor }) {
    if (!['customer', 'admin'].includes(actor.role)) {
      throw Errors.forbidden('Only customers or admins can place orders');
    }

    const key =
      typeof idempotencyKey === 'string' && idempotencyKey.trim().length > 0
        ? idempotencyKey.trim()
        : null;
    if (!key) {
      throw Errors.badRequest(
        'MISSING_IDEMPOTENCY_KEY',
        'Idempotency-Key header is required when creating an order',
      );
    }

    // Resolve restaurant (fallback to first seeded restaurant if omitted? No — require valid id or check!)
    const restaurantId = body.restaurant_id;
    if (!restaurantId || typeof restaurantId !== 'string') {
      throw Errors.badRequest('VALIDATION_ERROR', 'restaurant_id is required', { field: 'restaurant_id' });
    }
    const restaurant = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(restaurantId);
    if (!restaurant) {
      throw Errors.notFound('Restaurant', 'RESTAURANT_NOT_FOUND');
    }

    const customerId = actor.role === 'admin' && body.customer_id ? body.customer_id : actor.userId;

    const rawItems = Array.isArray(body.items) ? body.items : [];
    const items = rawItems.map((item, idx) => {
      const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : `Item ${idx + 1}`;
      const qty = Number.isInteger(item?.qty) && item.qty > 0 ? item.qty : Number.isInteger(item?.quantity) && item.quantity > 0 ? item.quantity : 1;
      const price = validateOptionalPositiveNumber(item?.price ?? 150, `items[${idx}].price`, 150);
      return { name, qty, price };
    });

    const pickupLat = body.pickup?.lat ?? restaurant.lat;
    const pickupLng = body.pickup?.lng ?? restaurant.lng;
    validateLatLng(pickupLat, pickupLng, 'pickup');

    const dropoffLat = body.dropoff?.lat ?? body.dropoff_lat ?? restaurant.lat + 0.012;
    const dropoffLng = body.dropoff?.lng ?? body.dropoff_lng ?? restaurant.lng + 0.012;
    validateLatLng(dropoffLat, dropoffLng, 'dropoff');

    const requestHash = hashPayload({
      restaurant_id: restaurantId,
      items,
      total: body.total,
      dropoff: { lat: dropoffLat, lng: dropoffLng },
    });

    // Fast path idempotency check
    const existing = db
      .prepare('SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ?')
      .get(customerId, key);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw Errors.conflict(
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different order payload',
        );
      }
      return { order: serializeOrder(existing), replayed: true };
    }

    const computedSubtotal =
      items.length > 0
        ? Math.round(items.reduce((sum, i) => sum + i.price * i.qty, 0) * 100) / 100
        : validateOptionalPositiveNumber(body.total, 'total', 250);

    const surgeMultiplier = surgeService
      ? surgeService.getSurgeForLocation(pickupLat, pickupLng).multiplier
      : 1.0;

    const deliveryFee = Math.round(35 * surgeMultiplier * 100) / 100;
    const total =
      typeof body.total === 'number' && Number.isFinite(body.total) && body.total >= 0
        ? Math.round(body.total * 100) / 100
        : Math.round((computedSubtotal + deliveryFee) * 100) / 100;

    const etaSeconds = estimateEtaSeconds({
      status: ORDER_STATUS.PLACED,
      pickupLat,
      pickupLng,
      dropoffLat,
      dropoffLng,
      surgeMultiplier,
    });

    const now = Date.now();
    const orderId = shortId('ord');

    try {
      db.runInTransaction(() => {
        db.prepare(
          `INSERT INTO orders (
             id, customer_id, restaurant_id, idempotency_key, request_hash,
             status, payment_status, subtotal, surge_multiplier, delivery_fee, total, currency,
             items_json, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, delivery_address,
             eta_seconds, promised_eta_seconds, version, placed_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'PLACED', 'PENDING', ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        ).run(
          orderId,
          customerId,
          restaurantId,
          key,
          requestHash,
          computedSubtotal,
          surgeMultiplier,
          deliveryFee,
          total,
          JSON.stringify(items),
          pickupLat,
          pickupLng,
          dropoffLat,
          dropoffLng,
          body.delivery_address || null,
          etaSeconds,
          Math.max(1200, etaSeconds + 300),
          now,
          now,
          now,
        );

        recordEvent({
          orderId,
          eventType: 'ORDER_PLACED',
          toStatus: ORDER_STATUS.PLACED,
          actorId: actor.userId,
          actorRole: actor.role,
          metadata: { total, surge_multiplier: surgeMultiplier, idempotency_key: key },
        });
      });
    } catch (err) {
      // Concurrent race on identical (customer_id, idempotency_key)
      if (String(err.message).includes('UNIQUE constraint')) {
        const winner = db
          .prepare('SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ?')
          .get(customerId, key);
        if (winner) {
          if (winner.request_hash !== requestHash) {
            throw Errors.conflict(
              'IDEMPOTENCY_CONFLICT',
              'Idempotency-Key was already used with a different order payload',
            );
          }
          return { order: serializeOrder(winner), replayed: true };
        }
      }
      throw err;
    }

    const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    const serialized = serializeOrder(row);

    hub?.publishOrder(orderId, 'status_changed', {
      order_id: orderId,
      status: serialized.status,
      payment_status: serialized.payment_status,
      eta_seconds: serialized.eta_seconds,
      order: serialized,
    });
    hub?.publishOps('order_created', serialized);

    return { order: serialized, replayed: false };
  }

  function getOrderById(orderId, actor, { bypassAuth = false } = {}) {
    const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!row) throw Errors.notFound('Order', 'ORDER_NOT_FOUND');

    if (!bypassAuth && actor) {
      const canView =
        actor.role === 'admin' ||
        (actor.role === 'customer' && row.customer_id === actor.userId) ||
        (actor.role === 'restaurant' && row.restaurant_id === actor.restaurantId) ||
        (actor.role === 'rider' &&
          (row.assigned_rider_id === actor.riderId ||
            Boolean(
              db
                .prepare("SELECT 1 FROM dispatch_offers WHERE order_id = ? AND rider_id = ? AND status = 'PENDING'")
                .get(orderId, actor.riderId),
            )));
      if (!canView) {
        throw Errors.forbidden('You do not have access to this order');
      }
    }

    return serializeOrder(row);
  }

  function transitionStatus({ orderId, targetStatus, reason = null, actor }) {
    const now = Date.now();
    let updatedRow = null;
    let fromStatus = null;
    let releasedRiderId = null;

    db.runInTransaction(() => {
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
      if (!order) throw Errors.notFound('Order', 'ORDER_NOT_FOUND');

      validateTransition({ order, targetStatus, actor });
      fromStatus = order.status;

      const riderLoc = order.assigned_rider_id
        ? locationStore?.getRiderLocation(order.assigned_rider_id)
        : null;
      const etaSeconds = estimateEtaSeconds({
        status: targetStatus,
        riderLat: riderLoc?.lat,
        riderLng: riderLoc?.lng,
        pickupLat: order.pickup_lat,
        pickupLng: order.pickup_lng,
        dropoffLat: order.dropoff_lat,
        dropoffLng: order.dropoff_lng,
        speedMps: riderLoc?.speed_mps || 0,
        surgeMultiplier: order.surge_multiplier || 1.0,
      });

      const tsUpdates = [];
      const params = [targetStatus, etaSeconds, now];

      if (targetStatus === ORDER_STATUS.ACCEPTED) {
        tsUpdates.push('accepted_at = ?');
        params.push(now);
      } else if (targetStatus === ORDER_STATUS.READY) {
        tsUpdates.push('ready_at = ?');
        params.push(now);
      } else if (targetStatus === ORDER_STATUS.PICKED_UP) {
        tsUpdates.push('picked_up_at = ?');
        params.push(now);
      } else if (targetStatus === ORDER_STATUS.DELIVERED) {
        tsUpdates.push('delivered_at = ?');
        params.push(now);
      } else if (targetStatus === ORDER_STATUS.CANCELLED) {
        tsUpdates.push('cancelled_at = ?', 'cancel_reason = ?', 'cancelled_by_role = ?');
        params.push(now, reason || 'Cancelled by ' + actor.role, actor.role);
      }

      params.push(orderId, fromStatus);

      const updateRes = db
        .prepare(
          `UPDATE orders
           SET status = ?, eta_seconds = ?, updated_at = ?, version = version + 1${tsUpdates.length ? ', ' + tsUpdates.join(', ') : ''}
           WHERE id = ? AND status = ?`,
        )
        .run(...params);

      if (updateRes.changes !== 1) {
        throw Errors.conflict('CONCURRENT_MODIFICATION', 'Order was modified concurrently. Please retry.');
      }

      // Release rider capacity atomically when order completes or cancels
      if (targetStatus === ORDER_STATUS.PICKED_UP && order.assigned_rider_id) {
        db.prepare(
          `UPDATE riders
           SET lat = ?,
               lng = ?,
               speed_mps = 0,
               last_ping_at = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(order.pickup_lat, order.pickup_lng, now, now, order.assigned_rider_id);
      }

      if (
        (targetStatus === ORDER_STATUS.DELIVERED || targetStatus === ORDER_STATUS.CANCELLED) &&
        order.assigned_rider_id
      ) {
        releasedRiderId = order.assigned_rider_id;
        if (targetStatus === ORDER_STATUS.DELIVERED) {
          db.prepare(
            `UPDATE riders
             SET active_orders = MAX(0, active_orders - 1),
                 total_deliveries = total_deliveries + 1,
                 lat = ?,
                 lng = ?,
                 speed_mps = 0,
                 last_ping_at = ?,
                 updated_at = ?
             WHERE id = ?`,
          ).run(order.dropoff_lat, order.dropoff_lng, now, now, releasedRiderId);
        } else {
          db.prepare(
            `UPDATE riders
             SET active_orders = MAX(0, active_orders - 1),
                 updated_at = ?
             WHERE id = ?`,
          ).run(now, releasedRiderId);
        }
      }

      // Expire open offers, close dispatch job, and mark refund if already paid on cancel
      if (targetStatus === ORDER_STATUS.CANCELLED) {
        if (order.payment_status === 'SUCCEEDED') {
          db.prepare("UPDATE orders SET payment_status = 'REFUNDED' WHERE id = ?").run(orderId);
          recordEvent({
            orderId,
            eventType: 'PAYMENT_REFUNDED',
            actorId: actor.userId,
            actorRole: actor.role,
            metadata: { amount: Number(order.total), reason: reason || 'Order cancelled' },
          });
        }
        db.prepare(
          "UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'",
        ).run(now, orderId);
        db.prepare(
          "UPDATE dispatch_jobs SET status = 'DONE', updated_at = ? WHERE order_id = ? AND status IN ('QUEUED', 'PROCESSING', 'WAITING_OFFER')",
        ).run(now, orderId);
      }

      // Transactional Outbox Pattern:
      // Enqueue async dispatch job inside the SAME DB transaction when food becomes READY.
      // Dispatch NEVER executes inline inside the HTTP request!
      if (targetStatus === ORDER_STATUS.READY) {
        const jobId = shortId('job');
        db.prepare(
          `INSERT INTO dispatch_jobs (id, order_id, status, radius_index, attempts, next_run_at, created_at, updated_at)
           VALUES (?, ?, 'QUEUED', 0, 0, ?, ?, ?)
           ON CONFLICT(order_id) DO UPDATE SET
             status = 'QUEUED', radius_index = 0, next_run_at = excluded.next_run_at, updated_at = excluded.updated_at`,
        ).run(jobId, orderId, now, now, now);
      }

      recordEvent({
        orderId,
        eventType: `STATUS_${targetStatus}`,
        fromStatus,
        toStatus: targetStatus,
        actorId: actor.userId,
        actorRole: actor.role,
        metadata: reason ? { reason } : null,
      });

      updatedRow = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    });

    // Move rider's live spatial-grid location to restaurant on PICKED_UP or destination on DELIVERED
    if (
      (targetStatus === ORDER_STATUS.PICKED_UP || targetStatus === ORDER_STATUS.DELIVERED) &&
      updatedRow?.assigned_rider_id &&
      locationStore
    ) {
      const atPickup = targetStatus === ORDER_STATUS.PICKED_UP;
      locationStore.updateLocation({
        riderId: updatedRow.assigned_rider_id,
        lat: atPickup ? updatedRow.pickup_lat : updatedRow.dropoff_lat,
        lng: atPickup ? updatedRow.pickup_lng : updatedRow.dropoff_lng,
        speedMps: 0,
        timestamp: now,
      });
    }

    const serialized = serializeOrder(updatedRow);

    hub?.publishOrder(orderId, 'status_changed', {
      order_id: orderId,
      from_status: fromStatus,
      status: targetStatus,
      eta_seconds: serialized.eta_seconds,
      order: serialized,
    });
    hub?.publishOps('order_updated', serialized);

    // Wake the background worker promptly (still completely async off this HTTP response stack)
    if (targetStatus === ORDER_STATUS.READY && onOrderReady) {
      setImmediate(() => onOrderReady(orderId));
    }

    return serialized;
  }

  function handleRiderLocationUpdate(entry) {
    // Recompute ETA & stream live location for all active orders assigned to this rider
    const activeOrders = db
      .prepare(
        `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier
         FROM orders
         WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')`,
      )
      .all(entry.riderId);

    for (const order of activeOrders) {
      const etaSeconds = estimateEtaSeconds({
        status: order.status,
        riderLat: entry.lat,
        riderLng: entry.lng,
        pickupLat: order.pickup_lat,
        pickupLng: order.pickup_lng,
        dropoffLat: order.dropoff_lat,
        dropoffLng: order.dropoff_lng,
        speedMps: entry.speedMps,
        surgeMultiplier: order.surge_multiplier || 1.0,
      });

      db.prepare('UPDATE orders SET eta_seconds = ?, updated_at = ? WHERE id = ?').run(
        etaSeconds,
        Date.now(),
        order.id,
      );

      hub?.publishOrder(order.id, 'location_update', {
        order_id: order.id,
        rider_id: entry.riderId,
        lat: entry.lat,
        lng: entry.lng,
        heading: entry.heading,
        speed_mps: entry.speedMps,
        eta_seconds: etaSeconds,
        timestamp: entry.lastPingAt,
      });
    }
  }

  function listOrders({ status = null, limit = 100 } = {}) {
    let rows;
    if (status) {
      rows = db
        .prepare('SELECT * FROM orders WHERE status = ? ORDER BY updated_at DESC LIMIT ?')
        .all(status, limit);
    } else {
      rows = db.prepare('SELECT * FROM orders ORDER BY updated_at DESC LIMIT ?').all(limit);
    }
    return rows.map((r) => serializeOrder(r, { includeTimeline: false }));
  }

  return {
    createOrder,
    getOrderById,
    transitionStatus,
    handleRiderLocationUpdate,
    listOrders,
    serializeOrder,
    recordEvent,
  };
}
