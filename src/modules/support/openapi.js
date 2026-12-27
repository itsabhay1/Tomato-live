import { messages, render } from './grounding.js';
import { descriptions } from './tools.js';

const uuid={type:'string',format:'uuid'};
const time={type:'string',format:'date-time'};
const seconds={type:'integer',minimum:0,nullable:true};
const flag={type:'boolean'};
const nullable={type:'boolean',nullable:true};
const date={...time,nullable:true};
const facts={
  status:{type:'string'}, payment_status:{type:'string'},rider_assigned:flag,
  rider_online:nullable,location_state:{type:'string',enum:['ONLINE','STALE','UNAVAILABLE','MISSING','TERMINAL','UNASSIGNED']},
  stage_since:date,stage_seconds:seconds,as_of:time,last_seen_at:date,distance_km:{type:'number',nullable:true},
  eta_seconds:seconds,estimated_delivery_at:date,eta_method:{type:'string',nullable:true},
  eta_unavailable_reason:{type:'string',nullable:true},delay_reason:{type:'string',enum:Object.keys(messages)},
  delayed:nullable,elapsed_seconds:seconds,threshold_seconds:seconds,pending_offer:flag,expired_offer:flag,
  dispatch_processed:flag,empty_search:nullable,
};
const properties={
  order_id:uuid, answer:{type:'string'},source:{type:'string',enum:['gemini','fallback']},
  facts:{type:'object',properties:facts,required:Object.keys(facts)},
  tools_used:{type:'array',uniqueItems:true,items:{type:'string',enum:Object.keys(descriptions)}},
};
const order_id='317819cc-da21-4bae-b43f-02d614314b84';
const base={payment_status:'SUCCESS',rider_assigned:false,rider_online:null,location_state:'UNASSIGNED',
  stage_since:'2026-12-27T10:00:00.000Z',stage_seconds:45,as_of:'2026-12-27T10:00:45.000Z',
  last_seen_at:null,distance_km:null,eta_seconds:null,estimated_delivery_at:null,eta_method:null,
  eta_unavailable_reason:'UNASSIGNED',delayed:false,elapsed_seconds:45,threshold_seconds:60,
  pending_offer:false,expired_offer:false,dispatch_processed:true,empty_search:null};
function example(status,reason,overrides={},source='gemini'){
  const facts={...base,status,delay_reason:reason,...overrides};
  return {value:{order_id,source,answer:render(facts,'Where is my order?'),
    facts,tools_used:Object.keys(descriptions)}};
}
export const supportPath={post:{
  summary:'Ask about an owned order',security:[{bearerAuth:[]}],
  description:'CUSTOMER only. Ask about payment, status, rider presence, delivery estimates or delay. '+
    'Facts are server observations. Null means unavailable or inapplicable. Operational thresholds are not promises. '+
    'Gemini chooses presentation using read-only tools. Fallback uses local templates when unavailable or busy. '+
    'Per-user rate limit defaults to 10 per minute. Responses are not cached.',
  requestBody:{required:true,content:{'application/json':{
    schema:{type:'object',required:['order_id','question'],additionalProperties:false,
      properties:{order_id:uuid,question:{type:'string',minLength:1,maxLength:1000}}},
    example:{order_id,question:'Where is my order and why is it delayed?'},
  }}},
  responses:{
    200:{description:'Grounded support response',content:{'application/json':{
      schema:{type:'object',required:Object.keys(properties),properties},
      examples:{
        preparing:example('ACCEPTED','PREPARING_FOOD',{threshold_seconds:1200,dispatch_processed:false}),
        waiting:example('READY','AWAITING_DISPATCH'),
        expired:example('READY','RIDER_OFFER_EXPIRED',{expired_offer:true}),
        offline:example('READY','RIDER_OFFLINE',{rider_assigned:true,rider_online:false,
          location_state:'STALE',last_seen_at:'2026-12-27T09:59:40.000Z',eta_unavailable_reason:'STALE',threshold_seconds:900}),
        delivery:example('PICKED_UP','OUT_FOR_DELIVERY',{rider_assigned:true,rider_online:true,
          location_state:'ONLINE',eta_seconds:480,estimated_delivery_at:'2026-12-27T10:08:45.000Z',
          eta_method:'direct',last_seen_at:base.as_of,distance_km:2.1,eta_unavailable_reason:null,threshold_seconds:1800}),
        delivered:example('DELIVERED','ORDER_DELIVERED',{rider_assigned:true,location_state:'TERMINAL',
          eta_seconds:0,estimated_delivery_at:base.stage_since,eta_method:'actual',eta_unavailable_reason:null,
          elapsed_seconds:null,threshold_seconds:null}),
        unavailableAI:example('READY','AWAITING_DISPATCH',{},'fallback'),
      },
    }}},
    400:{description:'INVALID_REQUEST or INVALID_JSON'},401:{description:'UNAUTHORIZED'},
    403:{description:'FORBIDDEN'},404:{description:'NOT_FOUND'},413:{description:'Body exceeds 8 KiB'},
    429:{description:'RATE_LIMITED'},503:{description:'SUPPORT_UNAVAILABLE'},
  },
}};
