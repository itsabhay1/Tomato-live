# Tomato Live

[Live API health](https://tomato-live-vyz9.onrender.com/health) | [Swagger UI](https://tomato-live-vyz9.onrender.com/docs/) | [OpenAPI JSON](https://tomato-live-vyz9.onrender.com/docs/openapi.json) | [GitHub](https://github.com/itsabhay1/Tomato-live) | [Architecture](ARCHITECTURE.md)

Tomato Live coordinates food delivery when orders, payments and rider availability change concurrently. A restaurant can mark a paid order ready and immediately return to work. A background worker finds a nearby rider, reserves an offer for 30 seconds and tries again if it expires. Customers can track the order or ask why it is waiting.

This is a backend submission. The live API base is https://tomato-live-vyz9.onrender.com. Open Swagger to interact with it.

**Stack** | Node.js 22, JavaScript ES modules, Express, Zod, JWT, bcryptjs, PostgreSQL 17 via pg, Redis 7 / Valkey via ioredis, BullMQ, SSE, Google Gen AI SDK, Pino, Vitest, Supertest and Docker.

## Run locally in Windows CMD

Install Git, Node.js 22 with npm and Docker Desktop with Compose. Use a fresh checkout. Preserve any existing local configuration.

```cmd
git clone https://github.com/itsabhay1/Tomato-live.git
cd Tomato-live
npm ci
if not exist .env copy .env.example .env
notepad .env
```

Use [the environment template](.env.example). Set a private `JWT_SECRET` with at least 32 bytes and 12 distinct characters. Generate independent random secrets for JWT and local payment testing. The following **optional** command fills only empty secret lines in a new local copy without printing values.

```cmd
node -e "const f=require('node:fs'),c=require('node:crypto'),p='.env';f.writeFileSync(p,f.readFileSync(p,'utf8').replace(/^(JWT_SECRET|PAYMENT_WEBHOOK_SECRET)=(?=\r?$)/gm,(_,k)=>k+'='+c.randomBytes(48).toString('hex')))"
docker compose up -d --wait
npm run migrate
npm start
```

Open http://localhost:3000/docs/ or use a second CMD window in the same directory.

```cmd
curl.exe -fsS http://localhost:3000/ready
npm test
```

Use local test services only. Integration tests create isolated schemas and Redis namespaces. The production Docker image runs migrations automatically before listening. Direct Node startup requires the migration command above.

### Configuration

| Variables | Purpose |
|---|---|
| `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` | Required. Compose exposes PostgreSQL on localhost:5433 and Redis on localhost:6380. Match `POSTGRES_PASSWORD` to the password in the local database URL. Replace sample credentials outside local development. |
| `PORT`, `LOG_LEVEL`, `JWT_EXPIRES_IN`, `JWT_ISSUER`, `JWT_AUDIENCE`, `BCRYPT_ROUNDS` | Defaults include port 3000, info logging, 24-hour tokens and bcrypt cost 12. |
| `ENABLE_EVAL_ENDPOINTS` | Default false. Set true and restart for public actor creation and authenticated offer listing. Disable outside evaluation. Offer acceptance remains authenticated independently. |
| `PAYMENT_WEBHOOK_SECRET`, `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | Payment verification requires the same secret on sender and server, 16-1024 characters. Missing configuration fails closed. Use the organizer-provided test value only in the competition environment. Default tolerance 300 seconds. |
| `GEMINI_API_KEY`, `GEMINI_MODEL`, `SUPPORT_AI_ENABLED` | Optional. Choose a function-calling model available to your account. Missing credentials, disabled AI or provider failures use a labeled fallback. Set `SUPPORT_AI_ENABLED=false` for offline verification. Keep `SUPPORT_LIVE_TEST=false` unless intentionally testing the provider. |
| Other settings | The template lists bounds and defaults for evaluation batches, rate limits, rider presence, queue and outbox work, tracking, ETA and support. See [validated settings](src/config/env.js) for accepted ranges. |

## Test logins and evaluator access

For a quick test use [Swagger](https://tomato-live-vyz9.onrender.com/docs/). Execute **POST /api/eval/actors** without authorization. This creates fresh records. Start small.

```json
{"riders":1,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.2090},"rider_capacity":2}
```

HTTP 200 example with illustrative profile UUIDs and redacted token placeholders.

```json
{
  "riders":[{"id":"b1045b25-8136-4483-af3b-201cbe920b0a","token":"<rider JWT>","capacity":2}],
  "restaurants":[{"id":"8d90a9a9-7fd6-4df5-8204-1f62fa83b129","token":"<restaurant JWT>"}],
  "customers":[{"id":"04857186-aa2d-40bc-9f14-929026c6d29e","token":"<customer JWT>"}]
}
```

1. Copy one returned token into Swagger **Authorize** without the Bearer prefix. Execute `GET /api/auth/me` to verify the role. Log out in Swagger and authorize again when switching roles.
2. Use customer credentials for orders and support, restaurant credentials for preparation, and rider credentials for location, offers and delivery. Use the returned profile IDs in paths and bodies. Use the restaurant's `profile.latitude` and `profile.longitude` from `/me` for nearby pings.
3. For direct calls send `Authorization: Bearer <token>`. Keep tokens out of URLs, screenshots and version control. Evaluation actors are token-only. There is no shared password or public admin account.

Local CMD equivalent with evaluation enabled. The command keeps the tokens in memory and prints only roles and profile IDs.

```cmd
node -e "const base='http://localhost:3000/api/';(async()=>{const r=await fetch(base+'eval/actors',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({riders:1,restaurants:1,customers:1,near:{lat:28.6139,lng:77.209},rider_capacity:2})});if(!r.ok)throw Error('Provisioning HTTP '+r.status);for(const [a] of Object.values(await r.json())){const m=await fetch(base+'auth/me',{headers:{Authorization:'Bearer '+a.token}});if(!m.ok)throw Error('Identity HTTP '+m.status);const {user}=await m.json();console.log(user.role,user.profile_id)}})()"
```

For **email/password login**, register a new CUSTOMER with a unique address and your own private password of at least 12 characters and at most 72 UTF-8 bytes. Login uses the same email and password. There is no public privileged registration.

## API guide

Use JSON bodies. The [live OpenAPI schemas](https://tomato-live-vyz9.onrender.com/docs/openapi.json) give full field types and examples. Replace placeholders and illustrative IDs with values from the current run. Success is HTTP 200 unless specified.

| Method and path | Input and access | Successful response |
|---|---|---|
| GET /health, GET /ready | Public | `{"status":"ok"}` or `{"status":"ready"}`. Readiness failure returns 503 with `{"status":"unavailable"}`. |
| GET /docs/, GET /docs/openapi.json | Public | Swagger UI or OpenAPI document |
| POST /api/auth/register | `{"name":"Tester","email":"tester@example.org","password":"<choose privately>"}` | 201 `{user,token}` |
| POST /api/auth/login | `{"email":"tester@example.org","password":"<same private password>"}` | `{user,token}` |
| GET /api/auth/me | Any valid JWT | `{user,profile}`. User fields are id, name, email, role and profile_id. Profile depends on role. |
| POST /api/eval/actors | Public when enabled, example above | Three arrays of actors |
| POST /api/orders | CUSTOMER, `Idempotency-Key`, body below | 201 order. Same customer, key and normalized input returns 200 and the current order. Changed input returns 409. |
| GET /api/orders/:id | Owning customer, restaurant, assigned rider or ADMIN | Order |
| POST /api/orders/:id/status | Authorized role, `{"status":"READY"}` or `{"status":"CANCELLED","reason":"Requested by customer"}` | Updated order. Authorized repeat is a no-op. |
| POST /api/payments/webhook | Signed raw JSON, no JWT | `{"received":true}` including identical retries |
| POST /api/riders/:id/location | Own RIDER profile, `{"lat":28.6139,"lng":77.209}` | `{rider_id,lat,lng,online,updated_at}`. Ping every five seconds. Latitude within +/-85.05112878, longitude within +/-180. |
| GET /api/riders/:id/offers | Own RIDER, evaluation enabled | `{"offers":[{"offer_id":"<uuid>","order_id":"<uuid>"}]}` or an empty array |
| POST /api/riders/:id/offers/:offerId/accept | Own RIDER, no body required | `{"offer_id":"<uuid>","order_id":"<uuid>","rider_id":"<uuid>","status":"ACCEPTED"}`. Replays preserve assignment time and load. |
| GET /api/orders/:id/track | Order readers, authenticated streaming fetch | `text/event-stream` snapshots and updates |
| POST /api/support/ask | Owning CUSTOMER, `{"order_id":"<uuid>","question":"Why is my food delayed?"}`, 1-1000 trimmed characters | `{order_id,answer,source,facts,tools_used}`. Source is `gemini` or `fallback`. Facts include status, payment_status, rider_assigned, rider_online, eta_seconds, estimated_delivery_at and delay_reason. |

### From order to delivery

Use a unique printable ASCII key of 1-128 characters without spaces or commas. Keep it for retries. The server calculates totals in integer minor units. This example totals 50000.

```json
{"restaurant_id":"8d90a9a9-7fd6-4df5-8204-1f62fa83b129","items":[{"name":"Pizza","quantity":2,"unit_price":25000}],"delivery_lat":28.615,"delivery_lng":77.21}
```

An order contains `id, customer_id, restaurant_id, assigned_rider_id, status, payment_status, total, items, delivery_lat, delivery_lng, created_at, updated_at, accepted_at, ready_at, assigned_at, picked_up_at, delivered_at, cancelled_at, cancellation_reason`. New orders are PLACED with PENDING payment. Assignment and subsequent lifecycle timestamps start null.

Send the following exact JSON shape with a unique event ID and actual order ID.

```json
{"id":"evt_example_001","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":50000}}
```

Set `X-Signature: t=<unix seconds>,v1=<hex digest>`. Compute HMAC-SHA256 using the configured webhook secret over the timestamp text, a period and the exact UTF-8 body bytes. Send those same bytes. A retry may use a fresh timestamp. Changed bytes for an existing event ID or a mismatched amount return 409. Payment changes only payment state. See [working client](scripts/simulate-cloud.js) for signing and request sequencing.

The restaurant sends ACCEPTED after payment SUCCESS, then READY. Dispatch runs asynchronously. Accepting an offer leaves the order READY. The assigned rider sends PICKED_UP then DELIVERED. A customer can cancel while PLACED. The owning restaurant or an admin can cancel before pickup with a reason. Cancellation does not issue a refund.

**Tracking** uses Bearer-authenticated fetch because browser EventSource cannot set the authorization header. Expect `tracking_snapshot` followed by `order_status`, `rider_assigned`, `rider_location`, `rider_online`, `rider_offline` or `tracking_complete`. Each payload includes version, order_id, status, payment_status, assigned_rider_id, rider_online, rider_location, eta_seconds, estimated_delivery_at, eta_method and updated_at. Missing live data can be null. Terminal state closes the stream. Reconnect for a fresh snapshot without historical replay.

**Errors** use `{"error":{"code":"PAYMENT_REQUIRED"}}` for unpaid acceptance, for example. Expect 400 invalid input, 401 invalid authentication or signature, 403 forbidden role, 404 missing or private resource, 409 conflicting state or expired offer, 429 rate limit and 503 unavailable dependency. Check Retry-After on throttling.

## Feature status

| Capability | Status | Evidence or limit |
|---|---|---|
| JWT roles, ownership, order idempotency and lifecycle | Implemented | PostgreSQL constraints and transactional checks |
| Signed payments and payment gate | Implemented | Raw-body HMAC and persistent event deduplication |
| Redis GEO, heartbeats and offline detection | Implemented | Five-second client target, 60-second freshness |
| Asynchronous dispatch, 30-second expiry and redispatch | Implemented | Transactional outbox, BullMQ and expiry recovery |
| Atomic acceptance, capacity and release | Implemented | Row locks and replay-safe mutations |
| SSE and dynamic ETA | Implemented | Authenticated streams, approximate distance-based prediction |
| Gemini support and delay classification | Implemented | Four read-only tools and explicit fallback |
| Evaluation hooks and Swagger | Implemented | Actor creation and offer listing gated by evaluation mode |
| Route-aware batching, surge-aware ranking and actor rate limits | Implemented | Two-order distance model, bounded demand sample and Redis counters |

## Project verification

These are project-run observations, not official evaluator scores or production capacity guarantees. Both optimized runs used 300 orders, 100 riders and capacity two.

| Measurement | Local | Cloud |
|---|---:|---:|
| Delivered | 300/300 | 300/300 |
| Last delivery | 47.872 s | 108.821 s |
| Total runtime including checks | 60.766 s | 110.281 s |
| Assignment p95 | 14.738 s | 17.204 s |
| Assignment p99 | 14.953 s | 19.717 s |

Local checks observed zero duplicate assignments, capacity violations or unexpected errors. The cloud run used concurrency 15, seed 42 and a 120-second deadline. Before optimization, 113/300 finished within the deadline with assignment p95 of 50.31 s. After optimization, 300/300 finished with p95 of 17.20 s.

Cloud verification read back 300 persisted orders and confirmed all 100 riders returned to zero load. It included 30 order replays, 30 acceptance replays, 1,440 successful GPS requests and five completed SSE streams. No duplicate orders or assignments, capacity violations, load mismatches, illegal transitions, unexpected errors or network timeouts were observed. GPS counts alone do not establish an exact five-second cadence under load.

Before submission preparation, 481/481 regression tests passed across 16 files. The production Docker build passed. Live Gemini function calling and SSE tracking were also verified separately.

## AI usage log

This summary follows the project conversation and verification reports. It is a task-level disclosure. Exact session dates, model versions and any work outside that record require author confirmation.

| Work | AI assistance | Human direction and evidence |
|---|---|---|
| Design | OpenAI Codex discussed service boundaries, lock ordering, retry policies and security trade-offs. | The author chose a backend-only submission, specified the stack and set competition constraints. |
| Implementation | Codex helped write the JavaScript modules, SQL, API schemas, client scripts and tests. | The author supplied API requirements and reported manual verification of the lifecycle, tracking and Gemini calls. |
| Debugging and testing | Codex reviewed failure paths, built isolated integration and race tests and ran local verification. | The author supplied deployment observations and cloud results. Automated test counts are reported above. |
| Performance | Codex helped diagnose simulator barriers, narrow database locks, batch inserts and pipeline verification. | The author ran the optimized cloud workload and supplied the before/after measurements. |
| Submission | Codex drafted these documents, reviewed public contracts and checked migration startup. | The author retains responsibility for final review and submission. |

**Runtime AI** is separate from development assistance. Gemini requests `get_order_status`, `get_rider_location`, `get_order_eta` and `get_delay_reason` through restricted function calling. The backend binds the authorized order, computes facts and renders the response. Gemini cannot mutate an order. See [architecture and limitations](ARCHITECTURE.md).
