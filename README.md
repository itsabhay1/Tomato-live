# Tomato Live

Phase 2 provides the Express infrastructure and PostgreSQL schema. Business APIs and workers are future work.

## Local setup

Use Node.js 22.16 or later, npm and Docker Desktop with Linux containers.
Keep an existing .env. For a fresh installation only, copy .env.example to .env and set a random PostgreSQL password in both POSTGRES_PASSWORD and DATABASE_URL. Never commit credentials.

| Service | Windows host | Compose network |
| --- | --- | --- |
| PostgreSQL 17 | localhost:5433 | postgres:5432 |
| Redis 7 | localhost:6380 | redis:6379 |
| Express | localhost:3000 | API listens on 3000 |

Run these PowerShell commands from the project root. The migration command explicitly updates the database selected by DATABASE_URL. Skip it for isolated testing.

```powershell
npm ci
docker compose up -d --wait
npm test
npm run migrate
npm start
```

Visit [/docs](http://localhost:3000/docs) for OpenAPI, /health for liveness and /ready for PostgreSQL and Redis connectivity. Readiness does not check schema version.

## Migrations and tests

The runner applies sorted SQL files from src/db/migrations in one transaction under a PostgreSQL advisory lock. It records checksums in schema_migrations and refuses changed history. Append numbered files and keep applied files immutable. Run `npm run migrate` again to verify zero pending changes. The production image includes the runner and SQL files. Run the same command as a release step with the target DATABASE_URL injected at runtime.

Run `npm test` with live local PostgreSQL available. TEST_DATABASE_URL overrides DATABASE_URL for database tests. Both suites require localhost or 127.0.0.1 on port 5433 and permission to create schemas. Each suite sets its search path to a unique test schema and drops only that schema afterward. To run individual suites use `npm test -- tests/business.test.js`, `npm test -- tests/migrations.test.js` or `npm test -- tests/app.test.js`.

## Data model

Entity IDs use PostgreSQL-generated UUIDs by default. All timestamps use TIMESTAMPTZ. Future writers must set updated_at on changes. No automatic update triggers are installed.

| Table | Relationships and guarantees |
| --- | --- |
| users | Unique lowercase email without whitespace, nonempty password_hash and one of CUSTOMER, RESTAURANT, RIDER or ADMIN. Future authentication code must normalize emails, hash passwords before insertion and match each profile to its user role. |
| customers | One customer profile per user at most. |
| restaurants | Unique user reference, name and pickup coordinates. |
| riders | Unique user reference, initially unavailable, positive capacity (default 2) and active_load between zero and capacity (default 0). Redis will hold live positions and heartbeats. |
| orders | Required customer and restaurant, optional assigned rider, items JSONB, destination, lifecycle timestamps, ETA and cancellation reason. Assignment is independent of status. A READY order can have a rider. |
| order_status_history | Order, optional previous status, new status, optional user actor and reason. Null previous status represents creation. |
| dispatch_offers | Order and rider, positive lifetime (default 30 seconds), optional response time. PENDING, ACCEPTED, EXPIRED, REJECTED or CANCELLED. Partial unique indexes allow at most one pending and one accepted row per order, separately. |
| payments | Attempts per order with unique non-null provider payment IDs. A partial unique index permits one current SUCCESS per order. |
| webhook_events | Provider event ID is the primary key. Event type, payload hash, processing time and optional order link support replay detection. Record the event and its effects atomically. Namespace provider IDs if multiple providers are added. |
| idempotency_keys | Primary key on customer and key. A deferred composite foreign key requires an order belonging to that customer at commit. The extra unique pair on orders supports this foreign key. Stores a request fingerprint and optional response metadata. |
| outbox_events | Generic aggregate UUID without a table-specific foreign key, event type, JSONB payload, nonnegative attempt count and retry time. PROCESSING requires a lease owner and expiry. Other states prohibit leases. |

Latitude ranges from -90 to 90 and longitude from -180 to 180 inclusive for both pickup and delivery. Orders use PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED or CANCELLED. Orders and payments use separate payment state fields with PENDING, SUCCESS, FAILED or REFUNDED.

Use nonnegative integer minor units for orders.total_minor and payments.amount_minor. For INR, 12550 represents ₹125.50. The schema assumes one currency per deployment. Future payment logic must verify provider authenticity, amount and order, reconcile payment states and prevent repeat capture after refunds.

## Query paths

- Customer history uses customer, descending creation time and descending order ID. Restaurant queues use restaurant, status and descending creation time.
- Active assignments use rider and assignment time for assigned, nonterminal orders. History uses order and creation time.
- Pending offer indexes support lookup by rider and expiry, and a global expiry scan by deadline and order.
- Pending outbox rows are indexed by retry time and ID. Processing rows are indexed by lease expiry. Retryable failures return to PENDING with a future retry time. FAILED is terminal.

## Future transactional contract

Use one checked-out pg client per transaction with parameterized values. PostgreSQL owns assignment decisions. Redis GEO provides candidates and BullMQ delivers work. Recheck state under locks even if another system has already filtered candidates.

### Idempotent creation

At READ COMMITTED, generate an order UUID and insert the customer/key reservation with that UUID and a canonical request fingerprint using `ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING order_id`. The winner inserts the order, history and response metadata before commit. The deferred foreign key prevents orphan reservations. A competing insert waits for the winner. If it returns no row, read the committed reservation in a new statement, compare fingerprints and replay the result or reject a mismatched request. Rollback releases the claim.

### Dispatch and lifecycle

Acquire row locks with FOR UPDATE in a consistent sequence of **order → rider → offers**. Sort IDs within each group if multiple rows are needed. Candidate scans may read IDs without locks. After locking the order, identify all affected riders, lock them, then lock and recheck offers. Never hold an offer lock while waiting for its order. Keep network calls outside transactions.

1. **Ready and offer creation.** Validate the transition and write READY, history and the outbox event atomically. For an offer, lock the order and candidate rider, then relevant offers. Require READY, no assignment, availability, spare capacity and no conflicting offer. Use a fresh database clock after waiting for locks and set expiry 30 seconds after creation. Pending offers consume no load.
2. **Acceptance.** Lock the order, offered rider and offer. Verify the recipient, PENDING state, unexpired deadline using clock_timestamp(), availability, READY state and empty assignment. Increment load conditionally where active_load is below capacity. Require one affected row. Mark the offer accepted and set assigned_rider_id and assigned_at in the same transaction. Keep READY until pickup. Roll back on any failed condition.
3. **Expiry or rejection.** Scan due IDs without holding offer locks. Follow the same lock sequence and update only a still-pending offer after checking the deadline or recipient. Schedule any retry atomically. A stale job must have no effect.
4. **Cancellation.** Lock the order, assigned and affected offered riders in ID order, then offers. Validate cancellation, close outstanding offers and release a live assignment once. Record reason, timestamp and history atomically.
5. **Delivery.** Follow the same sequence, validate pickup and rider ownership, then mark delivered and release load once. Terminal retries must never decrement twice. Retain the rider reference for history.

Count an assignment as active when assigned_rider_id is present and status is neither DELIVERED nor CANCELLED. Every writer must maintain active_load equal to that count. Guard decrements against zero, roll back inconsistencies and reconcile counts under rider locks. The load check bounds one row only. It cannot enforce the cross-table count, prevent assignment overwrites, or exclude a pending and accepted offer coexisting. Future services must enforce these rules, legal transitions, payment verification before restaurant acceptance, and history consistency.

Outbox consumers should claim due rows in short transactions, recover expired leases and verify lease ownership before completion. Release outbox locks before acquiring order locks. Delivery can repeat after crashes, so consumers must be idempotent.
