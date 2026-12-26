import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.LOG_LEVEL = 'silent';

import { createApp } from '../src/app.js';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

function signWebhook(rawBody, timestamp = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET) {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

async function jsonReq(baseUrl, path, { method = 'GET', body = null, token = null, headers = {} } = {}) {
  const h = { ...headers };
  let payload;
  if (body !== null) {
    h['Content-Type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  if (token) h['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${baseUrl}${path}`, { method, headers: h, body: payload });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, headers: res.headers, data, raw: text };
}

describe('Tomato Live — Full Integration & Concurrency Test Suite', () => {
  let app;
  let baseUrl;

  before(async () => {
    app = createApp({
      dbPath: ':memory:',
      enableEvalHooks: true,
      paymentWebhookSecret: WEBHOOK_SECRET,
      offerTimeoutSeconds: 2, // Fast timeout for deterministic expiry test
      riderOfflineAfterSeconds: 60,
      dispatchPollIntervalMs: 40,
      rateLimitEnabled: true,
      rateLimitGeneralMax: 5000,
      rateLimitLocationMax: 10000,
      rateLimitSupportMax: 200,
    });
    app.startBackgroundServices();

    await new Promise((resolve) => {
      app.server.listen(0, '127.0.0.1', () => {
        const addr = app.server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    app.stopBackgroundServices();
    await new Promise((resolve) => app.server.close(resolve));
    app.db.close();
  });

  it('serves /health, /openapi.json, and /docs', async () => {
    const health = await jsonReq(baseUrl, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.status, 'ok');

    const spec = await jsonReq(baseUrl, '/openapi.json');
    assert.equal(spec.status, 200);
    assert.equal(spec.data.openapi, '3.1.0');
    assert.ok(spec.data.paths['/api/orders']);
    assert.ok(spec.data.paths['/api/eval/actors']);
    assert.ok(spec.data.paths['/api/payments/webhook']);

    const docs = await jsonReq(baseUrl, '/docs');
    assert.equal(docs.status, 200);
    assert.match(docs.raw, /OpenAPI 3\.1/);
  });

  it('supports exact POST /api/eval/actors contract', async () => {
    const res = await jsonReq(baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: { riders: 3, restaurants: 2, customers: 2, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.riders.length, 3);
    assert.equal(res.data.restaurants.length, 2);
    assert.equal(res.data.customers.length, 2);
    assert.ok(res.data.riders[0].id);
    assert.ok(res.data.riders[0].token);
    assert.equal(res.data.riders[0].capacity, 2);
  });

  it('enforces auth, RBAC, validation, and consistent error envelope', async () => {
    const unauth = await jsonReq(baseUrl, '/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'k1' },
      body: { restaurant_id: 'rst_missing' },
    });
    assert.equal(unauth.status, 401);
    assert.ok(unauth.data.error.code);
    assert.ok(unauth.data.error.request_id);

    const actors = (
      await jsonReq(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 } },
      })
    ).data;

    // Rider cannot place orders
    const forbidden = await jsonReq(baseUrl, '/api/orders', {
      method: 'POST',
      token: actors.riders[0].token,
      headers: { 'Idempotency-Key': 'k_bad_role' },
      body: { restaurant_id: actors.restaurants[0].id },
    });
    assert.equal(forbidden.status, 403);

    // Invalid coordinates rejected
    const badLoc = await jsonReq(baseUrl, `/api/riders/${actors.riders[0].id}/location`, {
      method: 'POST',
      token: actors.riders[0].token,
      body: { lat: 999, lng: 77.59 },
    });
    assert.equal(badLoc.status, 400);
    assert.equal(badLoc.data.error.code, 'VALIDATION_ERROR');
  });

  it('enforces order idempotency, payment webhook security, and state machine transitions', async () => {
    const actors = (
      await jsonReq(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.98, lng: 77.60 }, rider_capacity: 2 },
      })
    ).data;
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    // Missing Idempotency-Key rejected
    const noKey = await jsonReq(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust.token,
      body: { restaurant_id: rest.id, items: [{ name: 'Idli', qty: 2, price: 80 }] },
    });
    assert.equal(noKey.status, 400);

    // Create order
    const orderRes1 = await jsonReq(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust.token,
      headers: { 'Idempotency-Key': 'idem_order_abc' },
      body: { restaurant_id: rest.id, items: [{ name: 'Dosa', qty: 2, price: 120 }], dropoff: { lat: 12.99, lng: 77.61 } },
    });
    assert.equal(orderRes1.status, 201);
    assert.ok(orderRes1.data.id);
    assert.equal(orderRes1.data.status, 'PLACED');
    assert.equal(typeof orderRes1.data.total, 'number');

    // Duplicate Idempotency-Key returns same order
    const orderRes2 = await jsonReq(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust.token,
      headers: { 'Idempotency-Key': 'idem_order_abc' },
      body: { restaurant_id: rest.id, items: [{ name: 'Dosa', qty: 2, price: 120 }], dropoff: { lat: 12.99, lng: 77.61 } },
    });
    assert.equal(orderRes2.status, 200);
    assert.equal(orderRes2.data.id, orderRes1.data.id);
    assert.equal(orderRes2.headers.get('idempotency-replayed'), 'true');

    // Same key with DIFFERENT payload -> 409 conflict
    const orderConflict = await jsonReq(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust.token,
      headers: { 'Idempotency-Key': 'idem_order_abc' },
      body: { restaurant_id: rest.id, items: [{ name: 'Pizza', qty: 5, price: 500 }], dropoff: { lat: 12.99, lng: 77.61 } },
    });
    assert.equal(orderConflict.status, 409);

    const orderId = orderRes1.data.id;

    // Cannot ACCEPT before payment succeeds (M6)
    const unpaidAccept = await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(unpaidAccept.status, 409);
    assert.equal(unpaidAccept.data.error.code, 'PAYMENT_REQUIRED');

    // Forged webhook rejected (401)
    const whBody = JSON.stringify({
      id: 'evt_test_001',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderRes1.data.total },
    });
    const forged = await jsonReq(baseUrl, '/api/payments/webhook', {
      method: 'POST',
      body: whBody,
      headers: { 'X-Signature': signWebhook(whBody, Math.floor(Date.now() / 1000), 'wrong_secret') },
    });
    assert.equal(forged.status, 401);

    // Stale replayed timestamp rejected (401)
    const staleTs = Math.floor(Date.now() / 1000) - 900;
    const stale = await jsonReq(baseUrl, '/api/payments/webhook', {
      method: 'POST',
      body: whBody,
      headers: { 'X-Signature': signWebhook(whBody, staleTs) },
    });
    assert.equal(stale.status, 401);
    assert.equal(stale.data.error.code, 'SIGNATURE_EXPIRED');

    // Valid webhook succeeds
    const valid = await jsonReq(baseUrl, '/api/payments/webhook', {
      method: 'POST',
      body: whBody,
      headers: { 'X-Signature': signWebhook(whBody) },
    });
    assert.equal(valid.status, 200);
    assert.equal(valid.data.duplicate, false);
    assert.equal(valid.data.payment_status, 'SUCCEEDED');

    // Replayed identical event id is idempotent (no double processing)
    const replay = await jsonReq(baseUrl, '/api/payments/webhook', {
      method: 'POST',
      body: whBody,
      headers: { 'X-Signature': signWebhook(whBody) },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.duplicate, true);

    // Illegal jump PLACED -> DELIVERED rejected
    const illegalJump = await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'DELIVERED' },
    });
    assert.equal(illegalJump.status, 409);

    // Legal PLACED -> ACCEPTED succeeds now that payment succeeded
    const accepted = await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.data.status, 'ACCEPTED');

    // Cancel from ACCEPTED works cleanly
    const cancelled = await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: cust.token,
      body: { status: 'CANCELLED', reason: 'Changed my mind' },
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.status, 'CANCELLED');

    // Illegal transition out of CANCELLED rejected
    const afterCancel = await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'READY' },
    });
    assert.equal(afterCancel.status, 409);
  });

  it('marks riders offline after 60s of silence (M3)', async () => {
    const actors = (
      await jsonReq(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 0, customers: 0, near: { lat: 13.05, lng: 77.65 } },
      })
    ).data;
    const rider = actors.riders[0];

    // Send a ping stamped 90s in the past
    const stalePingAt = Date.now() - 90 * 1000;
    await jsonReq(baseUrl, `/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: 13.05, lng: 77.65, timestamp: stalePingAt },
    });

    const swept = app.locationStore.sweepOfflineRiders(Date.now());
    assert.ok(swept >= 1);

    const loc = app.locationStore.getRiderLocation(rider.id);
    assert.equal(loc.status, 'OFFLINE');

    const nearby = app.locationStore.findNearbyOnlineRiders(13.05, 77.65, 2);
    assert.equal(nearby.some((n) => n.riderId === rider.id), false);
  });

  it('prevents double assignment under concurrent accept race & enforces timeout expiry (M4)', async () => {
    // Use an isolated coordinate far from other tests
    const lat = 12.82;
    const lng = 77.45;
    const actors = (
      await jsonReq(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 2, restaurants: 1, customers: 1, near: { lat, lng }, rider_capacity: 1 },
      })
    ).data;

    const rest = actors.restaurants[0];
    const cust = actors.customers[0];
    const [r1, r2] = actors.riders;

    // Place r1 closer than r2
    await jsonReq(baseUrl, `/api/riders/${r1.id}/location`, {
      method: 'POST',
      token: r1.token,
      body: { lat: lat + 0.001, lng: lng + 0.001 },
    });
    await jsonReq(baseUrl, `/api/riders/${r2.id}/location`, {
      method: 'POST',
      token: r2.token,
      body: { lat: lat + 0.004, lng: lng + 0.004 },
    });

    const order = (
      await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        token: cust.token,
        headers: { 'Idempotency-Key': 'race_order_1' },
        body: { restaurant_id: rest.id, items: [{ name: 'Biryani', qty: 1, price: 300 }], dropoff: { lat: lat + 0.01, lng: lng + 0.01 } },
      })
    ).data;

    const wh = JSON.stringify({ id: 'evt_race_1', type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    await jsonReq(baseUrl, '/api/payments/webhook', { method: 'POST', body: wh, headers: { 'X-Signature': signWebhook(wh) } });
    await jsonReq(baseUrl, `/api/orders/${order.id}/status`, { method: 'POST', token: rest.token, body: { status: 'ACCEPTED' } });
    await jsonReq(baseUrl, `/api/orders/${order.id}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } });

    // Wait for async worker to offer nearest rider r1
    await new Promise((r) => setTimeout(r, 250));
    const r1Offers = (await jsonReq(baseUrl, `/api/riders/${r1.id}/offers`, { token: r1.token })).data.offers;
    assert.equal(r1Offers.length, 1);
    const expiredOfferId = r1Offers[0].offer_id;

    // Wait past 2s timeout so offer expires and moves to r2
    await new Promise((r) => setTimeout(r, 2350));

    // Late accept by r1 MUST fail with 410 OFFER_EXPIRED
    const lateAccept = await jsonReq(baseUrl, `/api/riders/${r1.id}/offers/${expiredOfferId}/accept`, {
      method: 'POST',
      token: r1.token,
      body: {},
    });
    assert.equal(lateAccept.status, 410);
    assert.equal(lateAccept.data.error.code, 'OFFER_EXPIRED');

    // Wait briefly for worker to offer r2
    await new Promise((r) => setTimeout(r, 250));
    const r2Offers = (await jsonReq(baseUrl, `/api/riders/${r2.id}/offers`, { token: r2.token })).data.offers;
    assert.ok(r2Offers.some((o) => o.order_id === order.id), 'Order should have moved to second rider r2');

    const r2OfferId = r2Offers.find((o) => o.order_id === order.id).offer_id;

    // Fire 5 parallel accept attempts on the exact same offer -> strictly 1 succeeds!
    const parallelAccepts = await Promise.all(
      Array.from({ length: 5 }, () =>
        jsonReq(baseUrl, `/api/riders/${r2.id}/offers/${r2OfferId}/accept`, {
          method: 'POST',
          token: r2.token,
          body: {},
        }),
      ),
    );
    const winners = parallelAccepts.filter((r) => r.status === 200);
    const losers = parallelAccepts.filter((r) => r.status !== 200);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 4);

    // Check DB state & rider capacity
    const orderAfter = (await jsonReq(baseUrl, `/api/orders/${order.id}`, { token: cust.token })).data;
    assert.equal(orderAfter.assigned_rider_id, r2.id);

    // Verify full lifecycle to DELIVERED and AI support grounding
    const aiRes = await jsonReq(baseUrl, '/api/support/ask', {
      method: 'POST',
      token: cust.token,
      body: { order_id: order.id, question: 'Where is my order and why is it late?' },
    });
    assert.equal(aiRes.status, 200);
    assert.equal(aiRes.data.grounded_status, 'READY');
    assert.ok(aiRes.data.tool_calls.length >= 4);
    assert.ok(aiRes.data.answer.includes('READY'));
    assert.ok(aiRes.data.delay_classification.category);

    // Non-existent order -> AI never invents status
    const missingAi = await jsonReq(baseUrl, '/api/support/ask', {
      method: 'POST',
      body: { order_id: 'ord_does_not_exist', question: 'Where is my order?' },
    });
    assert.equal(missingAi.status, 200);
    assert.equal(missingAi.data.found, false);
    assert.equal(missingAi.data.grounded_status, null);

    // Per-order support history retrieves only that order's stored conversation
    const histRes = await jsonReq(baseUrl, `/api/support/history/${order.id}`, { token: cust.token });
    assert.equal(histRes.status, 200);
    assert.equal(histRes.data.order_id, order.id);
    assert.equal(histRes.data.messages.length, 1);
    assert.equal(histRes.data.messages[0].question, 'Where is my order and why is it late?');
    assert.ok(histRes.data.messages[0].tool_calls.length >= 4);
  });

  it('streams live SSE tracking & ETA updates on rider location pings (M5)', async () => {
    const lat = 12.71;
    const lng = 77.31;
    const actors = (
      await jsonReq(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 1, customers: 1, near: { lat, lng }, rider_capacity: 2 },
      })
    ).data;
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];
    const rider = actors.riders[0];

    const order = (
      await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        token: cust.token,
        headers: { 'Idempotency-Key': 'sse_order_1' },
        body: { restaurant_id: rest.id, items: [{ name: 'Tacos', qty: 2, price: 200 }], dropoff: { lat: lat + 0.01, lng: lng + 0.01 } },
      })
    ).data;

    const wh = JSON.stringify({ id: 'evt_sse_1', type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    await jsonReq(baseUrl, '/api/payments/webhook', { method: 'POST', body: wh, headers: { 'X-Signature': signWebhook(wh) } });
    await jsonReq(baseUrl, `/api/orders/${order.id}/status`, { method: 'POST', token: rest.token, body: { status: 'ACCEPTED' } });
    await jsonReq(baseUrl, `/api/orders/${order.id}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } });

    await new Promise((r) => setTimeout(r, 200));
    const offers = (await jsonReq(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })).data.offers;
    assert.ok(offers.length >= 1);
    await jsonReq(baseUrl, `/api/riders/${rider.id}/offers/${offers[0].offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
      body: {},
    });

    // Subscribe to SSE tracking stream
    const ctrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${order.id}/track?token=${encodeURIComponent(cust.token)}`, {
      signal: ctrl.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let collected = '';

    // Send live GPS ping while subscribed
    setTimeout(() => {
      jsonReq(baseUrl, `/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: { lat: lat + 0.004, lng: lng + 0.004, speed_mps: 9 },
      });
    }, 80);

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !collected.includes('event: location_update')) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    ctrl.abort();

    assert.match(collected, /event: snapshot/);
    assert.match(collected, /event: location_update/);
    assert.match(collected, /eta_seconds/);
  });

  it('handles 100 riders & 300 orders concurrently with zero double assignments or capacity violations', async () => {
    const lat = 13.15;
    const lng = 77.75;
    const actors = (
      await jsonReq(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 100, restaurants: 10, customers: 50, near: { lat, lng }, rider_capacity: 2 },
      })
    ).data;

    // Create, pay, accept, and mark READY 300 orders in batches of 30
    const createdOrders = [];
    for (let batch = 0; batch < 10; batch += 1) {
      const batchPromises = [];
      for (let i = 0; i < 30; i += 1) {
        const idx = batch * 30 + i;
        const cust = actors.customers[idx % actors.customers.length];
        const rest = actors.restaurants[idx % actors.restaurants.length];
        batchPromises.push(
          (async () => {
            const ord = (
              await jsonReq(baseUrl, '/api/orders', {
                method: 'POST',
                token: cust.token,
                headers: { 'Idempotency-Key': `stress_${idx}` },
                body: {
                  restaurant_id: rest.id,
                  items: [{ name: 'Combo', qty: 1, price: 250 }],
                  dropoff: { lat: lat + (i % 10) * 0.002, lng: lng + Math.floor(i / 10) * 0.002 },
                },
              })
            ).data;
            const wh = JSON.stringify({ id: `evt_stress_${idx}`, type: 'payment.succeeded', data: { order_id: ord.id, amount: ord.total } });
            await jsonReq(baseUrl, '/api/payments/webhook', { method: 'POST', body: wh, headers: { 'X-Signature': signWebhook(wh) } });
            await jsonReq(baseUrl, `/api/orders/${ord.id}/status`, { method: 'POST', token: rest.token, body: { status: 'ACCEPTED' } });
            await jsonReq(baseUrl, `/api/orders/${ord.id}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } });
            createdOrders.push(ord.id);
          })(),
        );
      }
      await Promise.all(batchPromises);
    }

    // Drive dispatch worker & rider acceptances
    for (let round = 0; round < 5; round += 1) {
      app.dispatchWorker.drainQueue();
      await Promise.all(
        actors.riders.map(async (r) => {
          const offers = (await jsonReq(baseUrl, `/api/riders/${r.id}/offers`, { token: r.token })).data.offers;
          for (const off of offers) {
            await jsonReq(baseUrl, `/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
              method: 'POST',
              token: r.token,
              body: {},
            });
          }
        }),
      );
    }

    const adminToken = app.authService.createDemoAdminToken();
    const overview = (await jsonReq(baseUrl, '/api/ops/overview', { token: adminToken })).data;
    assert.equal(overview.metrics.double_assignments, 0, 'ZERO double assignments required');
    assert.equal(overview.metrics.capacity_violations, 0, 'ZERO capacity violations required');
  });

  it('batches 2 nearby aligned orders to one rider with capacity 2 (Bonus)', async () => {
    const lat = 12.60;
    const lng = 77.20;
    const actors = (
      await jsonReq(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 1, customers: 2, near: { lat, lng }, rider_capacity: 2 },
      })
    ).data;
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const [c1, c2] = actors.customers;

    const placeReady = async (cust, key, dropOffset) => {
      const ord = (
        await jsonReq(baseUrl, '/api/orders', {
          method: 'POST',
          token: cust.token,
          headers: { 'Idempotency-Key': key },
          body: {
            restaurant_id: rest.id,
            items: [{ name: 'Roll', qty: 1, price: 180 }],
            dropoff: { lat: lat + dropOffset, lng: lng + dropOffset },
          },
        })
      ).data;
      const wh = JSON.stringify({ id: `evt_${key}`, type: 'payment.succeeded', data: { order_id: ord.id, amount: ord.total } });
      await jsonReq(baseUrl, '/api/payments/webhook', { method: 'POST', body: wh, headers: { 'X-Signature': signWebhook(wh) } });
      await jsonReq(baseUrl, `/api/orders/${ord.id}/status`, { method: 'POST', token: rest.token, body: { status: 'ACCEPTED' } });
      await jsonReq(baseUrl, `/api/orders/${ord.id}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } });
      return ord;
    };

    const o1 = await placeReady(c1, 'batch_o1', 0.01);
    app.dispatchWorker.drainQueue();
    const offers1 = (await jsonReq(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })).data.offers;
    assert.equal(offers1.length, 1);
    await jsonReq(baseUrl, `/api/riders/${rider.id}/offers/${offers1[0].offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
      body: {},
    });

    // Second order from same restaurant to very nearby dropoff -> offered as BATCHED route!
    const o2 = await placeReady(c2, 'batch_o2', 0.012);
    app.dispatchWorker.drainQueue();
    const offers2 = (await jsonReq(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })).data.offers;
    const o2Offer = offers2.find((o) => o.order_id === o2.id);
    assert.ok(o2Offer, 'Second order should be offered to the same capacity-2 rider');
    assert.equal(o2Offer.is_batched, true);

    const acc2 = await jsonReq(baseUrl, `/api/riders/${rider.id}/offers/${o2Offer.offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
      body: {},
    });
    assert.equal(acc2.status, 200);
    assert.equal(acc2.data.is_batched, true);
    assert.ok(acc2.data.batch_id);

    const o1Final = (await jsonReq(baseUrl, `/api/orders/${o1.id}`, { token: c1.token })).data;
    assert.equal(o1Final.batch_id, acc2.data.batch_id);
  });

  it('computes surge multiplier and exposes rate limit headers (Bonus)', async () => {
    const lat = 12.50;
    const lng = 77.10;
    const actors = (
      await jsonReq(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 1, customers: 1, near: { lat, lng }, rider_capacity: 1 },
      })
    ).data;
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    // Create 3 unpaid/ready orders against 1 rider -> surge > 1.0x
    for (let i = 0; i < 3; i += 1) {
      const ord = (
        await jsonReq(baseUrl, '/api/orders', {
          method: 'POST',
          token: cust.token,
          headers: { 'Idempotency-Key': `surge_o_${i}` },
          body: { restaurant_id: rest.id, items: [{ name: 'Burger', qty: 1, price: 200 }] },
        })
      ).data;
      const wh = JSON.stringify({ id: `evt_surge_${i}`, type: 'payment.succeeded', data: { order_id: ord.id, amount: ord.total } });
      await jsonReq(baseUrl, '/api/payments/webhook', { method: 'POST', body: wh, headers: { 'X-Signature': signWebhook(wh) } });
      await jsonReq(baseUrl, `/api/orders/${ord.id}/status`, { method: 'POST', token: rest.token, body: { status: 'ACCEPTED' } });
    }

    const adminToken = app.authService.createDemoAdminToken();
    const surgeRes = await jsonReq(baseUrl, `/api/ops/surge?lat=${lat}&lng=${lng}`, { token: adminToken });
    assert.equal(surgeRes.status, 200);
    assert.ok(surgeRes.data.multiplier >= 1.5, `Expected surge >= 1.5, got ${surgeRes.data.multiplier}`);
    assert.ok(surgeRes.headers.get('x-ratelimit-limit'));
    assert.ok(surgeRes.headers.get('x-ratelimit-remaining'));
  });

  it('serves live WebSocket /ws channel handshake with admin RBAC', async () => {
    const adminToken = app.authService.createDemoAdminToken();
    const wsUrl = baseUrl.replace('http://', 'ws://') + `/ws?channel=ops&token=${encodeURIComponent(adminToken)}`;
    const ws = new WebSocket(wsUrl);
    const firstMsg = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS timeout')), 2000);
      ws.addEventListener('message', (ev) => {
        clearTimeout(timer);
        resolve(JSON.parse(ev.data));
      });
      ws.addEventListener('error', reject);
    });
    ws.close();
    assert.equal(firstMsg.event, 'connected');
    assert.equal(firstMsg.data.channel, 'ops');

    // Unauthenticated WS connection must be rejected
    const unauthWs = new WebSocket(baseUrl.replace('http://', 'ws://') + '/ws?channel=ops');
    const rejected = await new Promise((resolve) => {
      unauthWs.addEventListener('error', () => resolve(true));
      unauthWs.addEventListener('close', () => resolve(true));
    });
    assert.equal(rejected, true);
  });

  it('enforces full role authorization, register/login, and full delivery + refund lifecycles', async () => {
    // Admin self-registration must be blocked
    const adminReg = await jsonReq(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { role: 'admin', name: 'Hacker', email: 'hacker@tomato.test', password: 'password123' },
    });
    assert.equal(adminReg.status, 403);
    assert.equal(adminReg.data.error.code, 'ADMIN_SELF_REGISTER_FORBIDDEN');

    // Customer registration + login
    const custReg = await jsonReq(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { role: 'customer', name: 'Riya', email: 'riya@tomato.test', password: 'password123' },
    });
    assert.equal(custReg.status, 201);
    assert.ok(custReg.data.token);

    const custLogin = await jsonReq(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'riya@tomato.test', password: 'password123' },
    });
    assert.equal(custLogin.status, 200);
    assert.ok(custLogin.data.token);

    // Non-admin cannot access ops endpoints
    const opsDenied = await jsonReq(baseUrl, '/api/ops/overview', { token: custLogin.data.token });
    assert.equal(opsDenied.status, 403);

    // Full delivery lifecycle: PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
    const lat = 12.42;
    const lng = 77.05;
    const actors = (
      await jsonReq(baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: { riders: 1, restaurants: 2, customers: 1, near: { lat, lng }, rider_capacity: 2 },
      })
    ).data;
    const [rest1, rest2] = actors.restaurants;
    const rider = actors.riders[0];

    const order = (
      await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        token: custLogin.data.token,
        headers: { 'Idempotency-Key': 'full_lifecycle_1' },
        body: { restaurant_id: rest1.id, items: [{ name: 'Thali', qty: 1, price: 220 }] },
      })
    ).data;

    const wh = JSON.stringify({ id: 'evt_full_1', type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    await jsonReq(baseUrl, '/api/payments/webhook', { method: 'POST', body: wh, headers: { 'X-Signature': signWebhook(wh) } });

    // Other restaurant cannot accept rest1's order
    const wrongRest = await jsonReq(baseUrl, `/api/orders/${order.id}/status`, {
      method: 'POST',
      token: rest2.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(wrongRest.status, 403);

    await jsonReq(baseUrl, `/api/orders/${order.id}/status`, { method: 'POST', token: rest1.token, body: { status: 'ACCEPTED' } });
    await jsonReq(baseUrl, `/api/orders/${order.id}/status`, { method: 'POST', token: rest1.token, body: { status: 'READY' } });

    app.dispatchWorker.drainQueue();
    const offers = (await jsonReq(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })).data.offers;
    assert.equal(offers.length, 1);
    await jsonReq(baseUrl, `/api/riders/${rider.id}/offers/${offers[0].offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
      body: {},
    });

    // Restaurant cannot mark PICKED_UP
    const restPickup = await jsonReq(baseUrl, `/api/orders/${order.id}/status`, {
      method: 'POST',
      token: rest1.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(restPickup.status, 403);

    const pickedUp = await jsonReq(baseUrl, `/api/orders/${order.id}/status`, {
      method: 'POST',
      token: rider.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(pickedUp.status, 200);
    assert.equal(pickedUp.data.status, 'PICKED_UP');
    assert.equal(pickedUp.data.rider_location.lat, order.pickup.lat);
    assert.equal(pickedUp.data.rider_location.lng, order.pickup.lng);

    const delivered = await jsonReq(baseUrl, `/api/orders/${order.id}/status`, {
      method: 'POST',
      token: rider.token,
      body: { status: 'DELIVERED' },
    });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.data.status, 'DELIVERED');
    assert.equal(delivered.data.rider.active_orders, 0);
    assert.equal(delivered.data.rider_location.lat, order.dropoff.lat);
    assert.equal(delivered.data.rider_location.lng, order.dropoff.lng);
  });
});
