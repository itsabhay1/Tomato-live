ALTER TABLE outbox_events
  ADD COLUMN dispatch_check_at timestamptz,
  ADD COLUMN last_error text;

CREATE INDEX outbox_dispatch_check ON outbox_events (dispatch_check_at, id)
  WHERE event_type='ORDER_READY' AND status='PROCESSED' AND dispatch_check_at IS NOT NULL;
CREATE INDEX outbox_ready_order ON outbox_events (aggregate_id) WHERE event_type='ORDER_READY';
CREATE INDEX offers_attempts ON dispatch_offers (order_id, rider_id)
  WHERE status IN ('EXPIRED','REJECTED');

-- Include previously acknowledged READY events in the first bounded recovery pass.
UPDATE outbox_events e SET dispatch_check_at = now()
FROM orders o WHERE e.aggregate_id=o.id AND e.event_type='ORDER_READY'
  AND e.status='PROCESSED' AND o.status='READY' AND o.payment_status='SUCCESS'
  AND o.assigned_rider_id IS NULL;
