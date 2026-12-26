import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createDatabase } from './db/database.js';
import { Errors, formatErrorResponse } from './utils/errors.js';
import { logger } from './utils/logger.js';
import {
  Router,
  createRequestId,
  parseJsonBody,
  readRawBody,
  sendJson,
  setCorsHeaders,
} from './utils/http.js';
import { validateLatLng, validateOptionalPositiveNumber } from './utils/validate.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { createRealtimeHub } from './modules/realtime/hub.js';
import { streamOpsEvents, streamOrderTracking } from './modules/realtime/sse.js';
import { attachWebSocketServer } from './modules/realtime/ws.js';
import { createAuthService } from './modules/auth/auth.service.js';
import { createLocationStore } from './modules/locations/location.store.js';
import { createSurgeService } from './modules/dispatch/surge.service.js';
import { createOrdersService } from './modules/orders/orders.service.js';
import { createPaymentsService } from './modules/payments/payments.service.js';
import { createOfferService } from './modules/dispatch/offer.service.js';
import { createDispatchWorker } from './modules/dispatch/dispatch.worker.js';
import { createSupportService } from './modules/support/support.service.js';
import { buildOpenApiSpec, renderDocsHtml } from './modules/docs/openapi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function createApp(configOverrides = {}) {
  const config = loadConfig(configOverrides);
  const db = createDatabase(config.dbPath);
  const hub = createRealtimeHub();
  const rateLimiter = createRateLimiter(config);

  const locationStore = createLocationStore({ db, config, hub });
  const authService = createAuthService({ db, config, locationStore });
  authService.ensureBootstrapAdmin();
  const surgeService = createSurgeService({ db, locationStore });

  let dispatchWorker = null;

  const ordersService = createOrdersService({
    db,
    config,
    locationStore,
    hub,
    surgeService,
    onOrderReady: () => dispatchWorker?.trigger(),
  });

  locationStore.setLocationUpdateHook((entry) => ordersService.handleRiderLocationUpdate(entry));

  const offerService = createOfferService({
    db,
    config,
    locationStore,
    hub,
    ordersService,
    onRequeueOrder: () => dispatchWorker?.trigger(),
  });

  dispatchWorker = createDispatchWorker({
    db,
    config,
    locationStore,
    surgeService,
    offerService,
    hub,
    ordersService,
  });

  const paymentsService = createPaymentsService({ db, config, hub, ordersService });
  const supportService = createSupportService({ db, config, locationStore, ordersService });

  function buildOpsOverview() {
    const orderRows = db
      .prepare('SELECT * FROM orders ORDER BY updated_at DESC LIMIT 120')
      .all()
      .map((r) => ordersService.serializeOrder(r, { includeTimeline: false }));

    const riderRows = db.prepare('SELECT * FROM riders ORDER BY updated_at DESC LIMIT 200').all();
    const riders = riderRows.map((r) => {
      const live = locationStore.getRiderLocation(r.id);
      return {
        id: r.id,
        name: r.name,
        vehicle_type: r.vehicle_type,
        capacity: r.capacity,
        active_orders: r.active_orders,
        status: live?.status || r.status,
        lat: live?.lat ?? r.lat,
        lng: live?.lng ?? r.lng,
        heading: live?.heading ?? r.heading ?? 0,
        speed_mps: live?.speed_mps ?? r.speed_mps ?? 0,
        seconds_since_ping: live?.seconds_since_ping ?? null,
        total_deliveries: r.total_deliveries,
      };
    });

    const restaurants = db.prepare('SELECT id, name, cuisine, lat, lng, avg_prep_seconds, is_open FROM restaurants LIMIT 50').all();

    // Integrity invariants — must always stay 0!
    const doubleAssignments = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1
         )`,
      )
      .get().cnt;
    const capacityViolations = db
      .prepare('SELECT COUNT(*) AS cnt FROM riders WHERE active_orders > capacity OR active_orders < 0')
      .get().cnt;

    const statusCounts = db
      .prepare('SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status')
      .all();

    const pendingOffers = db
      .prepare("SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE status = 'PENDING' AND expires_at > ?")
      .get(Date.now()).cnt;

    const batchedOrders = db
      .prepare('SELECT COUNT(*) AS cnt FROM orders WHERE batch_id IS NOT NULL')
      .get().cnt;

    const activeOrdersCount = orderRows.filter((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)).length;
    const onlineRidersCount = riders.filter((r) => r.status === 'ONLINE').length;

    const surgeZones = surgeService.getActiveSurgeZones(config.defaultCityLat, config.defaultCityLng);
    const maxSurge = surgeZones.reduce((m, z) => Math.max(m, z.multiplier), 1.0);

    return {
      timestamp: Date.now(),
      city_center: { lat: config.defaultCityLat, lng: config.defaultCityLng },
      metrics: {
        total_orders: db.prepare('SELECT COUNT(*) AS cnt FROM orders').get().cnt,
        active_orders: activeOrdersCount,
        total_riders: riders.length,
        online_riders: onlineRidersCount,
        pending_offers: pendingOffers,
        batched_orders: batchedOrders,
        max_surge: maxSurge,
        double_assignments: doubleAssignments,
        capacity_violations: capacityViolations,
        status_counts: Object.fromEntries(statusCounts.map((s) => [s.status, s.cnt])),
        dispatch: dispatchWorker.getStats(),
        location_store: locationStore.getStats(),
        realtime: hub.getStats(),
      },
      surge_zones: surgeZones,
      restaurants,
      riders,
      orders: orderRows,
    };
  }

  function ensureDemoCitySeeded() {
    const restCount = db.prepare('SELECT COUNT(*) AS cnt FROM restaurants').get().cnt;
    if (restCount > 0) return;
    authService.createEvalActors({
      riders: 18,
      restaurants: 6,
      customers: 4,
      near: { lat: config.defaultCityLat, lng: config.defaultCityLng },
      rider_capacity: 2,
    });
    logger.info('Seeded demo city for Tomato Live dashboard', {
      restaurants: 6,
      riders: 18,
      customers: 4,
    });
  }

  const router = new Router();

  // System & Docs
  router.get('/health', async ({ res }) => {
    sendJson(res, 200, {
      status: 'ok',
      service: 'tomato-live',
      uptime_seconds: Math.round(process.uptime()),
      eval_hooks_enabled: config.enableEvalHooks,
      location_store: locationStore.getStats(),
      dispatch: dispatchWorker.getStats(),
      realtime: hub.getStats(),
    });
  });

  router.get('/openapi.json', async ({ req, res }) => {
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const host = req.headers.host || `localhost:${config.port}`;
    sendJson(res, 200, buildOpenApiSpec(`${proto}://${host}`));
  });

  router.get('/docs', async ({ res }) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderDocsHtml());
  });

  // Auth routes
  router.post('/api/auth/register', async ({ body, res }) => {
    const result = authService.registerUser(body);
    sendJson(res, 201, result);
  });

  router.post('/api/auth/login', async ({ body, res }) => {
    const result = authService.login(body);
    sendJson(res, 200, result);
  });

  router.get('/api/auth/me', async ({ req, url, res }) => {
    const actor = authService.authenticate(req, url);
    sendJson(res, 200, { user: actor });
  });

  // Evaluation hook (EXACT contract required by test harness)
  router.post('/api/eval/actors', async ({ body, res }) => {
    if (!config.enableEvalHooks) {
      throw Errors.forbidden('Evaluation hooks are disabled on this deployment', 'EVAL_HOOKS_DISABLED');
    }
    const result = authService.createEvalActors(body);
    sendJson(res, 201, result);
  });

  // Demo helper tokens for frontend role-switching (gated by ENABLE_EVAL_HOOKS)
  router.get('/api/demo/bootstrap', async ({ res }) => {
    if (!config.enableEvalHooks) {
      throw Errors.forbidden('Demo bootstrap disabled when ENABLE_EVAL_HOOKS=false');
    }
    ensureDemoCitySeeded();
    const adminToken = authService.createDemoAdminToken();
    const overview = buildOpsOverview();
    const sampleCustomer = db.prepare("SELECT id, name FROM users WHERE role = 'customer' LIMIT 1").get();
    sendJson(res, 200, {
      admin_token: adminToken,
      sample_customer_id: sampleCustomer?.id || null,
      webhook_secret_hint: 'HMAC-SHA256 enabled (whsec_...)',
      overview,
    });
  });

  // Helper endpoint for frontend to trigger a REAL signed payment webhook (gated by ENABLE_EVAL_HOOKS)
  router.post('/api/demo/pay/:orderId', async ({ params, body, res }) => {
    if (!config.enableEvalHooks) {
      throw Errors.forbidden('Demo payment trigger disabled');
    }
    const order = db.prepare('SELECT id, total FROM orders WHERE id = ?').get(params.orderId);
    if (!order) throw Errors.notFound('Order', 'ORDER_NOT_FOUND');

    const payload = {
      id: body?.event_id || `evt_demo_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      type: body?.type || 'payment.succeeded',
      data: { order_id: order.id, amount: Number(order.total) },
    };
    const signed = paymentsService.signDemoWebhook(payload);
    const result = paymentsService.handleWebhook({
      rawBodyBuffer: Buffer.from(signed.raw, 'utf8'),
      signatureHeader: signed.header,
      payload,
    });
    sendJson(res, 200, {
      ...result,
      signature_header: signed.header,
      payload,
    });
  });

  // Orders
  router.post('/api/orders', async ({ req, url, body, res }) => {
    const actor = authService.authenticate(req, url);
    const idempotencyKey = req.headers['idempotency-key'];
    const { order, replayed } = ordersService.createOrder({ body, idempotencyKey, actor });
    sendJson(
      res,
      replayed ? 200 : 201,
      order,
      replayed ? { 'Idempotency-Replayed': 'true' } : {},
    );
  });

  router.get('/api/orders', async ({ req, url, res }) => {
    const actor = authService.authenticate(req, url, { required: true });
    const status = url.searchParams.get('status') || null;
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 100)));
    let orders = ordersService.listOrders({ status, limit });
    if (actor.role === 'customer') {
      orders = orders.filter((o) => o.customer_id === actor.userId);
    } else if (actor.role === 'restaurant') {
      orders = orders.filter((o) => o.restaurant_id === actor.restaurantId);
    } else if (actor.role === 'rider') {
      orders = orders.filter((o) => o.assigned_rider_id === actor.riderId);
    }
    sendJson(res, 200, { orders });
  });

  router.get('/api/orders/:id', async ({ req, url, params, res }) => {
    const actor = authService.authenticate(req, url);
    const order = ordersService.getOrderById(params.id, actor);
    sendJson(res, 200, order);
  });

  router.post('/api/orders/:id/status', async ({ req, url, params, body, res }) => {
    const actor = authService.authenticate(req, url);
    if (!body.status || typeof body.status !== 'string') {
      throw Errors.badRequest('VALIDATION_ERROR', 'status field is required');
    }
    const order = ordersService.transitionStatus({
      orderId: params.id,
      targetStatus: body.status.toUpperCase(),
      reason: body.reason || null,
      actor,
    });
    sendJson(res, 200, order);
  });

  // Realtime SSE Order Tracking (M5)
  router.get('/api/orders/:id/track', async ({ req, url, params, res }) => {
    const actor = authService.authenticate(req, url);
    const order = ordersService.getOrderById(params.id, actor);
    streamOrderTracking({ req, res, order, hub });
  });

  // Rider Location Ingestion (M3)
  router.post('/api/riders/:id/location', async ({ req, url, params, body, res }) => {
    const actor = authService.authenticate(req, url);
    if (actor.role === 'rider' && actor.riderId !== params.id) {
      throw Errors.forbidden('Riders can only update their own location');
    }
    if (!['rider', 'admin'].includes(actor.role)) {
      throw Errors.forbidden('Only riders or admins can ingest rider locations');
    }

    const riderExists = db.prepare('SELECT id FROM riders WHERE id = ?').get(params.id);
    if (!riderExists) throw Errors.notFound('Rider', 'RIDER_NOT_FOUND');

    validateLatLng(body.lat, body.lng, 'location');
    const heading =
      body.heading !== undefined && body.heading !== null
        ? validateOptionalPositiveNumber(body.heading, 'heading', 0) % 360
        : null;
    const speedMps = validateOptionalPositiveNumber(body.speed_mps, 'speed_mps', 0);
    const timestamp =
      typeof body.timestamp === 'number' && Number.isFinite(body.timestamp)
        ? body.timestamp
        : Date.now();

    const entry = locationStore.updateLocation({
      riderId: params.id,
      lat: body.lat,
      lng: body.lng,
      heading,
      speedMps,
      timestamp,
    });

    sendJson(res, 200, {
      ok: true,
      rider_id: entry.riderId,
      status: entry.status,
      geohash: entry.geohash,
      lat: entry.lat,
      lng: entry.lng,
      heading: entry.heading,
      speed_mps: entry.speedMps,
      last_ping_at: entry.lastPingAt,
    });
  });

  router.get('/api/riders/nearby', async ({ req, url, res }) => {
    const actor = authService.authenticate(req, url);
    authService.requireRole(actor, ['admin', 'restaurant', 'rider']);
    const lat = Number(url.searchParams.get('lat') ?? config.defaultCityLat);
    const lng = Number(url.searchParams.get('lng') ?? config.defaultCityLng);
    const radiusKm = Math.min(50, Math.max(0.2, Number(url.searchParams.get('radius_km') ?? 5)));
    validateLatLng(lat, lng, 'query');
    const nearby = locationStore.findNearbyOnlineRiders(lat, lng, radiusKm);
    sendJson(res, 200, { count: nearby.length, radius_km: radiusKm, riders: nearby });
  });

  // Dispatch Offers (exact test hook: GET /api/riders/:id/offers)
  router.get('/api/riders/:id/offers', async ({ req, url, params, res }) => {
    const actor = authService.authenticate(req, url);
    const includeAll = url.searchParams.get('include_all') === 'true';
    const result = offerService.listRiderOffers(params.id, actor, { includeAll });
    sendJson(res, 200, result);
  });

  router.post('/api/riders/:id/offers/:offerId/accept', async ({ req, url, params, res }) => {
    const actor = authService.authenticate(req, url);
    const result = offerService.acceptOffer({
      riderId: params.id,
      offerId: params.offerId,
      actor,
    });
    sendJson(res, 200, result);
  });

  router.post('/api/riders/:id/offers/:offerId/reject', async ({ req, url, params, res }) => {
    const actor = authService.authenticate(req, url);
    const result = offerService.rejectOffer({
      riderId: params.id,
      offerId: params.offerId,
      actor,
    });
    sendJson(res, 200, result);
  });

  // Signed Payment Webhook (M6 — EXACT contract)
  router.post('/api/payments/webhook', async ({ req, rawBody, body, res }) => {
    const signatureHeader = req.headers['x-signature'];
    const result = paymentsService.handleWebhook({
      rawBodyBuffer: rawBody,
      signatureHeader,
      payload: body,
    });
    sendJson(res, 200, result);
  });

  // AI Support (M7 — grounded tool-calling & per-order history)
  router.post('/api/support/ask', async ({ req, url, body, res }) => {
    const actor = authService.authenticate(req, url, { required: false });
    const result = await supportService.ask({ body, actor });
    sendJson(res, 200, result);
  });

  router.get('/api/support/history/:orderId', async ({ req, url, params, res }) => {
    const actor = authService.authenticate(req, url, { required: !config.enableEvalHooks });
    const result = supportService.getOrderSupportHistory({ orderId: params.orderId, actor });
    sendJson(res, 200, result);
  });

  // Ops & Realtime Monitoring (Admin RBAC)
  router.get('/api/ops/overview', async ({ req, url, res }) => {
    const actor = authService.authenticate(req, url);
    authService.requireRole(actor, ['admin']);
    sendJson(res, 200, buildOpsOverview());
  });

  router.get('/api/ops/delays', async ({ req, url, res }) => {
    const actor = authService.authenticate(req, url);
    authService.requireRole(actor, ['admin']);
    sendJson(res, 200, supportService.getOpsDelayReport());
  });

  router.get('/api/ops/surge', async ({ req, url, res }) => {
    const actor = authService.authenticate(req, url);
    authService.requireRole(actor, ['admin', 'restaurant', 'rider', 'customer']);
    const lat = url.searchParams.get('lat');
    const lng = url.searchParams.get('lng');
    if (lat !== null && lng !== null) {
      const surge = surgeService.getSurgeForLocation(Number(lat), Number(lng));
      sendJson(res, 200, surge);
      return;
    }
    sendJson(res, 200, {
      zones: surgeService.getActiveSurgeZones(config.defaultCityLat, config.defaultCityLng),
    });
  });

  router.get('/api/ops/stream', async ({ req, url, res }) => {
    const actor = authService.authenticate(req, url);
    authService.requireRole(actor, ['admin']);
    streamOpsEvents({ req, res, initialSnapshot: buildOpsOverview(), hub });
  });

  router.get('/api/restaurants', async ({ res }) => {
    const rows = db.prepare('SELECT id, name, cuisine, lat, lng, avg_prep_seconds, is_open FROM restaurants LIMIT 100').all();
    sendJson(res, 200, { restaurants: rows });
  });

  // Static frontend serving
  function tryServeStatic(pathname, res) {
    const safePath = pathname === '/' ? '/index.html' : pathname;
    const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
    if (!resolved.startsWith(PUBLIC_DIR)) return false;
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) return false;
    const ext = path.extname(resolved);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(resolved).pipe(res);
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const requestId = req.headers['x-request-id'] || createRequestId();
    res.setHeader('X-Request-Id', requestId);
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const startMs = Date.now();
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      // Soft auth check strictly for per-actor rate-limiting buckets
      let rateActorId = null;
      try {
        const maybeActor = authService.authenticate(req, url, { required: false });
        rateActorId = maybeActor?.riderId || maybeActor?.userId || null;
      } catch {
        rateActorId = null;
      }
      rateLimiter.check(req, res, pathname, rateActorId);

      const match = router.match(req.method, pathname);
      if (!match) {
        if (req.method === 'GET' && tryServeStatic(pathname, res)) return;
        throw Errors.notFound(`Route ${req.method} ${pathname}`, 'ROUTE_NOT_FOUND');
      }

      let rawBody = Buffer.alloc(0);
      let body = {};
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        rawBody = await readRawBody(req);
        body = parseJsonBody(rawBody);
      }

      await match.route.handler({ req, res, url, params: match.params, rawBody, body, requestId });

      logger.debug('HTTP request completed', {
        request_id: requestId,
        method: req.method,
        path: pathname,
        status: res.statusCode,
        duration_ms: Date.now() - startMs,
      });
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const { status, body } = formatErrorResponse(err, requestId);
      if (status >= 500) {
        logger.error('Unhandled request error', {
          request_id: requestId,
          method: req.method,
          path: pathname,
          error: err.message,
          stack: err.stack,
        });
      }
      sendJson(res, status, body);
    }
  });

  const wsServer = attachWebSocketServer({ server, hub, ordersService, authService });

  function startBackgroundServices() {
    locationStore.start();
    offerService.start();
    dispatchWorker.start();
  }

  function stopBackgroundServices() {
    dispatchWorker.stop();
    offerService.stop();
    locationStore.stop();
    rateLimiter.stop();
    wsServer.closeAll();
  }

  return {
    server,
    db,
    config,
    hub,
    locationStore,
    authService,
    ordersService,
    paymentsService,
    offerService,
    dispatchWorker,
    surgeService,
    supportService,
    ensureDemoCitySeeded,
    startBackgroundServices,
    stopBackgroundServices,
  };
}
