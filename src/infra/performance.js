import { monitorEventLoopDelay } from 'node:perf_hooks';

export function performanceWindow(pool, logger) {
  const loop = monitorEventLoopDelay({ resolution: 50 });
  let values = {}, pending=false, backlog=null;
  function observe(name,value) {
    const entry = values[name] ??= { count:0, sum:0, max:0 };
    entry.count++;
    entry.sum+=value;
    entry.max=Math.max(entry.max,value);
  }
  loop.enable();
  const sample=setInterval(()=>observe('poolWaiters',pool.waitingCount),250).unref();
  let timer;
  return {
    observe,
    start(queue) {
      timer=setInterval(()=>{
        logger.info({ values, backlog, eventLoopP99Ms:loop.percentile(99)/1e6 },'Performance window');
        values={};
        loop.reset();
        if (pending) return;
        pending=true;
        queue.getJobCounts('waiting','active','delayed','failed')
          .then(counts=>{backlog=counts;},()=>{backlog=null;})
          .finally(()=>{pending=false;});
      },10000).unref();
    },
    stop() {
      clearInterval(timer);
      clearInterval(sample);
      loop.disable();
    }
  };
}
