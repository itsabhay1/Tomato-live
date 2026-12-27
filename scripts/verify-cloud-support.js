import { createHmac, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

// Only locally constructed diagnostics are safe to print.
class VerificationError extends Error {}
function check(condition, message) {
  if (!condition) throw new VerificationError(message);
}
function report(error) {
  return error instanceof VerificationError ? error.message : 'Unexpected verification error';
}

async function verify() {
  const { CLOUD_BASE_URL, PAYMENT_WEBHOOK_SECRET } = process.env;
  check(CLOUD_BASE_URL && URL.canParse(CLOUD_BASE_URL), 'Set CLOUD_BASE_URL to the deployed server URL');
  const base = new URL(CLOUD_BASE_URL);
  check(base.protocol === 'https:' && !base.username && !base.password && !base.search && !base.hash,
    'Use an HTTPS base URL without credentials, query or fragment');
  check(PAYMENT_WEBHOOK_SECRET?.trim(), 'Set PAYMENT_WEBHOOK_SECRET');
  const api = base.href.replace(/\/+$/, '') + '/api/';

  async function call(label, path, { actor, data, headers, expected = 200, timeout = 15000 } = {}) {
    const start = performance.now();
    const signal = AbortSignal.timeout(timeout);
    let status;
    try {
      const response = await fetch(api + path, {
        method: data === undefined ? 'GET' : 'POST', redirect: 'error', signal,
        headers: {
          ...(actor && { Authorization: 'Bearer ' + actor.token }),
          ...(data !== undefined && { 'Content-Type': 'application/json' }),
          ...headers,
        },
        body: Buffer.isBuffer(data) ? data : JSON.stringify(data),
      });
      status = response.status;
      if (status !== expected) {
        await response.body?.cancel();
        throw new VerificationError(label + ' expected HTTP ' + expected + ', received ' + status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof VerificationError) throw error;
      throw new VerificationError(label + (signal.aborted ? ' timed out' : ' failed or returned invalid JSON'));
    } finally {
      console.log(label, status ? 'HTTP ' + status : 'No response', Math.round(performance.now() - start) + ' ms');
    }
  }

  const actors = await call('Provision actors', 'eval/actors', { data: {
    riders: 0, restaurants: 1, customers: 2, rider_capacity: 2, near: { lat: 28.61, lng: 77.21 },
  } });
  const [customer, other] = actors.customers;
  const [restaurant] = actors.restaurants;
  check([restaurant, customer, other].every(a => a?.id && a.token) && customer.id !== other.id,
    'Missing or invalid evaluation actors');
  const create = {
    actor: customer, headers: { 'Idempotency-Key': randomUUID() },
    data: { restaurant_id: restaurant.id, delivery_lat: 28.62, delivery_lng: 77.22,
      items: [{ name: 'Pizza', quantity: 2, unit_price: 25000 }] },
  };
  let orderPath;
  try {
    const order = await call('Create order', 'orders', { ...create, expected: 201 });
    const id = order.id;
    check(typeof id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id), 'Missing valid order UUID');
    orderPath = 'orders/' + id;
    check(order.total === 50000, 'Incorrect order total');
    const replay = await call('Replay order', 'orders', create);
    check(replay.id === id, 'Replay returned a different order');

    const data = Buffer.from(JSON.stringify({ id: 'evt_' + randomUUID(), type: 'payment.succeeded',
      data: { order_id: id, amount: order.total } }));
    const timestamp = Math.floor(Date.now() / 1000);
    const digest = createHmac('sha256', PAYMENT_WEBHOOK_SECRET).update(timestamp + '.').update(data).digest('hex');
    const headers = { 'X-Signature': 't=' + timestamp + ',v1=' + digest };
    for (const label of ['Payment', 'Duplicate payment']) {
      const ack = await call(label, 'payments/webhook', { data, headers });
      check(ack.received === true, label + ' was not acknowledged');
    }
    const accepted = await call('Restaurant acceptance', orderPath + '/status', {
      actor: restaurant, data: { status: 'ACCEPTED' },
    });
    check(accepted.status === 'ACCEPTED', 'Restaurant acceptance failed');
    const before = await call('Read before support', orderPath, { actor: customer });
    check(before.id === id && before.status === 'ACCEPTED' && before.payment_status === 'SUCCESS',
      'Unexpected persisted order state');
    const question = { order_id: id, question: 'Is my food being prepared, and is there any delay?' };
    const result = await call('Customer support', 'support/ask', { actor: customer, data: question, timeout: 35000 });
    const denied = await call('Other customer', 'support/ask', { actor: other, data: question, expected: 404 });
    check(denied.error?.code === 'NOT_FOUND', 'Unexpected ownership error');
    const after = await call('Read after support', orderPath, { actor: customer });
    check(isDeepStrictEqual(before, after), 'Order changed during support requests');
    check(result.source === 'gemini', 'Expected Gemini support, fallback is not a pass');
    check(result.order_id === id, 'Support returned a different order');
    const facts = result.facts;
    check(facts?.status === 'ACCEPTED' && facts.payment_status === 'SUCCESS', 'Incorrect support status or payment');
    check(facts.delay_reason === 'PREPARING_FOOD', 'Expected PREPARING_FOOD');
    check(facts.eta_seconds === null && facts.estimated_delivery_at === null, 'Expected unavailable ETA');
    const tools = ['get_order_status', 'get_rider_location', 'get_order_eta', 'get_delay_reason'];
    check(Array.isArray(result.tools_used) && tools.every(name => result.tools_used.includes(name)),
      'Missing required support tools');
    console.log('Verified Gemini, four tools, ACCEPTED, SUCCESS, PREPARING_FOOD, null ETA, ownership and unchanged order.');
  } finally {
    if (orderPath) {
      try {
        const cancelled = await call('Cleanup', orderPath + '/status', {
          actor: restaurant, data: { status: 'CANCELLED', reason: 'Cloud support verification cleanup' },
        });
        check(cancelled.status === 'CANCELLED', 'Cancellation not confirmed');
        console.log('Cleanup confirmed CANCELLED');
      } catch (error) {
        console.error('Cleanup failed:', report(error), 'Manual cancellation may be required for', orderPath);
        process.exitCode = 1;
      }
    }
  }
}

try {
  await verify();
  if (!process.exitCode) console.log('Cloud support verification passed');
} catch (error) {
  console.error('Verification failed:', report(error));
  process.exitCode = 1;
}
