import assert from 'node:assert/strict';
import { dispatchFixture, until } from '../tests/support/dispatch-fixture.js';
import { launch } from '../tests/support/container.js';
import { createExpiryScheduler } from '../src/modules/dispatch/expiration.js';
import { verifyAcceptance } from './verify-acceptance.js';

for(const expire of [false,true]){
  const f=await dispatchFixture({production:true});
  const scheduler=createExpiryScheduler(f);
  let container;
  try {
    if(process.argv.includes('--docker')) container=await launch(f,'tomato-live:phase9-check');
    else {
      f.worker();
      f.publisher(f.newQueue()).start();
      scheduler.start();
    }
    const base=container?.base ?? f.base;
    await until(async()=>fetch(base+'/ready').then(r=>r.ok).catch(()=>false));
    await verifyAcceptance(base,f.pool,f.env.PAYMENT_WEBHOOK_SECRET,expire);
  } finally {
    try {
      await scheduler.stop();
      if(container){
        const logs=container.stop();
        for(const msg of ['Dispatch enqueued','Offer created','Offer accepted','Expiry scheduler stopped',
          'Dispatch stopped','Shutdown complete',...(expire?['Offer expired','Redispatch scheduled']:[])]) {
          assert(logs.includes(msg),msg);
        }
        console.log('Container runtime and shutdown verified');
      }
    } finally { await f.close(); }
  }
}
