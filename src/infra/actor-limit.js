import { rateLimit } from 'express-rate-limit';
import { HttpError } from '../errors.js';

const increment = `
local n=redis.call('INCR',KEYS[1])
if n==1 then redis.call('PEXPIRE',KEYS[1],60000) end
return {n,redis.call('PTTL',KEYS[1])}`;

export function actorLimit(redis,env,name) {
  const prefix=env.RIDER_REDIS_NAMESPACE+':limit:'+name+':';
  return rateLimit({
    windowMs:60000,limit:env[name],keyGenerator:req=>req.auth.userId,
    legacyHeaders:false,standardHeaders:'draft-7',
    handler:(req,res,next)=>next(new HttpError(429,'RATE_LIMITED')),
    store:{
      prefix,
      async increment(key) {
        try {
          const [totalHits,ttl]=await redis.eval(increment,1,prefix+key);
          return {totalHits,resetTime:new Date(Date.now()+ttl)};
        } catch {
          // Fail open for quota only. Presence and assignment checks still apply.
          return {totalHits:1,resetTime:new Date(Date.now()+60000)};
        }
      },
      async decrement(key) { await redis.decr(prefix+key); },
      async resetKey(key) { await redis.del(prefix+key); },
    },
  });
}
