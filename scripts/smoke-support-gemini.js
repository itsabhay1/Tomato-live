import pino from 'pino';
import { parseEnv } from '../src/config/env.js';
import { dispatchFixture } from '../tests/support/dispatch-fixture.js';

if(process.env.SUPPORT_LIVE_TEST!=='true' || !process.env.GEMINI_API_KEY?.trim() ||
   process.env.SUPPORT_AI_ENABLED==='false'){
  console.log('NOT RUN: enable SUPPORT_LIVE_TEST=true, enable AI and supply GEMINI_API_KEY');
} else {
  const env=parseEnv(process.env);
  const logger=pino({level:'silent'});
  const calls=[],requested=[],executed=[];
  logger.info=(data,msg)=>{
    if(msg==='Gemini response received') calls.push({ms:Math.round(data.providerMs),tokens:data.tokens});
    if(msg==='Gemini tool requested') requested.push(data.tool);
    if(msg==='Support tool executed') executed.push(data.tool);
    if(msg==='Support fallback') console.log('Fallback reason',data.reason);
  };
  const f=await dispatchFixture({production:true,logger,config:{GEMINI_API_KEY:env.GEMINI_API_KEY,
    GEMINI_MODEL:env.GEMINI_MODEL,SUPPORT_AI_TIMEOUT_MS:env.SUPPORT_AI_TIMEOUT_MS,SUPPORT_AI_MAX_TOOL_ROUNDS:2}});
  try{
    const actors=await f.actors(0);
    const [{id}]=await f.seed(actors,1,'ACCEPTED');
    const res=await fetch(f.base+'/api/support/ask',{method:'POST',redirect:'error',signal:AbortSignal.timeout(35000),
      headers:{Authorization:'Bearer '+actors.customer.token,'Content-Type':'application/json'},
      body:JSON.stringify({order_id:id,question:'Is the restaurant preparing my food? Why is it delayed?'})});
    const body=await res.json();
    console.log({model:env.GEMINI_MODEL,status:res.status,calls,requested,executed});
    if(!res.ok || body.source!=='gemini' || calls.length<2 || !requested.length ||
        !requested.every(n=>executed.includes(n)) || body.tools_used.length!==executed.length ||
        !executed.every(n=>body.tools_used.includes(n)) ||
        body.facts.status!=='ACCEPTED'||body.facts.delay_reason!=='PREPARING_FOOD'||body.facts.eta_seconds!==null){
      throw Error('Live support verification did not complete');
    }
    console.log('Verified real Gemini tool round trip',body.answer);
  }finally{await f.close();}
}
