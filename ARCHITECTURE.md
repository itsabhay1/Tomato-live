# Tomato Live architecture

[Setup and evaluator access](README.md) | [Live API schema](https://tomato-live-vyz9.onrender.com/docs/openapi.json)

## System boundary

One persistent Node.js process serves HTTP, holds authenticated streams and runs background jobs. Feature modules share a PostgreSQL pool and Redis command connection. A modular monolith keeps deployment affordable and lets assignment, load and offer changes commit in one transaction. BullMQ separates rider discovery from restaurant HTTP latency. CPU, memory and database connections remain shared resources.

```mermaid
flowchart LR
  Clients[Customers, restaurants, riders] -->|HTTPS and JWT| API
  Pay[Webhook sender] -->|Signed bytes| API
  subgraph Process[Node.js container]
    API[Express routes]
    Stream[Tracking registry]
    Publisher[Outbox publisher]
    Worker[Dispatch worker]
    Expiry[Expiry and recovery]
    Support[Read-only support tools]
    API --> Stream
    API --> Support
  end
  API --> PG[(PostgreSQL)]
  API --> Redis[(Redis or Valkey)]
  PG -->|Due events| Publisher
  Publisher -->|BullMQ| Redis
  Redis -->|Jobs| Worker
  Worker --> PG
  Expiry --> PG
  Redis -->|Pub/Sub| Stream
  Stream --> PG
  Stream -->|SSE| Clients
  Support --> PG
  Support --> Redis
  Support <-->|Function calls and results| Gemini
```

| Code | Responsibility |
|---|---|
| `src/server.js`, `src/app.js` | Runtime lifecycle and dependency-injected Express routes. Importing the app does not start workers. |
| `src/config`, `src/infra`, `src/db` | Validated settings, pooled connections, rate limits, performance counters, migrations and transaction helper |
| `src/modules/auth`, `eval` | Credentials, role and ownership checks, transactional bulk provisioning |
| `orders`, `payments` | Idempotency, lifecycle, history and signed payment events |
| `riders`, `outbox`, `dispatch` | Presence, discovery, durable publication, route planning, offer reservation, expiration and acceptance |
| `tracking`, `support` | Stream fan-out, shared distance and ETA functions, grounded answers |
| `tests`, `scripts` | Isolated integration tests, verification clients and local/cloud simulators |

## Durable model

PostgreSQL owns identities, business availability, money, lifecycle and commitments. Profile IDs are separate from user IDs. Each profile has a unique user reference. ADMIN has no profile. Application provisioning and login enforce role consistency. The diagram shows domain references. The dotted outbox association uses a generic aggregate UUID without an order foreign key.

```mermaid
erDiagram
  users ||--o| customers : has
  users ||--o| restaurants : has
  users ||--o| riders : has
  customers ||--o{ orders : places
  restaurants ||--o{ orders : prepares
  riders o|--o{ orders : assigned
  orders ||--o{ order_status_history : records
  users o|--o{ order_status_history : acts
  customers ||--o{ idempotency_keys : scopes
  orders ||--o{ idempotency_keys : identifies
  orders ||--o{ payments : receives
  orders o|--o{ webhook_events : references
  orders ||--o{ dispatch_offers : generates
  riders ||--o{ dispatch_offers : receives
  orders ||..o{ outbox_events : aggregate
```

`schema_migrations` records applied filenames and checksums separately. See [SQL migrations](src/db/migrations). Monetary amounts are integer minor units. Timestamps carry time zones. JSONB holds order items and outbox payloads. Status history records actual transitions, while accepted offers and assignment timestamps preserve assignment evidence.

### Order and payment boundaries

- The API verifies HS256 signature, issuer, audience, lifetime and identity claims against PostgreSQL. The authenticated profile determines ownership. A customer cannot choose another customer by sending a body field.
- A normalized order request is fingerprinted with SHA-256. An insert reserves a unique customer/key pair with a generated order ID. The deferred customer/order foreign key permits reservation before order creation. The order and initial history commit together. A competing insert waits for the winner and either replays the order or conflicts on fingerprint.
- The webhook authenticates the timestamp, literal period and unmodified body bytes with HMAC-SHA256 and constant-time digest comparison before JSON validation. A timestamp window bounds replay age. The event fingerprint hashes only body bytes, so reformatting an existing event conflicts even if JSON values match.
- A transaction locks the order, deduplicates provider events, matches the exact total and records SUCCESS. A partial unique index limits successful payments to one per order. Different valid events can acknowledge the same payment. Late success leaves cancellation intact. Refund processing is outside this service.

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant and successful payment
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED
  ACCEPTED --> CANCELLED
  READY --> CANCELLED
  CANCELLED --> [*]
  DELIVERED --> [*]
```

The customer can cancel only while PLACED. Restaurant and admin cancellation ends at pickup. Authorized same-state retries produce no new history. Assignment leaves the lifecycle READY. Both delivery and pre-pickup cancellation release an occupied slot once while retaining historical rider identity. Cancellation also invalidates pending offers.

## Dispatch and recovery

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant A as API
  participant P as PostgreSQL
  participant O as Publisher
  participant Q as BullMQ
  participant W as Worker
  R->>A: READY
  A->>P: Lock order, update status, history and ORDER_READY
  P-->>A: Commit
  A-->>R: 200 READY
  O->>P: Claim due batch with leases and SKIP LOCKED
  O->>Q: Enqueue order and generation outside transaction
  Q-->>O: Acknowledge
  O->>P: Conditional publication acknowledgement
  Q->>W: Dispatch
  W->>P: Read pickup and eligibility
  W->>W: Discover with GEO and rank candidates
  alt Candidate survives locked recheck
    W->>P: Reserve PENDING offer and disarm recovery
  else Temporary shortage
    W->>Q: Move current job to delayed
  end
```

The outbox payload contains `order_id` and `restaurant_id`. Publication is at least once. Expired leases allow another publisher to recover abandoned claims. The owner check fences late acknowledgements. Enqueue followed by a crash can repeat delivery. Deterministic IDs suppress duplicates while jobs exist. Completed and failed jobs are removed, so database checks remain essential. Infrastructure failures use bounded attempts and exponential backoff. A shortage delays the current job by five seconds without spending failure retries.

The expiry scheduler checks bounded pages of due offers every 500 ms by default. An offer loses validity exactly at its database deadline, even during scheduler lag. The scheduler locks order, rider and offer, rechecks PENDING and marks it EXPIRED. If still eligible, the transaction rearms durable dispatch with a new generation. Old jobs cannot indefinitely suppress that generation. Recovery checks revisit lost work and historical READY orders. Previously attempted riders rank behind alternatives and have a 60-second cooldown.

### Selection and reservations

The search origin is the restaurant. GEOSEARCH returns nearest results within 5 km by default. Search expands up to 500 GEO members and ranks up to 50 candidates after presence, history and batched PostgreSQL eligibility checks. Dense areas can hide candidates beyond this ceiling. A future retry can reconsider them.

For two orders, evaluate outstanding pickup permutations before both drop permutations using precomputed Haversine legs. Reject drop separation over 3 km, two outstanding pickups over 2 km apart, or extra travel over 3 km. Compatible pairs receive a pickup-distance credit. Surge compares nearby demand from a bounded sample of up to 500 paid, unassigned READY orders against candidate supply. Demand of at least three and a ratio of at least two increases batching preference. This sampled ranking never changes prices.

Advisory ranking happens before the transaction. Lock the order first, then at most two shortlisted riders sorted by UUID. Use a new statement snapshot after waiting for locks to count live reservations. Recheck availability, load, cooldown, route and fresh Redis coordinates. Release locks before expanding to the next subset. This limits contention while allowing advisory rank to age. Partial unique indexes protect against multiple PENDING or ACCEPTED offers per order.

```mermaid
sequenceDiagram
  participant R as Rider
  participant A as API
  participant P as PostgreSQL
  participant V as Redis
  R->>A: Accept own offer with JWT
  A->>P: Lock order, rider, then offer
  alt Already accepted with matching assignment
    A-->>R: 200 original acceptance
  else Pending
    A->>P: Verify order, payment, load and capacity
    A->>V: Bounded online check
    A->>A: Revalidate paired route
    A->>P: Guard expiry with clock_timestamp and accept
    A->>P: Assign, increment load, stop recovery and commit
    A-->>R: 200 ACCEPTED
  end
```

READ COMMITTED transactions follow order, sorted rider rows, then sorted offer rows when needed. Before creating an offer require `capacity - active_load - valid_pending_count > 0`. Acceptance converts a reservation to active load. Stored load must match actual nonterminal assignments. A mismatch fails safely. A rider CHECK constraint alone cannot enforce a cross-table count. The final database-clock check prevents acceptance after a long lock wait. Failures roll back. Replays after delivery or cancellation never restore released load.

## Presence, tracking and support

Redis serves fast-changing data. Keys below use the default namespace.

| Key or channel | Purpose |
|---|---|
| `tomato:riders:geo` | GEOADD longitude then latitude by profile UUID |
| `tomato:riders:last_seen` | Sorted set with server milliseconds for freshness and bounded cleanup |
| `tomato:rider:<uuid>:location` | Latest metadata, default TTL 120 seconds |
| `tomato:riders:location` | Ephemeral rider notifications |
| `tomato:limit:...` and `tomato-dispatch` | Actor counters and separate BullMQ key prefix |

A first valid ping can activate a rider in PostgreSQL. Redis Lua updates position, heartbeat and metadata together while rejecting older updates. The two stores do not share a transaction. A failed ping can be retried. Dispatch still requires fresh presence. At 60 seconds without a ping a rider is offline even before physical cleanup. Conditional cleanup rechecks age before removal. Offline detection alone never unassigns an order.

SSE fits one-way delivery updates over HTTP. A shared subscriber and order/rider registry fan out ephemeral changes. Order notifications follow commit. Reconciliation refreshes authoritative snapshots after missed events or reconnects. Heartbeat comments, JWT expiry, stream caps, backpressure handling and terminal closure bound resources. Clients reconnect with authentication for current state. There is no durable replay.

ETA uses approximate travel seconds of `distance_km * 1.3 * 3600 / 20` plus 120 seconds per outstanding pickup by default. Before pickup use rider to restaurant to customer. After pickup use rider to customer. Paired orders use the planned stop distances. Offline or missing positions yield no current prediction. Delivery uses zero remaining time and the actual timestamp. Cancellation has no ETA. Traffic, roads and actual rider stop choices can differ.

Support authorizes the customer and order before provider access. Gemini can request only `get_order_status`, `get_rider_location`, `get_order_eta` and `get_delay_reason`. These read-only functions share a request cache and receive server-bound identity. Raw coordinates stay on the backend. The model selects a validated focus and language. Server templates render trusted facts, even if the model skips a tool. Invalid calls, unavailable credentials, quota failures and timeouts use the fallback path. Terminal states take precedence. Waiting, preparation, offer history, presence and elapsed stage thresholds inform delay classification. A large dynamic ETA alone proves no delay cause.

## Operations and trade-offs

- Render runs the persistent Docker service with managed PostgreSQL and Valkey. The non-root container applies migrations under a transaction advisory lock, checks historical checksums and starts Node only on success. The server replaces the shell for signal handling. Use a database connection compatible with transactional DDL and advisory locking. Avoid a start-command override that bypasses the image command.
- Redis should support GEO, Lua, Pub/Sub, BullMQ blocking operations and noeviction. Keep command, blocking worker and subscriber connections separate. Rate limits on order creation, GPS and acceptance use authenticated user counters with a one-minute window. Counter failure permits requests to proceed. Required presence operations still fail closed. Login and support have separate limits.
- Readiness checks the database schema and Redis. It does not prove queue progress or Gemini availability. Watch queue counts, expiration lag, event-loop delay, lock waits and pool contention. Shutdown stops HTTP intake, streams, support, pollers and workers before closing shared connections. Leases and reconciliation cover interrupted work.
- The tested free deployment shares 0.1 CPU, 512 MB RAM and a five-connection database pool. Small lock sets and bulk inserts reduce contention. The single process also shares failure and CPU pressure across API and worker tasks.
- A target of 50,000 orders/day averages about 0.58 orders/second. Size for peaks, GPS traffic, queue delay and long-lived streams separately. Measure sustained mixed workloads, monitor database and Redis limits, then scale persistent instances or split worker processes if necessary. Budget total pool connections across replicas and account for per-instance stream and provider limits. The short contest run does not validate sustained daily capacity.
