# Architecture — Tomato Live

## System Diagram

```mermaid
flowchart TD
    Client["Clients (Customer / Restaurant / Rider / Ops)"] --> Gateway["HTTP & WebSocket Gateway<br/>(Rate Limiter + HS256 JWT + RBAC)"]

    Gateway -->|POST /api/orders<br/>POST /api/orders/:id/status| Orders["Orders Service<br/>(State Machine + Idempotency)"]
    Gateway -->|POST /api/payments/webhook| Payments["Payments Service<br/>(HMAC-SHA256 + Dedup)"]
    Gateway -->|POST /api/riders/:id/location| LocStore["In-Memory Spatial Grid<br/>(~1.1km cells + Geohash)"]
    Gateway -->|POST /api/riders/:id/offers/:id/accept| Offers["Offer Service<br/>(Atomic Claim)"]
    Gateway -->|POST /api/support/ask| Support["Grounded Support Engine<br/>(Read-Only Tool Calls)"]

    Orders -->|Transactional Outbox| DB[("SQLite WAL<br/>(BEGIN IMMEDIATE)")]
    Payments --> DB
    Offers --> DB
    Support --> DB
    LocStore -->|Async Batch Flush (1.5s)<br/>& 60s Offline Sweep| DB

    DB -->|Poll / Trigger| Worker["Async Dispatch Worker<br/>(Expanding Radii 2→5→10→25 km<br/>Surge + Same-Route Batching)"]
    Worker -->|Create Offer (30s TTL)| DB

    Orders -->|Publish| Hub["Realtime Pub/Sub Hub"]
    Payments -->|Publish| Hub
    Offers -->|Publish| Hub
    LocStore -->|Publish| Hub
    Worker -->|Publish| Hub

    Hub -->|SSE| SSE["GET /api/orders/:id/track<br/>GET /api/ops/stream"]
    Hub -->|RFC 6455 WS| WS["/ws?channel=order|ops"]
```

## Dispatch & Concurrency Flow

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant API as Order API
    participant DB as SQLite WAL
    participant W as Dispatch Worker
    participant D as Rider
    participant C as Customer (SSE/WS)

    R->>API: POST /api/orders/:id/status {READY}
    API->>DB: BEGIN IMMEDIATE: update status + insert dispatch_jobs
    API-->>R: 200 OK (returns immediately)

    W->>DB: Poll due dispatch_jobs
    W->>W: Query spatial grid (2km → 5km → 10km → 25km)
    W->>DB: Insert dispatch_offers (PENDING, expires_at = +30s)

    D->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>DB: BEGIN IMMEDIATE
    Note over API,DB: 1. Check offer PENDING & not expired<br/>2. UPDATE orders SET assigned_rider_id=? WHERE status='READY' AND assigned_rider_id IS NULL<br/>3. UPDATE riders SET active_orders=active_orders+1 WHERE active_orders < capacity<br/>4. Mark competing offers SUPERSEDED
    API-->>D: 200 OK (or 409 / 410 if race lost or expired)
    API->>C: Push rider_assigned + live ETA
```

---

## Data Model

Defined in [src/db/schema.sql](./src/db/schema.sql) with `PRAGMA journal_mode = WAL` and `PRAGMA foreign_keys = ON`.

| Table | Purpose | Key Constraints / Indexes |
|---|---|---|
| `users` | Auth accounts (`customer`, `restaurant`, `rider`, `admin`) | `email` unique, scrypt password hashes |
| `restaurants` | Pickup coordinates and average prep time | `owner_user_id -> users(id)` |
| `riders` | Carrying capacity, active load, online/offline state, latest coordinates | `CHECK (capacity BETWEEN 1 AND 5)`, `CHECK (active_orders >= 0 AND active_orders <= capacity)` |
| `orders` | Order lifecycle, totals, surge multiplier, pickup/dropoff, ETA, timestamps | `UNIQUE (customer_id, idempotency_key)`, status `CHECK` constraint |
| `order_events` | Immutable audit timeline (`ORDER_PLACED`, `PAYMENT_SUCCEEDED`, `STATUS_*`, `RIDER_ASSIGNED`) | `idx_order_events_order(order_id, id)` |
| `dispatch_offers` | Rider offers with distance, batch flag, score, and 30s `expires_at` | `idx_offers_rider_status(rider_id, status, expires_at)` |
| `dispatch_jobs` | Transactional outbox queue for `READY` orders awaiting rider assignment | `order_id UNIQUE`, `idx_dispatch_jobs_due(status, next_run_at)` |
| `payment_events` | Processed payment webhook records for idempotency | `event_id UNIQUE` |
| `rider_location_history` | Sampled GPS breadcrumb trail (pruned by retention window) | `idx_location_history_rider(rider_id, recorded_at)` |
| `support_logs` | Per-order support questions, grounded answers, delay category, and tool-call JSON | Queried by `order_id` for per-order history |

---

## Trade-offs & Scaling Decisions

### 1. SQLite WAL + `BEGIN IMMEDIATE` vs. Postgres + Redis Locks
- **Choice**: Built-in `node:sqlite` in WAL mode with `BEGIN IMMEDIATE` write transactions.
- **Why**: Zero external infrastructure to provision or fail during single-node deployment; `BEGIN IMMEDIATE` serializes concurrent offer claims at the engine level so two riders can never claim the same order or exceed `capacity`.
- **Trade-off**: Single-writer throughput on one node. Moving to multi-node horizontal scaling requires swapping `src/db/database.js` to Postgres (`SELECT ... FOR UPDATE SKIP LOCKED` or conditional `UPDATE ... RETURNING`).

### 2. In-Memory Spatial Grid vs. Redis GEO
- **Choice**: In-memory `Map<cellKey, Set<riderId>>` (`~1.1 km` grid cells) with Haversine refinement and batched 1.5s DB flushes.
- **Why**: `POST /api/riders/:id/location` completes in O(1) memory time without blocking on disk writes, easily handling 5s pings across hundreds of riders.
- **Trade-off**: State lives in process memory (hydrated from SQLite on startup). Multi-node scaling requires replacing `src/modules/locations/location.store.js` with Redis `GEOADD`/`GEOSEARCH`.

### 3. Transactional Outbox (`dispatch_jobs`) vs. External Queue
- **Choice**: Insert into `dispatch_jobs` inside the same transaction that moves an order to `READY`, paired with `setImmediate` worker wakeup and a 150ms fallback poll.
- **Why**: Guarantees an order never becomes `READY` without a dispatch job (no dual-write drift between DB and a separate broker) while keeping HTTP latency low.
- **Trade-off**: Polling adds minor idle CPU overhead; at higher scale, `LISTEN/NOTIFY` or a dedicated broker (BullMQ/RabbitMQ) would decouple worker processes.

### 4. Native SSE + RFC 6455 WebSocket vs. Socket.IO
- **Choice**: Native `text/event-stream` SSE (`/api/orders/:id/track`) and a zero-dependency RFC 6455 WebSocket server (`/ws`).
- **Why**: Standard `EventSource` and `WebSocket` clients connect with no client SDK overhead and automatic browser reconnect for SSE.
- **Trade-off**: Pub/sub (`src/modules/realtime/hub.js`) is in-process; multi-instance fan-out would require Redis Pub/Sub.

### 5. Deterministic Tool-Grounded Support vs. External LLM
- **Choice**: `POST /api/support/ask` executes 5 read-only tools (`get_order_status`, `get_payment_status`, `get_rider_location`, `get_dispatch_history`, `classify_delay_reason`) and formats answers strictly from tool outputs.
- **Why**: Zero external API latency or failure modes, and impossible for the assistant to hallucinate an order status or ETA.
- **Trade-off**: Responses are structured and factual rather than free-form conversational prose.
