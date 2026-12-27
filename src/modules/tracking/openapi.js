const id = { type:'string',format:'uuid' };
const time = { type:'string',format:'date-time' };
const properties = {
  version:{type:'integer',enum:[1]}, order_id:id, status:{type:'string'}, payment_status:{type:'string'},
  assigned_rider_id:{...id,nullable:true}, rider_online:{type:'boolean',nullable:true},
  rider_location:{type:'object',nullable:true,required:['lat','lng','updated_at'],
    properties:{lat:{type:'number'},lng:{type:'number'},updated_at:time}},
  eta_seconds:{type:'integer',minimum:0,nullable:true}, estimated_delivery_at:{...time,nullable:true},
  eta_method:{type:'string',nullable:true,enum:['via_pickup','direct','actual',null]}, updated_at:time,
};
export const trackingSchema = { type:'object',properties,required:Object.keys(properties),additionalProperties:false };
const example = {version:1,order_id:'317819cc-da21-4bae-b43f-02d614314b84',status:'READY',
  payment_status:'SUCCESS',assigned_rider_id:null,rider_online:null,rider_location:null,
  eta_seconds:null,estimated_delivery_at:null,eta_method:null,updated_at:'2026-12-27T10:00:00.000Z'};
export const trackingPath = { get:{
  summary:'Track an authorized order with Server-Sent Events',
  security:[{bearerAuth:[]}],parameters:[{name:'id',in:'path',required:true,schema:id}],
  description:'Use authenticated fetch streaming. Each data field is a TrackingSnapshot. ' +
    'Initial tracking_snapshot, then order_status, rider_assigned, rider_location, rider_offline, rider_online or tracking_complete. ' +
    'A tracking_snapshot also refreshes an ETA-only change. Terminal state closes the stream. Reconnect for current state without replay. Approximate Haversine ETA uses configurable speed, ' +
    'road multiplier and pre-pickup handover time. No traffic data. Offline or unknown ETA is null.',
  responses:{
    200:{description:'SSE frames with JSON data and keepalive comments',content:{'text/event-stream':{
      schema:{type:'string'},example:'event: tracking_snapshot\ndata: '+JSON.stringify(example)+'\n\n',
    }}},
    400:{description:'Invalid UUID'},401:{description:'Missing or invalid JWT'},
    404:{description:'Missing or unowned order'},429:{description:'Stream limit reached'},
    503:{description:'Tracking temporarily unavailable'},
  },
} };
