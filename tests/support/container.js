import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

function docker(...args){
  return execFileSync('docker',args,{encoding:'utf8'}).trim();
}
export async function launch(f,image){
  let container;
  const [{name}]=await f.rows('SELECT current_schema() AS name');
  assert.match(name,/^eval_[a-f0-9]{32}$/);
  const db=new URL(f.env.DATABASE_URL);
  db.hostname='postgres';
  db.port='5432';
  db.searchParams.set('options','-c search_path='+name);
  const redis=new URL(f.env.REDIS_URL);
  redis.hostname='redis';
  redis.port='6379';
  const { JWT_SECRET,PAYMENT_WEBHOOK_SECRET,DISPATCH_QUEUE_PREFIX,RIDER_REDIS_NAMESPACE }=f.env;
  const settings={JWT_SECRET,PAYMENT_WEBHOOK_SECRET,DISPATCH_QUEUE_PREFIX,RIDER_REDIS_NAMESPACE,
    ENABLE_EVAL_ENDPOINTS:'true',DATABASE_URL:db.href,REDIS_URL:redis.href};
  const postgres=docker('compose','ps','-q','postgres');
  const networks=JSON.parse(docker('inspect','--format','{{json .NetworkSettings.Networks}}',postgres));
  container=execFileSync('docker',['run','-d','--network',Object.keys(networks)[0],
    '-p','127.0.0.1::3000',...Object.keys(settings).flatMap(key=>['-e',key]),image],
    {env:{...process.env,...settings},encoding:'utf8'}).trim();
  return {
    base:'http://'+docker('port',container,'3000/tcp'),
    stop(){
      docker('stop','-t','13',container);
      const logs=docker('logs',container);
      docker('rm',container);
      return logs;
    },
  };
}
