# Architecture — Tomato Live

## System Diagram

```mermaid
flowchart TD
    classDef client fill:#1e293b,stroke:#64748b,color:#f8fafc,stroke-width:1.5px
    classDef gateway fill:#7c2d12,stroke:#fb923c,color:#fff7ed,stroke-width:2px
    classDef service fill:#1e3a8a,stroke:#60a5fa,color:#eff6ff,stroke-width:1.5px
    classDef spatial fill:#065f46,stroke:#34d399,color:#ecfdf5,stroke-width:1.5px
    classDef storage fill:#4c1d95,stroke:#a78bfa,color:#f5f3ff,stroke-width:2px
    classDef worker fill:#831843,stroke:#f472b6,color:#fdf2f8,stroke-width:2px
    classDef realtime fill:#0f766e,stroke:#2dd4bf,color:#f0fdfa,stroke-width:1.5px

    Client["Clients: Customer, Restaurant, Rider, Ops"]:::client --> Gateway["HTTP & WebSocket Gateway - Rate Limiter, JWT, RBAC"]:::gateway

    subgraph Core["Core API Modules"]
        Orders["Orders Service - State Machine & Idempotency"]:::service
        Payments["Payments Service - HMAC-SHA256 & Dedup"]:::service
        Offers["Offer Service - Atomic Claim"]:::service
        Support["Grounded Support - Read-Only Tools"]:::service
        LocStore["Spatial Grid Index - 1.1km Cells & Geohash"]:::spatial
    end

    Gateway -->|"POST /orders, /status"| Orders
    Gateway -->|"POST /payments/webhook"| Payments
    Gateway -->|"POST /riders/:id/location"| LocStore
    Gateway -->|"POST /offers/:id/accept"| Offers
    Gateway -->|"POST /support/ask"| Support

    subgraph Persistence["Persistence & Async Dispatch"]
        DB[("SQLite WAL - BEGIN IMMEDIATE")]:::storage
        Worker["Async Dispatch Worker - Radii 2 to 25km, Surge, Batching"]:::worker
    end

    Orders -->|"Outbox: dispatch_jobs"| DB
    Payments --> DB
    Offers --> DB
    Support --> DB
    LocStore -->|"Batch Flush & 60s Sweep"| DB

    DB -->|"Poll & Trigger"| Worker
    Worker -->|"Create Offer 30s TTL"| DB

    subgraph Streaming["Realtime Fan-Out"]
        Hub["Realtime Pub/Sub Hub"]:::realtime
        SSE["SSE: /api/orders/:id/track & /api/ops/stream"]:::realtime
        WS["WebSocket: /ws?channel=order or ops"]:::realtime
    end

    Orders --> Hub
    Payments --> Hub
    Offers --> Hub
    LocStore --> Hub
    Worker --> Hub

    Hub --> SSE
    Hub --> WS
```

## Dispatch & Concurrency Flow

```mermaid
sequenceDiagram
    autonumber
    actor C as Frontend / Customer
    actor R as Restaurant
    participant API as Order & Offer API
    participant DB as SQLite WAL
    participant W as Dispatch Worker
    actor D1 as Rider 1
    actor D2 as Rider 2

    rect rgb(30, 58, 138)
        Note over C,DB: Stage 1 - Idempotent Order & Signed Payment Gate
        C->>API: POST /api/orders + Idempotency-Key
        API->>DB: Insert order PLACED
        API-->>C: 201 Created + SSE /track
        API->>DB: POST /api/payments/webhook - HMAC verified
        Note over DB: payment_status = SUCCEEDED
    end

    rect rgb(88, 28, 135)
        Note over R,W: Stage 2 - Kitchen Prep & Transactional Outbox
        R->>API: POST /status ACCEPTED then READY
        API->>DB: BEGIN IMMEDIATE - update READY + insert dispatch_jobs
        API-->>R: 200 OK immediately
        W->>DB: Poll due dispatch_jobs
        W->>DB: Create dispatch_offers with 30s TTL
    end

    rect rgb(131, 24, 67)
        Note over D1,DB: Stage 3 - Parallel Accept Race
        par Concurrent Rider Accepts
            D1->>API: POST /offers/id/accept
        and
            D2->>API: POST /offers/id/accept
        end
        API->>DB: BEGIN IMMEDIATE - conditional UPDATE WHERE assigned_rider_id IS NULL
        alt Rider 1 wins lock
            API-->>D1: 200 OK - assigned and capacity incremented
            API-->>D2: 409 ORDER_ALREADY_ASSIGNED
        else Accepted after 30s TTL
            API-->>D1: 410 OFFER_EXPIRED - requeued to next rider
        end
    end

    rect rgb(15, 118, 110)
        Note over D1,C: Stage 4 - Live Tracking & Frontend Updates
        D1->>API: POST /riders/:id/location every 5s
        API-->>C: SSE location_update + dynamic ETA
        D1->>API: POST /status PICKED_UP then DELIVERED
        API-->>C: SSE status_changed + rider moved to destination
    end
```

## Present Stage & Frontend UI Mapping

```mermaid
flowchart LR
    classDef placed fill:#78350f,stroke:#f59e0b,color:#fef3c7,stroke-width:2px
    classDef paid fill:#065f46,stroke:#10b981,color:#d1fae5,stroke-width:2px
    classDef accepted fill:#164e63,stroke:#06b6d4,color:#cffafe,stroke-width:2px
    classDef ready fill:#4c1d95,stroke:#a78bfa,color:#ede9fe,stroke-width:2px
    classDef picked fill:#1e3a8a,stroke:#60a5fa,color:#dbeafe,stroke-width:2px
    classDef delivered fill:#14532d,stroke:#22c55e,color:#dcfce7,stroke-width:2px
    classDef cancelled fill:#7f1d1d,stroke:#ef4444,color:#fee2e2,stroke-width:2px

    S1["1. PLACED - Amber Badge"]:::placed -->|"Signed Webhook"| S2["2. PAID - Green Payment Badge"]:::paid
    S2 -->|"Restaurant Accept"| S3["3. ACCEPTED - Cyan Stepper"]:::accepted
    S3 -->|"Food Ready"| S4["4. READY - Purple Pulse & Outbox"]:::ready
    S4 -->|"Rider Accept + 5s GPS"| S5["5. PICKED_UP - Live Map Route"]:::picked
    S5 -->|"Reached Dropoff"| S6["6. DELIVERED - Done & Capacity Freed"]:::delivered
    S1 -.->|"Cancel"| S7["CANCELLED - Red Badge"]:::cancelled
    S3 -.->|"Cancel + Refund"| S7
    S4 -.->|"Cancel + Refund"| S7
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
