import { expect,it } from 'vitest';
import { classify } from '../src/modules/support/delay-classifier.js';
import { parseEnv } from '../src/config/env.js';
import { randomBytes } from 'node:crypto';
const base={DATABASE_URL:'postgres://localhost/db',REDIS_URL:'redis://localhost',JWT_SECRET:randomBytes(32).toString('hex')};
const env=parseEnv(base);
const now=Date.now(),age=s=>new Date(now-s*1000);
const check=(row,online=true)=>classify({payment_status:'SUCCESS',...row},{rider_online:online},env,now);
const ready={status:'READY',ready_at:age(15)};
const assigned={...ready,assigned_rider_id:'r',assigned_at:age(100)};
const picked={...assigned,status:'PICKED_UP',picked_up_at:age(60)};
it.each([
  [{status:'PLACED',payment_status:'PENDING'},'PAYMENT_PENDING',false],
  [{status:'PLACED',paid_at:age(299),created_at:age(700)},'AWAITING_RESTAURANT',false],
  [{status:'PLACED',paid_at:age(300)},'RESTAURANT_ACCEPTANCE_DELAY',true],
  [{status:'PLACED',paid_at:null},'UNKNOWN',null],
  [{status:'ACCEPTED',accepted_at:age(1199)},'PREPARING_FOOD',false],
  [{status:'ACCEPTED',accepted_at:age(1200)},'PREPARATION_DELAY',true],
  [{status:'ACCEPTED',accepted_at:'bad'},'UNKNOWN',null],
  [{status:'ACCEPTED',accepted_at:age(-30)},'UNKNOWN',null],
  [ready,'AWAITING_DISPATCH',false],
  [{...ready,ready_at:age(60)},'AWAITING_DISPATCH',true],
  [{...ready,empty_search:true,ready_at:age(61)},'NO_RIDER_AVAILABLE',true],
  [{...ready,pending:true,expired:true},'AWAITING_RIDER_ACCEPTANCE',false],
  [{...ready,expired:true},'RIDER_OFFER_EXPIRED',false],
  [assigned,'RIDER_EN_ROUTE_TO_PICKUP',false],
  [{...assigned,assigned_at:age(900)},'PICKUP_DELAY',true],
  [assigned,'RIDER_OFFLINE',false,false],
  [assigned,'UNKNOWN',false,null],
  [{...picked,eta_seconds:12000},'OUT_FOR_DELIVERY',false],
  [{...picked,picked_up_at:age(1800)},'DELIVERY_DELAY',true],
  [{...picked,status:'DELIVERED'},'ORDER_DELIVERED',false,false],
  [{...picked,status:'CANCELLED'},'ORDER_CANCELLED',false,false],
  [{status:'PICKED_UP'},'UNKNOWN',null],
])('classifies %j as %s',(row,delay_reason,delayed,online)=>{
  expect(check(row,online)).toMatchObject({delay_reason,delayed});
});
it('supports blank credentials, explicit disable and bounded configuration',()=>{
  expect(parseEnv({...base,GEMINI_API_KEY:'',GEMINI_MODEL:'',SUPPORT_AI_ENABLED:'false'}))
    .toMatchObject({GEMINI_MODEL:'gemini-3.1-flash-lite',SUPPORT_AI_ENABLED:false});
  for(const bad of [{SUPPORT_AI_TIMEOUT_MS:0},{SUPPORT_AI_ENABLED:'yes'},{SUPPORT_AI_MAX_TOOL_CALLS:1.5},
    {SUPPORT_AI_MAX_TOOL_ROUNDS:15},{GEMINI_MODEL:'https://invalid'},{SUPPORT_AI_MAX_CONCURRENT_REQUESTS:0},
    {SUPPORT_RATE_LIMIT:-1},{SUPPORT_DELIVERY_THRESHOLD_SECONDS:0}])expect(()=>parseEnv({...base,...bad})).toThrow();
});
