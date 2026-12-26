# Tomato Live

Backend service for high-frequency food delivery dispatch, live rider tracking, payment webhook verification, and tool-grounded order support. Built on Node.js (`>=22.5.0`) with zero external runtime dependencies (`node:http`, `node:sqlite` in WAL mode, `node:crypto`).

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system diagram, database schema, and engineering trade-offs.

---

## Setup

### Local (Node.js)

```bash
cp .env.example .env
npm start
```

Live deployment endpoints:
- Live Operations Console: `https://tomato-live-udc7.onrender.com`
- OpenAPI 3.1 UI: `https://tomato-live-udc7.onrender.com/docs`
- OpenAPI Spec JSON: `https://tomato-live-udc7.onrender.com/openapi.json`
- Health Check: `https://tomato-live-udc7.onrender.com/health`

Run integration tests and load simulator:

```bash
# Integration, race-condition, RBAC, and 100-rider/300-order stress tests
npm test

# G2 simulator: 200 orders and 100 moving riders against a running server
npm run simulate:fast
```

### Docker / Render

```bash
docker compose up --build
```

For Render deployments, `render.yaml` configures Docker build, `ENABLE_EVAL_HOOKS=true`, and `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`.

---

## Environment Configuration (`.env.example`)

Copy `.env.example` to `.env` before running locally.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP and WebSocket port |
| `HOST` | `0.0.0.0` | Bind address |
| `DB_PATH` | `./data/tomato-live.db` | SQLite WAL file path (`:memory:` in tests) |
| `JWT_SECRET` | dev secret | HS256 signing key for auth tokens |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `POST /api/payments/webhook` |
| `PAYMENT_WEBHOOK_MAX_SKEW_SECONDS` | `300` | Max allowed webhook timestamp skew |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` and `/api/demo/*` |
| `RIDER_OFFLINE_AFTER_SECONDS` | `60` | Marks silent riders `OFFLINE` |
| `OFFER_TIMEOUT_SECONDS` | `30` | Dispatch offer expiry window |
| `DISPATCH_POLL_INTERVAL_MS` | `150` | Async worker poll interval |
| `DISPATCH_RADII_KM` | `2,5,10,25` | Expanding search rings |
| `DISPATCH_BATCH_MAX_PICKUP_KM` | `1.2` | Max pickup distance for 2-order batching |
| `DISPATCH_BATCH_MAX_DROPOFF_KM` | `1.8` | Max dropoff distance for 2-order batching |
| `RATE_LIMIT_ENABLED` | `true` | Sliding-window rate limiter toggle |
| `LOCATION_HISTORY_RETENTION_HOURS` | `24` | Retention window for `rider_location_history` |
| `ADMIN_EMAIL` | *(empty)* | Optional startup admin email |
| `ADMIN_PASSWORD` | *(empty)* | Optional startup admin password |

---

## Test Logins & Actor Tokens

Self-registration is open for `customer`, `restaurant`, and `rider` roles (`POST /api/auth/register` + `POST /api/auth/login`). Self-registering as `admin` returns `403`.

1. **Automated / Evaluation Actors** (`ENABLE_EVAL_HOOKS=true`):
   ```bash
   curl -X POST https://tomato-live-udc7.onrender.com/api/eval/actors \
     -H "Content-Type: application/json" \
     -d '{"riders": 3, "restaurants": 1, "customers": 2, "near": {"lat": 12.9716, "lng": 77.5946}, "rider_capacity": 2}'
   ```
   Returns signed JWTs for every generated actor:
   `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`.

2. **Standard Register & Login**:
   - `POST /api/auth/register` with `{"role": "customer", "name": "Riya", "email": "riya@example.com", "password": "password123"}`
   - `POST /api/auth/login` with `{"email": "riya@example.com", "password": "password123"}`

3. **Admin Login**:
   - Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` to seed an admin account on startup, then sign in via `POST /api/auth/login`.
   - In dev/demo mode (`ENABLE_EVAL_HOOKS=true`), `GET /api/demo/bootstrap` also returns a demo `admin_token` for the dashboard.

---

## Feature Status

| Requirement | Status | Implementation |
|---|---|---|
| **M1** Auth, RBAC, validation, uniform error format | Done | HS256 JWT (`src/utils/jwt.js`), role + ownership checks, `{ error: { code, message, details, request_id } }` |
| **M2** Order state machine & idempotent creation | Done | `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + legal cancellations; `UNIQUE(customer_id, idempotency_key)` |
| **M3** High-frequency rider locations & 60s offline sweep | Done | O(1) in-memory spatial grid + batched SQLite flush + 5s sweeper marking silent riders `OFFLINE` |
| **M4** Async dispatch, 30s timeout, race-safe accept | Done | `dispatch_jobs` outbox worker, 30s offer expiry, serialized `BEGIN IMMEDIATE` claim with capacity `CHECK` |
| **M5** Live tracking with dynamic ETA | Done | SSE (`GET /api/orders/:id/track`) and WebSocket (`/ws`), recalculated on every location ping |
| **M6** Signed payment webhooks & payment gate | Done | HMAC-SHA256 `X-Signature` check (`timingSafeEqual`, skew <= 300s), `payment_events` dedup, blocks `ACCEPTED` until paid |
| **M7** Grounded AI support & delay classification | Done | `POST /api/support/ask` + `GET /api/support/history/:orderId`, backed by read-only DB/location tool calls |
| **G1** Dispatch race integration tests | Done | `tests/integration.test.js` (12 tests, including 5-way parallel accept race and 100-rider/300-order stress test) |
| **G2** 200-order / 100-rider simulator | Done | `scripts/simulate.mjs` |
| **Bonus** Route batching, surge pricing, rate limiting | Done | Same-route 2-order batching, 1.0x-1.8x zone surge, sliding-window rate limiter with `X-RateLimit-*` headers |

---

## API & Realtime Contract

### Core Endpoints

- `POST /api/orders` — Requires `Idempotency-Key` header. Replays return `200` with `Idempotency-Replayed: true`; mismatched payloads with the same key return `409`.
- `POST /api/orders/:id/status` — Transitions order status. `READY` enqueues an async job in `dispatch_jobs` and returns immediately. `PICKED_UP` and `DELIVERED` update the rider's location to pickup/dropoff coordinates.
- `GET /api/orders/:id` — Returns `{ id, status, total, rider_location, eta_seconds, timeline, ... }`.
- `POST /api/riders/:id/location` — Ingests `{ lat, lng, heading, speed_mps }`.
- `GET /api/riders/:id/offers` — Returns `{"offers": [{"offer_id", "order_id", ...}]}`.
- `POST /api/riders/:id/offers/:offerId/accept` — Atomic offer claim; returns `410 OFFER_EXPIRED` after 30s or `409` if already claimed/at capacity.
- `POST /api/payments/webhook` — Verifies `X-Signature: t=<unix>,v1=<hex>` against the raw request body.
- `POST /api/support/ask` — Executes `get_order_status`, `get_payment_status`, `get_rider_location`, `get_dispatch_history`, and `classify_delay_reason`.
- `GET /api/support/history/:orderId` — Returns stored support conversations for a specific order.

### Realtime Channels

- **SSE**: `GET /api/orders/:id/track` (JWT via `Authorization: Bearer <token>` or `?token=<jwt>`). Emits `snapshot`, `status_changed`, `payment_updated`, `rider_assigned`, and `location_update`.
- **WebSocket**:
  - Order channel: `ws://host/ws?channel=order&order_id=<id>&token=<jwt>`
  - Ops channel (admin only): `ws://host/ws?channel=ops&token=<jwt>`

---

## AI Usage Log

| Area | How AI Was Used | Verification |
|---|---|---|
| Architecture & boilerplate | Drafted module layout, OpenAPI 3.1 spec (`src/modules/docs/openapi.js`), and dashboard UI (`public/`) | Reviewed all routes and schemas against required contract |
| Concurrency & edge cases | Generated initial race-condition and stress test scenarios in `tests/integration.test.js` | Executed `npm test` (12/12 passing) and `npm run simulate:fast` (0 double assignments, 0 capacity violations) |
| Runtime AI support (`M7`) | `POST /api/support/ask` uses deterministic, read-only SQLite/location tool calls with no external LLM dependency | Tested against live, missing, and delayed orders to confirm zero fabricated statuses |
