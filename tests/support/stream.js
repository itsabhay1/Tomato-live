import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { until } from './dispatch-fixture.js';

export async function stream(base,id,actor,{pause=false,onEvent=()=>{}}={}) {
  const start=performance.now();
  const events=[];
  let ended=false, headersMs, comments=0, raw='';
  const response=await new Promise((resolve,reject)=>{
    const get = new URL(base).protocol === 'https:' ? httpsGet : httpGet;
    const req=get(base+'/api/orders/'+id+'/track',{
      agent:false,headers:{Authorization:'Bearer '+actor.token},
    },res=>{
      req.setTimeout(0);
      if(res.statusCode!==200){
        res.resume();
        return reject(new Error('Tracking HTTP '+res.statusCode));
      }
      headersMs=performance.now()-start;
      res.setEncoding('utf8');
      res.on('close',()=>{ended=true;});
      res.on('error',()=>{ended=true;});
      res.on('data',chunk=>{
        raw+=chunk;
        let end;
        while((end=raw.indexOf('\n\n'))>=0){
          const block=raw.slice(0,end);
          raw=raw.slice(end+2);
          if(block.startsWith(':')){comments++;continue;}
          const [type,line]=block.split('\n');
          const event={type:type.slice(7),data:JSON.parse(line.slice(6)),time:performance.now()};
          events.push(event);
          onEvent(event);
        }
      });
      if(pause) res.pause();
      resolve(res);
    });
    req.setTimeout(12000,()=>req.destroy(new Error('SSE headers timed out')));
    req.on('error',reject);
  });
  let cursor=0;
  return {start,headersMs,events,response,get ended(){return ended;},get comments(){return comments;},
    close(){response.destroy();},
    async next(type,timeout=8000){
      await until(()=>events[cursor] || ended,timeout,10);
      const event=events[cursor++];
      if(event?.type!==type) throw Error('Expected '+type+' but received '+(event?.type??'EOF'));
      return event.data;
    },
    eof:()=>until(()=>ended,5000,10),
  };
}
