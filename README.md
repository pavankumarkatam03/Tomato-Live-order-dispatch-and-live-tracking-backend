# Tomato Live — Order Dispatch & Live Tracking Backend

> High-concurrency real-time order dispatch, O(1) geospatial rider tracking, race-safe atomic assignment, signed payment webhooks, SSE & WebSocket streaming, tool-grounded AI support, and an interactive dark-mode live operations dashboard.

Built with **zero external runtime dependencies** on Node.js 24 (`node:sqlite` WAL + `BEGIN IMMEDIATE` transactions, native `node:http`, native `node:crypto`, native RFC 6455 WebSocket, native SSE). Starts in `< 150ms` locally or in Docker.

---

## Quick Start

```bash
# Start server (API + Live UI + OpenAPI /docs)
npm start
```

Open:
- **Live Command Center UI:** http://localhost:3000
- **Interactive OpenAPI 3.1 Docs:** http://localhost:3000/docs
- **OpenAPI Spec JSON:** http://localhost:3000/openapi.json
- **Health Check:** http://localhost:3000/health

Run tests & simulator:
```bash
# Full integration + parallel race + 100-rider/300-order stress test
npm test

# G2 Simulator: 100 moving riders & 200 orders against running server
npm run simulate:fast
```

---

## Architecture

```text
  HTTP Client / Mobile App / Evaluator
                │
                ▼
  ┌──────────────────────────────────────────┐
  │  HTTP + Rate Limiter + JWT/RBAC Gateway  │
  └──────┬────────────────┬──────────────┬───┘
         │                │              │
   POST /orders     POST /location   POST /payments/webhook
   POST /status     (O(1) grid idx)  (HMAC-SHA256 + dedup)
         │                │              │
         ▼                ▼              ▼
  ┌──────────────────┐  ┌──────────────────────────────┐
  │ SQLite WAL DB    │  │ In-Memory Spatial Grid Index │
  │ + Outbox Queue   │  │ Geohash + 60s Offline Sweep  │
  │ (dispatch_jobs)  │  │ Buffered Async DB Flush      │
  └──────┬───────────┘  └──────────────┬───────────────┘
         │ async poll / wake           │ radius query
         ▼                             ▼
  ┌──────────────────────────────────────────┐
  │  Async Dispatch Worker (out-of-request)  │
  │  • Expanding radius ring: 2→5→10→25 km   │
  │  • Route Batching scorer (2 orders/route)│
  │  • Surge-aware scoring (1.0x – 1.8x)     │
  │  • 30s offer timeout & auto re-dispatch  │
  └──────────────────────┬───────────────────┘
                         │ pub/sub
                         ▼
  ┌──────────────────────────────────────────┐
  │  Realtime Hub → SSE (/track) & WS (/ws)  │
  │  Live GPS, Status, Offers & Dynamic ETA  │
  └──────────────────────────────────────────┘
```

---

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP + WS port |
| `DB_PATH` | `./data/tomato-live.db` | SQLite WAL file path (`:memory:` for tests) |
| `JWT_SECRET` | dev secret | HS256 JWT signing secret |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for payment webhooks |
| `PAYMENT_WEBHOOK_MAX_SKEW_SECONDS` | `300` | Rejects replayed/stale webhook timestamps |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` |
| `RIDER_OFFLINE_AFTER_SECONDS` | `60` | Marks silent riders `OFFLINE` |
| `OFFER_TIMEOUT_SECONDS` | `30` | Dispatch offer expiry window |
| `RATE_LIMIT_ENABLED` | `true` | Sliding-window rate limiter toggle |

---

## Exact Required API & Test Hooks

### Core Endpoints
- `POST /api/orders` — Requires `Idempotency-Key` header. Returns top-level `{ id, status, total, ... }`. Replays return `200` with `Idempotency-Replayed: true`; conflicting payload with same key returns `409`.
- `POST /api/orders/:id/status` — Strict state machine: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (plus legal cancellations). Rejects `ACCEPTED` until `payment_status === 'SUCCEEDED'`. Transition to `READY` enqueues an async job in `dispatch_jobs` and returns immediately.
- `POST /api/riders/:id/location` — High-frequency GPS ping ingestion (`lat`, `lng`, optional `heading`, `speed_mps`). Updates spatial grid in O(1), recomputes ETAs, and broadcasts live updates.
- `POST /api/riders/:id/offers/:offerId/accept` — Atomic race-safe offer claim inside `BEGIN IMMEDIATE`.
- `POST /api/riders/:id/offers/:offerId/reject` — Immediately moves order to next nearest rider.
- `GET /api/orders/:id` — Returns order with `id`, `status`, `total`, `rider_location`, `eta_seconds`, `timeline`.
- `GET /api/orders/:id/track` — **SSE** live tracking (`Authorization: Bearer <jwt>` or `?token=<jwt>`). Emits `snapshot`, `status_changed`, `payment_updated`, `rider_assigned`, `location_update`.
- `POST /api/support/ask` — Tool-grounded AI support executing `get_order_status`, `get_payment_status`, `get_rider_location`, `get_dispatch_history`, and `classify_delay_reason`.

### WebSocket Realtime Channel (`/ws`)
- Order tracking: `ws://host/ws?channel=order&order_id=<id>&token=<jwt>` (requires customer/restaurant/rider owning order or admin)
- Global Ops stream: `ws://host/ws?channel=ops&token=<jwt>` (requires `admin` role)
- Client command: `{ "type": "subscribe_order", "order_id": "ord_..." }`

### Role-Based Access Control (RBAC) Matrix
| Endpoint | `customer` | `restaurant` | `rider` | `admin` |
|---|---|---|---|---|
| `POST /api/orders` | Own orders | ❌ | ❌ | ✅ |
| `POST /api/orders/:id/status` | Cancel (`PLACED`/`ACCEPTED`) | `ACCEPTED`/`READY`/Cancel (own) | `PICKED_UP`/`DELIVERED` (assigned) | ✅ |
| `POST /api/riders/:id/location` | ❌ | ❌ | Own rider ID | ✅ |
| `GET /api/riders/:id/offers` & `accept`/`reject` | ❌ | ❌ | Own rider ID | ✅ |
| `GET /api/riders/nearby` | ❌ | ✅ | ✅ | ✅ |
| `GET /api/orders/:id` & `/track` | Own orders | Own restaurant | Assigned or pending offer | ✅ |
| `GET /api/ops/overview`, `/delays`, `/stream` | ❌ | ❌ | ❌ | ✅ |
| `POST /api/auth/register` | Self-register | Self-register | Self-register | ❌ (seeded via `ADMIN_EMAIL`/`ADMIN_PASSWORD`) |

### Evaluation Test Hooks
1. `POST /api/eval/actors` (enabled by `ENABLE_EVAL_HOOKS=true`)
   - Request: `{"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}`
   - Response: `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`
2. `GET /api/riders/:id/offers`
   - Response: `{"offers": [{"offer_id", "order_id", ...}]}`
3. `POST /api/payments/webhook`
   - Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
   - Body: `{"id": "...", "type": "payment.succeeded", "data": {"order_id": "...", "amount": 250}}`
   - Verifies exact raw bytes with `crypto.timingSafeEqual`, rejects skew > 300s (`401`), deduplicates `event_id` idempotently.

---

## Walkthrough Deep-Dive Answers

### 1. How do you prevent double assignment and capacity overflow?
Every acceptance runs inside a single serialized **`BEGIN IMMEDIATE`** transaction with **two conditional atomic SQL guards** plus database constraints:
1. `UPDATE orders SET assigned_rider_id = ?, assigned_at = ? WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL` — strictly one transaction can ever flip `assigned_rider_id` from `NULL` to a rider.
2. `UPDATE riders SET active_orders = active_orders + 1 WHERE id = ? AND active_orders < capacity` (backed by SQL `CHECK (active_orders >= 0 AND active_orders <= capacity)`). If this returns `0` changed rows, the order claim is rolled back in the same transaction.
3. All other `PENDING` offers for the order are atomically marked `SUPERSEDED`.

### 2. What happens when a rider accepts after the 30-second timeout?
Two layers protect correctness:
- A background expiry sweeper marks overdue `PENDING` offers `EXPIRED` and immediately re-queues the order into `dispatch_jobs` for the next nearest rider.
- Inside the accept transaction itself, we re-check `offer.expires_at <= now`. Even if the sweeper hasn't ticked yet, a late accept marks the offer `EXPIRED`, commits that status, re-queues the order asynchronously, and responds with **`410 Gone` (`OFFER_EXPIRED`)** without touching the order assignment.

### 3. How do location writes scale for 50,000+ orders/day?
- Incoming `POST /api/riders/:id/location` pings update an **in-memory spatial grid index** (`~1.1 km` cells) in **O(1)** time without waiting on disk I/O.
- Nearest-rider lookups inspect only covering grid cells and refine via Haversine distance.
- Dirty rider snapshots and location history rows are **batch-flushed asynchronously** to SQLite WAL every 1.5s inside a single transaction.
- To scale horizontally across multiple nodes, swap `location.store.js` to Redis `GEOADD` / `GEORADIUS` with key TTLs — the rest of the codebase already depends on the exact same interface.

---

## Bonus Features Included
- **2-Order Route Batching:** Riders with `capacity >= 2` and 1 active order are offered a second order when pickup distance `<= 1.2 km` and dropoff is nearby (`<= 1.8 km`) or bearing-aligned (`<= 55°`).
- **Surge-Aware Dispatch:** Dynamic zone surge (`1.0x → 1.8x`) computed from unassigned demand vs free online riders adjusts ETA, pricing, and batching weight.
- **Sliding-Window Rate Limiting:** Per-tier limits (`general`, `location`, `support`) with standard `X-RateLimit-*` and `Retry-After` headers.

---

## Deployment (Docker / Render / Fly / Railway)

```bash
docker compose up --build
```
Set `ENABLE_EVAL_HOOKS=true` and `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` on your deployment environment for automated evaluation.
