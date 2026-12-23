import crypto from 'node:crypto';
import { Errors } from '../../utils/errors.js';
import { estimateEtaSeconds } from '../../utils/geo.js';
import { logger } from '../../utils/logger.js';

/**
 * Offer Lifecycle & Atomic Concurrency-Safe Acceptance (M4).
 *
 * Double-assignment prevention:
 * 1. Executed inside SQLite `BEGIN IMMEDIATE` (single serialized write transaction).
 * 2. Conditional UPDATE on orders:
 *      WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL
 *    Exactly one transaction can ever flip assigned_rider_id from NULL -> rider_id.
 * 3. Conditional UPDATE on riders:
 *      WHERE id = ? AND active_orders < capacity
 *    Guaranteed alongside DB CHECK(active_orders <= capacity). If rider is full, rollback!
 * 4. Offer expiry check (`expires_at > now`) inside the same transaction:
 *    Late accepts after 30s timeout return 410 OFFER_EXPIRED and never mutate the order.
 * 5. Supersede all other PENDING offers for the same order atomically.
 */
export function createOfferService({ db, config, locationStore, hub, ordersService, onRequeueOrder }) {
  let expiryTimer = null;

  function listRiderOffers(riderId, actor, { includeAll = false } = {}) {
    if (actor && actor.role === 'rider' && actor.riderId !== riderId) {
      throw Errors.forbidden('Riders can only view their own offers');
    }
    if (actor && !['rider', 'admin'].includes(actor.role)) {
      throw Errors.forbidden('Only riders or admins can view offers');
    }

    // Expire overdue offers opportunistically before returning
    expireOverdueOffers(Date.now());

    const riderExists = db.prepare('SELECT id FROM riders WHERE id = ?').get(riderId);
    if (!riderExists) {
      throw Errors.notFound('Rider', 'RIDER_NOT_FOUND');
    }

    const now = Date.now();
    const rows = includeAll
      ? db
          .prepare(
            `SELECT o.*, ord.pickup_lat, ord.pickup_lng, ord.dropoff_lat, ord.dropoff_lng, ord.total, ord.restaurant_id, ord.status AS order_status
             FROM dispatch_offers o
             JOIN orders ord ON ord.id = o.order_id
             WHERE o.rider_id = ?
             ORDER BY o.offered_at DESC
             LIMIT 50`,
          )
          .all(riderId)
      : db
          .prepare(
            `SELECT o.*, ord.pickup_lat, ord.pickup_lng, ord.dropoff_lat, ord.dropoff_lng, ord.total, ord.restaurant_id, ord.status AS order_status
             FROM dispatch_offers o
             JOIN orders ord ON ord.id = o.order_id
             WHERE o.rider_id = ?
               AND o.status = 'PENDING'
               AND o.expires_at > ?
               AND ord.status = 'READY'
               AND ord.assigned_rider_id IS NULL
             ORDER BY o.offered_at ASC`,
          )
          .all(riderId, now);

    // Exact test-hook contract includes offer_id & order_id
    return {
      offers: rows.map((r) => ({
        offer_id: r.id,
        order_id: r.order_id,
        rider_id: r.rider_id,
        status: r.status,
        distance_km: Math.round(r.distance_km * 100) / 100,
        is_batched: Boolean(r.is_batched),
        batch_order_id: r.batch_order_id,
        total: Number(r.total),
        restaurant_id: r.restaurant_id,
        pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
        dropoff: { lat: r.dropoff_lat, lng: r.dropoff_lng },
        offered_at: r.offered_at,
        expires_at: r.expires_at,
        seconds_remaining: Math.max(0, Math.round((r.expires_at - now) / 1000)),
      })),
    };
  }

  function acceptOffer({ riderId, offerId, actor }) {
    if (actor.role === 'rider' && actor.riderId !== riderId) {
      throw Errors.forbidden('Riders can only accept their own offers');
    }
    if (!['rider', 'admin'].includes(actor.role)) {
      throw Errors.forbidden('Only riders or admins can accept offers');
    }

    const now = Date.now();
    let updatedOrder = null;
    let acceptedOffer = null;
    let requeueOrderId = null;

    db.runInTransaction(() => {
      const offer = db.prepare('SELECT * FROM dispatch_offers WHERE id = ?').get(offerId);
      if (!offer) {
        throw Errors.notFound('Offer', 'OFFER_NOT_FOUND');
      }
      if (offer.rider_id !== riderId) {
        throw Errors.forbidden('This offer does not belong to the specified rider', 'OFFER_RIDER_MISMATCH');
      }

      if (offer.status !== 'PENDING') {
        if (offer.status === 'EXPIRED') {
          throw Errors.gone('OFFER_EXPIRED', 'Offer has already expired and moved to the next rider');
        }
        if (offer.status === 'SUPERSEDED') {
          throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order was already assigned to another rider');
        }
        if (offer.status === 'ACCEPTED') {
          throw Errors.conflict('OFFER_ALREADY_ACCEPTED', 'This offer was already accepted');
        }
        throw Errors.conflict('OFFER_NOT_ACTIVE', `Offer is no longer active (status: ${offer.status})`);
      }

      // Check 30-second timeout strictly inside the transaction
      if (offer.expires_at <= now) {
        db.prepare("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ?").run(
          now,
          offerId,
        );
        requeueOrderId = offer.order_id;
        // Commit the EXPIRED status cleanly by throwing after? No, ROLLBACK would undo it!
        // We track via local flag and return after commit.
        acceptedOffer = { expired: true, orderId: offer.order_id };
        return;
      }

      // Step 1: Atomic order claim (only if READY and unassigned)
      const orderRow = db.prepare('SELECT * FROM orders WHERE id = ?').get(offer.order_id);
      if (!orderRow || orderRow.status !== 'READY') {
        db.prepare("UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?").run(
          now,
          offerId,
        );
        acceptedOffer = { cancelled: true, reason: `Order is ${orderRow?.status || 'missing'}` };
        return;
      }

      const claimOrderRes = db
        .prepare(
          `UPDATE orders
           SET assigned_rider_id = ?, assigned_at = ?, updated_at = ?, version = version + 1
           WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL`,
        )
        .run(riderId, now, now, offer.order_id);

      if (claimOrderRes.changes !== 1) {
        db.prepare("UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = ? WHERE id = ?").run(
          now,
          offerId,
        );
        acceptedOffer = { alreadyAssigned: true };
        return;
      }

      // Step 2: Atomic rider capacity claim
      const claimRiderRes = db
        .prepare(
          `UPDATE riders
           SET active_orders = active_orders + 1, updated_at = ?
           WHERE id = ? AND active_orders < capacity`,
        )
        .run(now, riderId);

      if (claimRiderRes.changes !== 1) {
        // Undo order claim cleanly inside the same transaction
        db.prepare(
          `UPDATE orders
           SET assigned_rider_id = NULL, assigned_at = NULL, updated_at = ?, version = version + 1
           WHERE id = ? AND assigned_rider_id = ?`,
        ).run(now, offer.order_id, riderId);
        db.prepare("UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?").run(
          now,
          offerId,
        );
        requeueOrderId = offer.order_id;
        acceptedOffer = { atCapacity: true };
        return;
      }

      // Step 3: Batch ID linkage when rider accepts a 2nd batched route order
      let batchId = null;
      if (offer.is_batched && offer.batch_order_id) {
        const companion = db
          .prepare('SELECT id, batch_id FROM orders WHERE id = ?')
          .get(offer.batch_order_id);
        batchId = companion?.batch_id || `bat_${crypto.randomBytes(4).toString('hex')}`;
        if (companion && !companion.batch_id) {
          db.prepare('UPDATE orders SET batch_id = ? WHERE id = ?').run(batchId, companion.id);
        }
        db.prepare('UPDATE orders SET batch_id = ? WHERE id = ?').run(batchId, offer.order_id);
      }

      // Step 4: Recompute initial ETA with assigned rider's real location
      const riderLoc = locationStore?.getRiderLocation(riderId);
      const etaSeconds = estimateEtaSeconds({
        status: 'READY',
        riderLat: riderLoc?.lat,
        riderLng: riderLoc?.lng,
        pickupLat: orderRow.pickup_lat,
        pickupLng: orderRow.pickup_lng,
        dropoffLat: orderRow.dropoff_lat,
        dropoffLng: orderRow.dropoff_lng,
        speedMps: riderLoc?.speed_mps || 0,
        surgeMultiplier: orderRow.surge_multiplier || 1.0,
      });
      db.prepare('UPDATE orders SET eta_seconds = ? WHERE id = ?').run(etaSeconds, offer.order_id);

      // Step 5: Accept this offer, supersede all other pending offers, complete dispatch job
      db.prepare("UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ?").run(
        now,
        offerId,
      );
      db.prepare(
        "UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = ? WHERE order_id = ? AND id != ? AND status = 'PENDING'",
      ).run(now, offer.order_id, offerId);
      db.prepare(
        "UPDATE dispatch_jobs SET status = 'DONE', updated_at = ? WHERE order_id = ?",
      ).run(now, offer.order_id);

      ordersService.recordEvent({
        orderId: offer.order_id,
        eventType: 'RIDER_ASSIGNED',
        fromStatus: 'READY',
        toStatus: 'READY',
        actorId: actor.userId,
        actorRole: actor.role,
        metadata: {
          rider_id: riderId,
          offer_id: offerId,
          distance_km: Math.round(offer.distance_km * 100) / 100,
          is_batched: Boolean(offer.is_batched),
          batch_id: batchId,
        },
      });

      updatedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(offer.order_id);
      acceptedOffer = { ok: true, offerId, orderId: offer.order_id, batchId };
    });

    if (requeueOrderId && onRequeueOrder) {
      db.prepare(
        `UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = ?, updated_at = ? WHERE order_id = ? AND status IN ('WAITING_OFFER', 'PROCESSING')`,
      ).run(Date.now(), Date.now(), requeueOrderId);
      setImmediate(() => onRequeueOrder(requeueOrderId));
    }

    if (acceptedOffer?.expired) {
      throw Errors.gone('OFFER_EXPIRED', 'Offer timed out after 30 seconds and has moved to the next rider');
    }
    if (acceptedOffer?.alreadyAssigned) {
      throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order was already assigned to another rider');
    }
    if (acceptedOffer?.atCapacity) {
      throw Errors.conflict('RIDER_AT_CAPACITY', 'Rider is already at maximum carrying capacity');
    }
    if (acceptedOffer?.cancelled) {
      throw Errors.conflict('ORDER_NOT_READY', acceptedOffer.reason || 'Order is no longer available');
    }

    const serialized = ordersService.serializeOrder(updatedOrder);
    hub?.publishOrder(serialized.id, 'rider_assigned', {
      order_id: serialized.id,
      rider_id: riderId,
      offer_id: offerId,
      batch_id: acceptedOffer.batchId,
      eta_seconds: serialized.eta_seconds,
      order: serialized,
    });
    hub?.publishOps('rider_assigned', {
      order_id: serialized.id,
      rider_id: riderId,
      batch_id: acceptedOffer.batchId,
      order: serialized,
    });

    return {
      accepted: true,
      offer_id: offerId,
      order_id: serialized.id,
      rider_id: riderId,
      is_batched: Boolean(acceptedOffer.batchId),
      batch_id: acceptedOffer.batchId,
      order: serialized,
    };
  }

  function rejectOffer({ riderId, offerId, actor }) {
    if (actor.role === 'rider' && actor.riderId !== riderId) {
      throw Errors.forbidden('Riders can only reject their own offers');
    }
    if (!['rider', 'admin'].includes(actor.role)) {
      throw Errors.forbidden('Only riders or admins can reject offers');
    }

    const now = Date.now();
    let orderId = null;

    db.runInTransaction(() => {
      const offer = db.prepare('SELECT * FROM dispatch_offers WHERE id = ?').get(offerId);
      if (!offer) throw Errors.notFound('Offer', 'OFFER_NOT_FOUND');
      if (offer.rider_id !== riderId) {
        throw Errors.forbidden('This offer does not belong to the specified rider');
      }
      if (offer.status !== 'PENDING') {
        throw Errors.conflict('OFFER_NOT_ACTIVE', `Offer is already ${offer.status}`);
      }

      db.prepare("UPDATE dispatch_offers SET status = 'REJECTED', responded_at = ? WHERE id = ?").run(
        now,
        offerId,
      );
      orderId = offer.order_id;

      // Immediately requeue dispatch so next nearest rider gets offered right away
      db.prepare(
        `UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = ?, updated_at = ?
         WHERE order_id = ? AND status IN ('WAITING_OFFER', 'PROCESSING')`,
      ).run(now, now, orderId);

      ordersService.recordEvent({
        orderId,
        eventType: 'OFFER_REJECTED',
        actorId: actor.userId,
        actorRole: actor.role,
        metadata: { rider_id: riderId, offer_id: offerId },
      });
    });

    if (orderId && onRequeueOrder) {
      setImmediate(() => onRequeueOrder(orderId));
    }

    return { rejected: true, offer_id: offerId, order_id: orderId };
  }

  /**
   * Expires PENDING offers past their 30s timeout and immediately re-queues their orders.
   */
  function expireOverdueOffers(now = Date.now()) {
    const overdue = db
      .prepare("SELECT id, order_id, rider_id FROM dispatch_offers WHERE status = 'PENDING' AND expires_at <= ?")
      .all(now);
    if (overdue.length === 0) return 0;

    const affectedOrderIds = new Set();
    db.runInTransaction(() => {
      const expireStmt = db.prepare(
        "UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'",
      );
      const requeueStmt = db.prepare(
        `UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = ?, updated_at = ?
         WHERE order_id = ? AND status IN ('WAITING_OFFER', 'PROCESSING')`,
      );
      for (const o of overdue) {
        const res = expireStmt.run(now, o.id);
        if (res.changes === 1) {
          affectedOrderIds.add(o.order_id);
          const order = db.prepare('SELECT status, assigned_rider_id FROM orders WHERE id = ?').get(o.order_id);
          if (order && order.status === 'READY' && !order.assigned_rider_id) {
            requeueStmt.run(now, now, o.order_id);
            ordersService.recordEvent({
              orderId: o.order_id,
              eventType: 'OFFER_EXPIRED',
              actorRole: 'dispatch_worker',
              metadata: { rider_id: o.rider_id, offer_id: o.id },
            });
          }
        }
      }
    });

    for (const orderId of affectedOrderIds) {
      hub?.publishOps('offer_expired', { order_id: orderId, at: now });
      if (onRequeueOrder) setImmediate(() => onRequeueOrder(orderId));
    }

    if (overdue.length > 0) {
      logger.info('Expired overdue dispatch offers', { count: overdue.length });
    }
    return overdue.length;
  }

  function start() {
    expiryTimer = setInterval(() => expireOverdueOffers(), 1000);
    expiryTimer.unref?.();
  }

  function stop() {
    if (expiryTimer) clearInterval(expiryTimer);
  }

  return {
    start,
    stop,
    listRiderOffers,
    acceptOffer,
    rejectOffer,
    expireOverdueOffers,
  };
}
