import assert from 'node:assert/strict';
import { launch } from '../tests/support/container.js';
import { dispatchFixture, until } from '../tests/support/dispatch-fixture.js';
import { stream } from '../tests/support/stream.js';
import { verifyTracking } from './verify-tracking.js';

const f=await dispatchFixture({production:true});
let container,feed;
try {
  container=await launch(f,'tomato-live:phase10-check');
  await until(async()=>fetch(container.base+'/ready').then(r=>r.ok).catch(()=>false));
  await verifyTracking(container.base,f.env.PAYMENT_WEBHOOK_SECRET);
  const a=await f.actors(1);
  const [o]=await f.seed(a,1,'ACCEPTED');
  feed=await stream(container.base,o.id,a.customer);
  await feed.next('tracking_snapshot');
  const logs=container.stop();
  container=null;
  await feed.eof();
  assert(logs.includes('Shutdown complete'));
  console.log('Production SSE verified including shutdown with an active stream');
} finally {
  feed?.close();
  try { container?.stop(); } finally { await f.close(); }
}
