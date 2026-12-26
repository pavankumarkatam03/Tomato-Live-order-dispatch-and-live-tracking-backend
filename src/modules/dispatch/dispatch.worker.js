import crypto from 'node:crypto';
import { angleDiffDegrees, bearingDegrees, haversineKm } from '../../utils/geo.js';
import { logger } from '../../utils/logger.js';

/**
 * Asynchronous Queue-Driven Dispatch Worker (M4 + Batching & Surge Bonuses).
 *
 * - Runs completely outside HTTP request lifecycle.
 * - Polls persisted `dispatch_jobs` outbox table + wakes instantly via trigger().
 * - Expanding radius ring search (2km -> 5km -> 10km -> 25km).
 * - Excludes riders who already received an offer for this order (unless all exhausted).
 * - Batching bonus: allows a rider with active_orders=1 and capacity>=2 to carry a 2nd order
 *   whose pickup is within `dispatchBatchMaxPickupKm` and dropoff is aligned/nearby.
 * - Tracks live dispatch latency metrics (avg, p50, p95).
 */
export function createDispatchWorker({ db, config, locationStore, surgeService, offerService, hub, ordersService }) {
  let timer = null;
  let running = false;
  let draining = false;
  let wakeQueued = false;

  const dispatchLatenciesMs = [];
  const offerTimeoutMs = config.offerTimeoutSeconds * 1000;

  function recordLatency(ms) {
    dispatchLatenciesMs.push(Math.max(0, Math.round(ms)));
    if (dispatchLatenciesMs.length > 500) {
      dispatchLatenciesMs.shift();
    }
  }

  function evaluateBatchingCandidate(riderRow, orderRow) {
    if (riderRow.active_orders !== 1 || riderRow.capacity < 2) {
      return { eligible: false, batchOrderId: null, scoreBonus: 0 };
    }

    const activeOrder = db
      .prepare(
        `SELECT id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
         FROM orders
         WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')
         LIMIT 1`,
      )
      .get(riderRow.id);

    if (!activeOrder) return { eligible: false, batchOrderId: null, scoreBonus: 0 };

    const pickupDistKm = haversineKm(
      activeOrder.pickup_lat,
      activeOrder.pickup_lng,
      orderRow.pickup_lat,
      orderRow.pickup_lng,
    );
    const dropoffDistKm = haversineKm(
      activeOrder.dropoff_lat,
      activeOrder.dropoff_lng,
      orderRow.dropoff_lat,
      orderRow.dropoff_lng,
    );

    const b1 = bearingDegrees(
      activeOrder.pickup_lat,
      activeOrder.pickup_lng,
      activeOrder.dropoff_lat,
      activeOrder.dropoff_lng,
    );
    const b2 = bearingDegrees(
      orderRow.pickup_lat,
      orderRow.pickup_lng,
      orderRow.dropoff_lat,
      orderRow.dropoff_lng,
    );
    const angleDiff = angleDiffDegrees(b1, b2);

    const pickupClose = pickupDistKm <= config.dispatchBatchMaxPickupKm;
    const dropoffClose = dropoffDistKm <= config.dispatchBatchMaxDropoffKm;
    const sameDirection = angleDiff <= 45;

    if (pickupClose && dropoffClose && sameDirection) {
      return {
        eligible: true,
        batchOrderId: activeOrder.id,
        scoreBonus: 0.45,
      };
    }

    return { eligible: false, batchOrderId: null, scoreBonus: 0 };
  }

  function processSingleJob(jobRow) {
    const now = Date.now();
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(jobRow.order_id);

    if (!order || order.status !== 'READY' || order.assigned_rider_id) {
      db.prepare("UPDATE dispatch_jobs SET status = 'DONE', updated_at = ? WHERE id = ?").run(
        now,
        jobRow.id,
      );
      return;
    }

    // If an active PENDING offer already exists and hasn't expired, wait cleanly
    const activeOffer = db
      .prepare(
        "SELECT id, expires_at FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING' AND expires_at > ? LIMIT 1",
      )
      .get(order.id, now);
    if (activeOffer) {
      db.prepare(
        "UPDATE dispatch_jobs SET status = 'WAITING_OFFER', next_run_at = ?, updated_at = ? WHERE id = ?",
      ).run(activeOffer.expires_at, now, jobRow.id);
      return;
    }

    // Riders already offered this order (avoid immediately re-offering who rejected/expired)
    const previousOffers = db
      .prepare('SELECT rider_id FROM dispatch_offers WHERE order_id = ?')
      .all(order.id);
    const excludedRiderIds = new Set(previousOffers.map((o) => o.rider_id));

    const surge = surgeService.getSurgeForLocation(order.pickup_lat, order.pickup_lng);
    const radii = config.dispatchRadiiKm;
    let selectedCandidate = null;
    let usedRadiusIdx = jobRow.radius_index;

    for (let idx = Math.min(jobRow.radius_index, radii.length - 1); idx < radii.length; idx += 1) {
      usedRadiusIdx = idx;
      const radiusKm = radii[idx];
      const nearby = locationStore.findNearbyOnlineRiders(order.pickup_lat, order.pickup_lng, radiusKm);
      if (nearby.length === 0) continue;

      const ids = nearby.map((n) => n.riderId);
      const placeholders = ids.map(() => '?').join(',');
      const riderRows = db
        .prepare(
          `SELECT id, capacity, active_orders, status FROM riders WHERE id IN (${placeholders}) AND active_orders < capacity`,
        )
        .all(...ids);
      const riderMap = new Map(riderRows.map((r) => [r.id, r]));

      // Avoid riders currently holding another pending offer so parallel orders spread evenly!
      const busyOfferRows = db
        .prepare(
          `SELECT rider_id, COUNT(*) AS cnt FROM dispatch_offers
           WHERE rider_id IN (${placeholders}) AND status = 'PENDING' AND expires_at > ?
           GROUP BY rider_id`,
        )
        .all(...ids, now);
      const pendingOfferCount = new Map(busyOfferRows.map((r) => [r.rider_id, r.cnt]));

      const candidates = [];
      for (const n of nearby) {
        if (excludedRiderIds.has(n.riderId)) continue;
        const rRow = riderMap.get(n.riderId);
        if (!rRow) continue;
        const pendingCnt = pendingOfferCount.get(n.riderId) || 0;
        // Skip riders whose free slots are already saturated by pending offers (first pass)
        if (rRow.active_orders + pendingCnt >= rRow.capacity) continue;

        const batchCheck = evaluateBatchingCandidate(rRow, order);
        // If rider already has 1 active order, only pick them when batching-eligible
        if (rRow.active_orders > 0 && !batchCheck.eligible) continue;

        // Score: lower is better. Prefer idle riders (active_orders === 0) first;
        // only batch a 2nd same-route order onto a busy rider when no idle rider is closer
        // or during high surge.
        const busyPenalty = rRow.active_orders > 0 ? (surge.multiplier >= 1.25 ? 0.3 : 2.0) : 0;
        const surgeBatchDiscount = batchCheck.eligible && surge.multiplier >= 1.25 ? batchCheck.scoreBonus : 0;
        const score = n.distanceKm + busyPenalty - surgeBatchDiscount + pendingCnt * 0.6;
        candidates.push({
          riderId: n.riderId,
          distanceKm: n.distanceKm,
          score,
          isBatched: batchCheck.eligible,
          batchOrderId: batchCheck.batchOrderId,
        });
      }

      if (candidates.length > 0) {
        candidates.sort((a, b) => a.score - b.score);
        selectedCandidate = candidates[0];
        break;
      }
    }

    if (!selectedCandidate) {
      // No available rider right now — back off briefly and retry (expanding radius on next attempt)
      const nextRetryMs = Math.min(2000, 300 + jobRow.attempts * 200);
      const nextRadiusIdx = Math.min(radii.length - 1, usedRadiusIdx + 1);
      db.prepare(
        `UPDATE dispatch_jobs
         SET status = 'QUEUED', radius_index = ?, attempts = attempts + 1, next_run_at = ?, updated_at = ?, last_error = 'No free rider in radius'
         WHERE id = ?`,
      ).run(nextRadiusIdx, now + nextRetryMs, now, jobRow.id);
      return;
    }

    const offerId = `off_${crypto.randomBytes(6).toString('hex')}`;
    const expiresAt = now + offerTimeoutMs;
    const attemptNumber = previousOffers.length + 1;

    let created = false;
    db.runInTransaction(() => {
      // Double-check order is still READY & unassigned before emitting offer
      const freshOrder = db.prepare('SELECT status, assigned_rider_id FROM orders WHERE id = ?').get(order.id);
      if (!freshOrder || freshOrder.status !== 'READY' || freshOrder.assigned_rider_id) {
        db.prepare("UPDATE dispatch_jobs SET status = 'DONE', updated_at = ? WHERE id = ?").run(
          now,
          jobRow.id,
        );
        return;
      }

      db.prepare(
        `INSERT INTO dispatch_offers
           (id, order_id, rider_id, attempt_number, status, distance_km, is_batched, batch_order_id, score, offered_at, expires_at)
         VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?)`,
      ).run(
        offerId,
        order.id,
        selectedCandidate.riderId,
        attemptNumber,
        selectedCandidate.distanceKm,
        selectedCandidate.isBatched ? 1 : 0,
        selectedCandidate.batchOrderId,
        selectedCandidate.score,
        now,
        expiresAt,
      );

      db.prepare(
        `UPDATE dispatch_jobs
         SET status = 'WAITING_OFFER', radius_index = ?, attempts = attempts + 1, next_run_at = ?, updated_at = ?, last_error = NULL
         WHERE id = ?`,
      ).run(usedRadiusIdx, expiresAt, now, jobRow.id);

      ordersService.recordEvent({
        orderId: order.id,
        eventType: 'OFFER_CREATED',
        actorRole: 'dispatch_worker',
        metadata: {
          offer_id: offerId,
          rider_id: selectedCandidate.riderId,
          attempt: attemptNumber,
          distance_km: Math.round(selectedCandidate.distanceKm * 100) / 100,
          is_batched: selectedCandidate.isBatched,
          surge_multiplier: surge.multiplier,
          expires_at: expiresAt,
        },
      });
      created = true;
    });

    if (created) {
      if (order.ready_at) {
        recordLatency(Date.now() - order.ready_at);
      }

      const offerEvent = {
        offer_id: offerId,
        order_id: order.id,
        rider_id: selectedCandidate.riderId,
        distance_km: Math.round(selectedCandidate.distanceKm * 100) / 100,
        is_batched: selectedCandidate.isBatched,
        batch_order_id: selectedCandidate.batchOrderId,
        expires_at: expiresAt,
        surge_multiplier: surge.multiplier,
      };

      hub?.publishOrder(order.id, 'offer_created', offerEvent);
      hub?.publishOps('offer_created', offerEvent);
      logger.debug('Dispatch offer created', offerEvent);
    }
  }

  function drainQueue() {
    if (draining) {
      wakeQueued = true;
      return;
    }
    draining = true;

    try {
      offerService.expireOverdueOffers(Date.now());

      const now = Date.now();
      const dueJobs = db
        .prepare(
          `SELECT * FROM dispatch_jobs
           WHERE status = 'QUEUED' AND next_run_at <= ?
           ORDER BY next_run_at ASC
           LIMIT 50`,
        )
        .all(now);

      for (const job of dueJobs) {
        try {
          processSingleJob(job);
        } catch (err) {
          logger.error('Dispatch job error', { job_id: job.id, order_id: job.order_id, error: err.message });
          db.prepare(
            "UPDATE dispatch_jobs SET status = 'QUEUED', next_run_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
          ).run(Date.now() + 500, err.message, Date.now(), job.id);
        }
      }
    } finally {
      draining = false;
      if (wakeQueued) {
        wakeQueued = false;
        setImmediate(drainQueue);
      }
    }
  }

  function trigger() {
    if (!running) return;
    setImmediate(drainQueue);
  }

  function start() {
    if (running) return;
    running = true;
    timer = setInterval(drainQueue, config.dispatchPollIntervalMs);
    timer.unref?.();
    logger.info('Async dispatch worker started', {
      poll_interval_ms: config.dispatchPollIntervalMs,
      radii_km: config.dispatchRadiiKm,
      offer_timeout_s: config.offerTimeoutSeconds,
    });
  }

  function stop() {
    running = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getStats() {
    const queueCounts = db
      .prepare('SELECT status, COUNT(*) AS cnt FROM dispatch_jobs GROUP BY status')
      .all();
    const sorted = [...dispatchLatenciesMs].sort((a, b) => a - b);
    const p50 = sorted.length ? sorted[Math.floor(sorted.length * 0.5)] : 0;
    const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0;
    const avg = sorted.length
      ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length)
      : 0;

    return {
      running,
      queue: Object.fromEntries(queueCounts.map((q) => [q.status, q.cnt])),
      latency_ms: { avg, p50, p95, samples: sorted.length },
    };
  }

  return {
    start,
    stop,
    trigger,
    drainQueue,
    getStats,
  };
}
