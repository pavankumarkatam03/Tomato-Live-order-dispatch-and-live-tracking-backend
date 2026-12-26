#!/usr/bin/env node
/**
 * Tomato Live Simulator (G2)
 * Spawns 100 moving riders and 200 orders against a live Tomato Live backend.
 *
 * Usage:
 *   node scripts/simulate.mjs --url http://localhost:3000 --riders 100 --orders 200 --fast
 */
import crypto from 'node:crypto';

const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  if (idx === -1) return fallback;
  return args[idx + 1] ?? true;
}

const BASE_URL = String(getArg('url', 'http://localhost:3000')).replace(/\/$/, '');
const NUM_RIDERS = Number(getArg('riders', 100));
const NUM_ORDERS = Number(getArg('orders', 200));
const RIDER_CAPACITY = Number(getArg('capacity', 2));
const WEBHOOK_SECRET = String(getArg('secret', process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test'));
const ADMIN_TOKEN_ARG = getArg('token', process.env.ADMIN_TOKEN || null);
const FAST_MODE = args.includes('--fast');
const CENTER = { lat: 12.9716, lng: 77.5946 };

function signWebhook(raw) {
  const ts = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${raw}`).digest('hex');
  return `t=${ts},v1=${v1}`;
}

async function req(path, { method = 'GET', token = null, body = null, headers = {} } = {}) {
  const h = { ...headers };
  let payload;
  if (body !== null) {
    h['Content-Type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  if (token) h['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}${path}`, { method, headers: h, body: payload });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { ok: res.ok, status: res.status, data };
}

async function main() {
  const startedAt = Date.now();
  console.log(`\n🍅 Tomato Live Simulator`);
  console.log(`   Target:   ${BASE_URL}`);
  console.log(`   Fleet:    ${NUM_RIDERS} riders (capacity ${RIDER_CAPACITY})`);
  console.log(`   Workload: ${NUM_ORDERS} orders (${FAST_MODE ? 'FAST' : 'REALTIME 5s pings'} mode)\n`);

  // 1. Provision actors via eval hook
  const actorsRes = await req('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: NUM_RIDERS,
      restaurants: 12,
      customers: 60,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });
  if (!actorsRes.ok) {
    throw new Error(`Failed to create eval actors: HTTP ${actorsRes.status} ${JSON.stringify(actorsRes.data)}`);
  }

  const { riders, restaurants, customers } = actorsRes.data;
  const riderState = riders.map((r, idx) => {
    const angle = (idx * 2.39996) % (Math.PI * 2);
    const rad = 0.004 + Math.sqrt((idx + 1) / NUM_RIDERS) * 0.022;
    return {
      ...r,
      lat: CENTER.lat + Math.sin(angle) * rad,
      lng: CENTER.lng + Math.cos(angle) * rad,
      heading: Math.round(((angle * 180) / Math.PI + 360) % 360),
    };
  });

  // 2. Start moving riders emitting GPS pings
  let pingsSent = 0;
  let stopPings = false;
  const pingIntervalMs = FAST_MODE ? 1200 : 5000;
  const pingLoop = setInterval(async () => {
    if (stopPings) return;
    await Promise.all(
      riderState.map(async (r) => {
        r.lat += (Math.random() - 0.5) * 0.0014;
        r.lng += (Math.random() - 0.5) * 0.0014;
        const res = await req(`/api/riders/${r.id}/location`, {
          method: 'POST',
          token: r.token,
          body: { lat: r.lat, lng: r.lng, speed_mps: 6 + Math.random() * 6 },
        });
        if (res.ok) pingsSent += 1;
      }),
    );
  }, pingIntervalMs);

  // Initial ping pass
  await Promise.all(
    riderState.map((r) =>
      req(`/api/riders/${r.id}/location`, {
        method: 'POST',
        token: r.token,
        body: { lat: r.lat, lng: r.lng, speed_mps: 8 },
      }),
    ),
  );
  pingsSent += riderState.length;

  // 3. Create, pay via signed HMAC webhook, accept, and mark READY all orders
  const orderIds = [];
  const chunkSize = 25;
  for (let start = 0; start < NUM_ORDERS; start += chunkSize) {
    const end = Math.min(NUM_ORDERS, start + chunkSize);
    await Promise.all(
      Array.from({ length: end - start }, (_, offset) => {
        const i = start + offset;
        const cust = customers[i % customers.length];
        const rest = restaurants[i % restaurants.length];
        return (async () => {
          const ordRes = await req('/api/orders', {
            method: 'POST',
            token: cust.token,
            headers: { 'Idempotency-Key': `sim_${startedAt}_${i}` },
            body: {
              restaurant_id: rest.id,
              items: [{ name: 'Signature Biryani', qty: 1, price: 280 + (i % 5) * 30 }],
              dropoff: {
                lat: CENTER.lat + (Math.random() - 0.5) * 0.036,
                lng: CENTER.lng + (Math.random() - 0.5) * 0.044,
              },
            },
          });
          if (!ordRes.ok) return;
          const ord = ordRes.data;
          orderIds.push({ id: ord.id, restToken: rest.token, total: ord.total });

          const whBody = JSON.stringify({
            id: `evt_sim_${startedAt}_${i}`,
            type: 'payment.succeeded',
            data: { order_id: ord.id, amount: ord.total },
          });
          await req('/api/payments/webhook', {
            method: 'POST',
            body: whBody,
            headers: { 'X-Signature': signWebhook(whBody) },
          });
          await req(`/api/orders/${ord.id}/status`, {
            method: 'POST',
            token: rest.token,
            body: { status: 'ACCEPTED' },
          });
          await req(`/api/orders/${ord.id}/status`, {
            method: 'POST',
            token: rest.token,
            body: { status: 'READY' },
          });
        })();
      }),
    );
    process.stdout.write(`   Dispatched ${end}/${NUM_ORDERS} orders to queue...\r`);
  }
  console.log(`\n   All ${orderIds.length} orders paid & marked READY.`);

  // 4. Poll offers and accept atomically (delivering periodically so capacity frees for all 200 orders)
  let offersAccepted = 0;
  let offersContested = 0;
  const maxRounds = 10;

  for (let round = 1; round <= maxRounds; round += 1) {
    await new Promise((r) => setTimeout(r, FAST_MODE ? 500 : 1200));
    let acceptedThisRound = 0;

    await Promise.all(
      riderState.map(async (r) => {
        const offersRes = await req(`/api/riders/${r.id}/offers`, { token: r.token });
        if (!offersRes.ok) return;
        for (const off of offersRes.data.offers || []) {
          const acc = await req(`/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
            method: 'POST',
            token: r.token,
            body: {},
          });
          if (acc.ok) {
            offersAccepted += 1;
            acceptedThisRound += 1;
            // Progress some orders to DELIVERED in fast mode to free rider capacity
            if (FAST_MODE) {
              await req(`/api/orders/${off.order_id}/status`, {
                method: 'POST',
                token: r.token,
                body: { status: 'PICKED_UP' },
              });
              await req(`/api/orders/${off.order_id}/status`, {
                method: 'POST',
                token: r.token,
                body: { status: 'DELIVERED' },
              });
            }
          } else {
            offersContested += 1;
          }
        }
      }),
    );

    console.log(`   Round ${round}: accepted ${acceptedThisRound} offers (total ${offersAccepted})`);
    if (offersAccepted >= orderIds.length) break;
  }

  stopPings = true;
  clearInterval(pingLoop);

  let adminToken = ADMIN_TOKEN_ARG;
  if (!adminToken) {
    const bootRes = await req('/api/demo/bootstrap');
    if (bootRes.ok && bootRes.data?.admin_token) {
      adminToken = bootRes.data.admin_token;
    }
  }

  const overview = (await req('/api/ops/overview', { token: adminToken })).data;
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  const m = overview.metrics;

  console.log(`\n✅ Simulation Complete in ${elapsedSec}s`);
  console.log(`   Orders created:       ${orderIds.length}`);
  console.log(`   Offers accepted:      ${offersAccepted}`);
  console.log(`   Contested/lost races: ${offersContested}`);
  console.log(`   Batched orders:       ${m.batched_orders}`);
  console.log(`   GPS pings ingested:   ${pingsSent}`);
  console.log(`   Dispatch p50 / p95:   ${m.dispatch?.latency_ms?.p50}ms / ${m.dispatch?.latency_ms?.p95}ms`);
  console.log(`   Double assignments:   ${m.double_assignments}`);
  console.log(`   Capacity violations:  ${m.capacity_violations}`);

  if (m.double_assignments > 0 || m.capacity_violations > 0) {
    console.error('\n❌ SAFETY INVARIANT VIOLATED!');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
