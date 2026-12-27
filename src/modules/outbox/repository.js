import { randomUUID } from 'node:crypto';

// This single auto-committed statement releases its locks before queue I/O.
export async function claimReady(pool, env) {
  const owner = randomUUID();
  const { rows } = await pool.query(
    `WITH due AS (
       SELECT id FROM outbox_events
       WHERE event_type='ORDER_READY' AND (
         (status='PENDING' AND next_retry_at<=statement_timestamp()) OR
         (status='PROCESSING' AND lease_expires_at<=statement_timestamp()) OR
         (status='PROCESSED' AND dispatch_check_at IS NOT NULL AND dispatch_check_at<=statement_timestamp())
       ) ORDER BY coalesce(dispatch_check_at,lease_expires_at,next_retry_at),id
       LIMIT $1 FOR UPDATE SKIP LOCKED
     ), claimed AS (
       UPDATE outbox_events e SET status='PROCESSING', lease_owner=$2,
         lease_expires_at=statement_timestamp()+$3 * interval '1 second',
         dispatch_check_at=NULL, attempt_count=attempt_count+1
       FROM due WHERE e.id=due.id
       RETURNING e.id,e.aggregate_id,e.lease_owner,e.attempt_count,e.dispatch_generation,
         (extract(epoch FROM clock_timestamp()-e.created_at)*1000)::float8 AS age_ms
     )
     SELECT c.*, o.restaurant_id, (o.status='READY' AND o.payment_status='SUCCESS'
       AND o.assigned_rider_id IS NULL AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers WHERE order_id=c.aggregate_id AND status='PENDING'
           AND expires_at>statement_timestamp())) AS eligible
     FROM claimed c LEFT JOIN orders o ON o.id=c.aggregate_id ORDER BY o.ready_at,c.id`,
    [env.OUTBOX_BATCH_SIZE, owner, env.OUTBOX_LEASE_SECONDS]);
  return rows;
}

export async function acknowledge(pool, claim, env) {
  const { rowCount } = await pool.query(
    `UPDATE outbox_events SET status='PROCESSED',processed_at=statement_timestamp(),
       lease_owner=NULL,lease_expires_at=NULL,last_error=NULL,
       dispatch_check_at=CASE WHEN $3::boolean AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers WHERE order_id=$4 AND status='PENDING'
           AND expires_at>statement_timestamp()
       ) THEN statement_timestamp()+$5 * interval '1 ms' END
     WHERE id=$1 AND status='PROCESSING' AND lease_owner=$2 AND lease_expires_at>statement_timestamp()`,
    [claim.id, claim.lease_owner, Boolean(claim.eligible), claim.aggregate_id, env.DISPATCH_RECOVERY_MS]);
  return rowCount === 1;
}

export async function retryPublish(pool, claim, env) {
  const delay = Math.min(env.OUTBOX_RETRY_MAX_MS,
    env.OUTBOX_RETRY_BASE_MS * 2 ** Math.min(30, claim.attempt_count - 1));
  const { rowCount } = await pool.query(
    `UPDATE outbox_events SET status='PENDING',lease_owner=NULL,lease_expires_at=NULL,
       last_error='QUEUE_PUBLISH_FAILED',next_retry_at=statement_timestamp()+$3 * interval '1 ms'
     WHERE id=$1 AND status='PROCESSING' AND lease_owner=$2 AND lease_expires_at>statement_timestamp()`,
    [claim.id, claim.lease_owner, delay]);
  return rowCount === 1;
}
