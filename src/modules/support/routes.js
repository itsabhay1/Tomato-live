import { json } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { HttpError } from '../../errors.js';
import { authenticate,assertOrderAccess,requireRole } from '../auth/access.js';
import { validate } from '../auth/credentials.js';
import { createAgent } from './gemini.js';
import { render } from './grounding.js';
import { supportTools } from './tools.js';

const schema=z.strictObject({
  order_id:z.uuid().toLowerCase(),
  question:z.string().trim().min(1).max(1000).refine(s=>s.isWellFormed() && !s.includes('\0')),
});

export function createSupport(deps) {
  const {pool,env,logger,supportProvider}=deps;
  const agent=createAgent(env,supportProvider);
  const limit=rateLimit({
    keyGenerator:req=>req.auth.userId,limit:env.SUPPORT_RATE_LIMIT,windowMs:env.SUPPORT_RATE_WINDOW_MS,
    standardHeaders:'draft-8',legacyHeaders:false,
    handler:(req,res,next)=>next(new HttpError(429,'RATE_LIMITED')),
  });
  async function ask(req,res) {
    const {order_id,question}=validate(schema,req.body);
    const start=performance.now();
    const log=(fields,msg)=>logger.info({requestId:res.get('X-Request-Id'),...fields},msg);
    const controller=new AbortController();
    const cancel=()=>controller.abort();
    res.once('close',cancel);
    try {
      log({},'Support request received');
      await assertOrderAccess(pool,req.auth,order_id);
      if(res.destroyed) return;
      log({orderId:order_id},'Support authorized');
      const tools=supportTools(deps,order_id,req.auth.profileId,log);
      const {plan,reason}=await agent.ask(question,tools,controller.signal,log);
      if(res.destroyed) return;
      if(reason) log({reason},'Support fallback');
      // Every response includes all four evidence groups, regardless of model selections.
      const {facts,tools_used}=await tools.snapshot();
      const answer=render(facts,question,plan);
      const source=plan?'gemini':'fallback';
      log({source,durationMs:performance.now()-start},'Support request completed');
      res.json({order_id,answer,source,facts,tools_used});
    } catch(error) {
      if(error instanceof HttpError && error.status===404) log({},'Support access denied');
      throw error;
    } finally { res.off('close',cancel); }
  }
  function failure(error,req,res,next) {
    if(error instanceof HttpError || (error.status>=400 && error.status<500)) return next(error);
    logger.error({requestId:res.get('X-Request-Id')},'Support unavailable');
    next(new HttpError(503,'SUPPORT_UNAVAILABLE'));
  }
  const route=[(req,res,next)=>{res.set('Cache-Control','no-store');next();},
    authenticate(pool,env),requireRole('CUSTOMER'),limit,json({limit:'8kb'}),ask,failure];
  return {route,close:agent.close,get active(){return agent.active;}};
}
