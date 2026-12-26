-- A stable job suffix per expiration survives publisher retries and lease changes.
ALTER TABLE outbox_events ADD COLUMN dispatch_generation uuid;

CREATE INDEX orders_dispatch_recovery ON orders (id)
  WHERE status='READY' AND payment_status='SUCCESS' AND assigned_rider_id IS NULL;
