import { transaction } from '../../db/transaction.js';

// Caller holds the order lock. Invalidate even a publisher currently between
// enqueue and acknowledgement. Retries of this generation share one BullMQ ID.
async function rearm(db, order, generation) {
  const updated = await db.query(
    `UPDATE outbox_events SET status='PENDING',next_retry_at=clock_timestamp(),
       lease_owner=NULL,lease_expires_at=NULL,processed_at=NULL,dispatch_check_at=NULL,
       attempt_count=0,last_error=NULL,dispatch_generation=$2
     WHERE aggregate_id=$1 AND event_type='ORDER_READY'`, [order.id,generation]);
  if (!updated.rowCount) await db.query(
    `INSERT INTO outbox_events (event_type,aggregate_id,payload,dispatch_generation)
     VALUES ('ORDER_READY',$1,$2,$3)`,
    [order.id,{order_id:order.id,restaurant_id:order.restaurant_id},generation]);
}

export async function expireOffer({pool,logger,metrics}, {id, order_id, rider_id}) {
  const result = await transaction(pool, async db => {
    const { rows:[order] } = await db.query(
      `SELECT id,restaurant_id,status,payment_status,assigned_rider_id
       FROM orders WHERE id=$1 FOR UPDATE SKIP LOCKED`, [order_id]);
    if (!order) return;
    const rider = await db.query('SELECT id FROM riders WHERE id=$1 FOR UPDATE SKIP LOCKED',[rider_id]);
    if (!rider.rowCount) return;
    const { rows:[expired] } = await db.query(
      `UPDATE dispatch_offers SET status='EXPIRED'
       WHERE id=$1 AND order_id=$2 AND rider_id=$3 AND status='PENDING' AND expires_at<=clock_timestamp()
       RETURNING extract(epoch FROM clock_timestamp()-expires_at)*1000 AS lag`, [id,order_id,rider_id]);
    if (!expired) return;
    const retry = order.status==='READY' && order.payment_status==='SUCCESS' && !order.assigned_rider_id;
    if (retry) await rearm(db,order,id);
    return {orderId:order_id,riderId:rider_id,offerId:id,expiryLagMs:Number(expired.lag),retry};
  });
  if (result) {
    metrics?.observe('expiryLagMs',result.expiryLagMs);
    if (result.retry) metrics?.observe('redispatch',1);
    logger.info(result,'Offer expired');
    if (result.retry) logger.info(result,'Redispatch scheduled');
  }
  return result;
}

// Walk only the partial READY index, one bounded page per tick. Normal work
// already has an event or live offer and does not require an order lock.
async function reconcile({pool,logger}, cursor, limit) {
  const { rows } = await pool.query(
    `WITH page AS MATERIALIZED (
       SELECT id FROM orders WHERE status='READY' AND payment_status='SUCCESS'
         AND assigned_rider_id IS NULL AND id>$1 ORDER BY id LIMIT $2
     ) SELECT id, NOT EXISTS (SELECT 1 FROM dispatch_offers WHERE order_id=page.id
       AND status IN ('PENDING','ACCEPTED')) AND NOT EXISTS (
       SELECT 1 FROM outbox_events WHERE aggregate_id=page.id AND event_type='ORDER_READY'
         AND (status IN ('PROCESSING','PENDING') OR dispatch_check_at IS NOT NULL)) AS missing
     FROM page ORDER BY id`, [cursor,limit]);
  for (const row of rows) {
    if (!row.missing) continue;
    const recovered = await transaction(pool, async db => {
      const {rows:[order]} = await db.query(
        `SELECT id,restaurant_id FROM orders WHERE id=$1 AND status='READY' AND payment_status='SUCCESS'
          AND assigned_rider_id IS NULL FOR UPDATE SKIP LOCKED`, [row.id]);
      if (!order) return;
      const work = await db.query(
        `SELECT 1 FROM dispatch_offers WHERE order_id=$1 AND status IN ('PENDING','ACCEPTED')
         UNION ALL SELECT 1 FROM outbox_events WHERE aggregate_id=$1 AND event_type='ORDER_READY'
           AND (status IN ('PROCESSING','PENDING') OR dispatch_check_at IS NOT NULL)`, [row.id]);
      if (work.rowCount) return;
      await rearm(db,order,null);
      return true;
    });
    if (recovered) logger.info({orderId:row.id},'Historical dispatch recovered');
  }
  return rows.length===limit ? rows.at(-1).id : undefined;
}

export function createExpiryScheduler(deps) {
  const {pool,env,logger}=deps;
  const limit=env.DISPATCH_EXPIRY_BATCH_SIZE;
  let timer,running,cursor,stopped=true;
  async function batch() {
    const {rows}=await pool.query(
      `SELECT id,order_id,rider_id FROM dispatch_offers WHERE status='PENDING'
       AND expires_at<=statement_timestamp() ORDER BY expires_at,order_id LIMIT $1`, [limit]);
    for (const offer of rows) {
      try { await expireOffer(deps,offer); }
      catch { logger.error({offerId:offer.id},'Offer expiration failed'); }
    }
    cursor=await reconcile(deps,cursor ?? '00000000-0000-0000-0000-000000000000',limit);
  }
  function poll() {
    return running ??= batch().finally(()=>{running=null;});
  }
  async function tick() {
    try { await poll(); } catch { logger.error('Expiry scheduler failure'); }
    if (!stopped) timer=setTimeout(tick,env.DISPATCH_EXPIRY_POLL_INTERVAL_MS);
  }
  return {
    poll,
    start() {
      if (!stopped) return;
      stopped=false;
      void tick();
    },
    async stop() {
      stopped=true;
      clearTimeout(timer);
      await running?.catch(()=>{});
      logger.info('Expiry scheduler stopped');
    },
  };
}
