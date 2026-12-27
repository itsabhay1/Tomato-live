import assert from 'node:assert/strict';
import { dispatchFixture, until } from '../tests/support/dispatch-fixture.js';
import { launch } from '../tests/support/container.js';
import { verifySupport } from './verify-support.js';

const f=await dispatchFixture({production:true});
let container;
try {
  container=await launch(f,'tomato-live:phase11-check');
  for(const name of ['health','ready']){
    await until(async()=>fetch(container.base+'/'+name,{signal:AbortSignal.timeout(2000)}).then(r=>r.ok).catch(()=>false));
  }
  console.log('Health and readiness OK');
  await verifySupport(container.base,f.env.PAYMENT_WEBHOOK_SECRET);
} finally {
  try {
    if(container){
      const logs=container.stop();
      assert(logs.includes('MISSING_KEY') && logs.includes('Support tool executed') && logs.includes('Shutdown complete'));
      console.log('Credential-free container, support tools and graceful shutdown verified');
    }
  }finally{await f.close();}
}
