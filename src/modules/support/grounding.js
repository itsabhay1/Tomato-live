// Only these templates and trusted values can enter customer-facing prose.
export const messages = {
  PAYMENT_PENDING:['Payment is still pending.','Payment abhi pending hai.'],
  AWAITING_RESTAURANT:['Waiting for the restaurant to accept your order.','Restaurant ke acceptance ka intezaar hai.'],
  RESTAURANT_ACCEPTANCE_DELAY:['Restaurant acceptance is taking longer than expected.','Restaurant ko order accept karne mein der ho rahi hai.'],
  PREPARING_FOOD:['The restaurant is preparing your food.','Restaurant aapka khana bana raha hai.'],
  PREPARATION_DELAY:['Food preparation is taking longer than expected.','Khana banne mein der ho rahi hai.'],
  AWAITING_DISPATCH:['Your food is ready. No rider has been assigned yet.','Khana taiyaar hai. Abhi rider assign nahi hua hai.'],
  AWAITING_RIDER_ACCEPTANCE:['Your food is ready. A rider offer is awaiting acceptance.','Khana taiyaar hai. Rider ke jawab ka intezaar hai.'],
  RIDER_OFFER_EXPIRED:['Your food is ready. A rider offer expired and no rider is assigned yet.','Khana taiyaar hai. Rider ka offer expire hua aur abhi assignment baaki hai.'],
  NO_RIDER_AVAILABLE:['Your food is ready. The latest nearby search found no eligible rider.','Khana taiyaar hai. Abhi aas-paas koi eligible rider nahi mila.'],
  RIDER_OFFLINE:['Your assigned rider has stopped sending fresh location updates.','Rider ki fresh location abhi nahi aa rahi hai.'],
  RIDER_EN_ROUTE_TO_PICKUP:['A rider is assigned. Pickup is pending.','Rider assign ho gaya hai. Pickup baaki hai.'],
  PICKUP_DELAY:['Your rider is assigned. Pickup is taking longer than expected.','Rider assign ho gaya hai. Pickup mein der ho rahi hai.'],
  OUT_FOR_DELIVERY:['Your rider has picked up your food for delivery.','Rider ne khana pick up kar liya hai.'],
  DELIVERY_DELAY:['Your order was picked up. Delivery is taking longer than expected.','Pickup ho gaya hai. Delivery mein der ho rahi hai.'],
  ORDER_DELIVERED:['Your order was delivered.','Aapka order deliver ho gaya hai.'],
  ORDER_CANCELLED:['Your order was cancelled.','Aapka order cancel ho gaya hai.'],
  UNKNOWN:['I cannot verify a cause for delay.','Der ki wajah confirm nahi ho paayi.'],
};

export function render(f,question,plan) {
  const hindi = plan ? plan.language==='hinglish' :
    /[\u0900-\u097f]|\b(mera|meri|kab|hai|kahan|kyu|kyun|kitna|aayega|khana)\b/i.test(question);
  const say=(en,hi)=>hindi?hi:en;
  const parts={status:messages[f.delay_reason][Number(hindi)]};
  const terminal=['CANCELLED','DELIVERED'].includes(f.status);
  if(f.delay_reason==='UNKNOWN' || f.delay_reason==='RIDER_OFFLINE'){
    parts.status=say('Order status: ','Order ka status: ')+f.status+'. '+parts.status;
  }
  if(f.delayed && !f.delay_reason.endsWith('_DELAY')){
    parts.delay=say('This stage has exceeded its usual waiting threshold.','Is stage mein aam se zyada waqt lag raha hai.');
  }
  if(plan?.focus==='payment' || /pay|paid|paise|भुगतान/i.test(question) ||
      ['FAILED','REFUNDED'].includes(f.payment_status)){
    parts.payment=say('Payment status: ','Payment ka status: ')+f.payment_status+'.';
  }
  if(!terminal){
    if (f.rider_online===true) parts.rider=say('The rider is online.','Rider online hai.');
    if (f.rider_assigned && f.rider_online===null) {
      parts.rider=say('Live rider tracking is unavailable.','Rider ki live tracking abhi available nahi hai.');
    }
    const minutes = Math.ceil(f.eta_seconds/60);
    parts.eta=f.eta_seconds===null?say('No delivery estimate is available yet.','Abhi delivery ka estimate available nahi hai.'):
      say('Estimated arrival in about '+minutes+' min.','Delivery ka estimate lagbhag '+minutes+' minute hai.');
  }
  if (plan?.focus==='delay' && !parts.delay && f.delayed===false && !terminal &&
      f.threshold_seconds!==null) {
    parts.delay=say('This stage is still within its usual time threshold.',
      'Yeh stage abhi apni aam time limit ke andar hai.');
  }
  const first=parts[plan?.focus];
  return [first,...Object.values(parts).filter(s=>s!==first)].filter(Boolean).join(' ');
}
