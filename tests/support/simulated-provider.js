export function turn(parts) {
  return {candidates:[{finishReason:'STOP',content:{role:'model',parts}}],usageMetadata:{totalTokenCount:42}};
}
export function calls(...names){
  return turn(names.map((name,i)=>({functionCall:{name,args:{},id:'call-'+i},
    ...(i===0?{thoughtSignature:'preserve-this-signature'}:{})})));
}
export function final(plan={focus:'delay',language:'en'}){
  return turn([{text:JSON.stringify(plan)}]);
}
export async function simulated({contents}){
  return contents.length===1 ? calls('get_order_status','get_order_eta','get_rider_location','get_delay_reason') : final();
}
