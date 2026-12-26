CREATE TABLE dispatch_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED', 'CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 seconds',
  responded_at timestamptz,
  CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX offers_one_pending ON dispatch_offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX offers_one_accepted ON dispatch_offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_rider_pending ON dispatch_offers (rider_id, expires_at) WHERE status = 'PENDING';
CREATE INDEX offers_expiry ON dispatch_offers (expires_at, order_id) WHERE status = 'PENDING';

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  provider_payment_id text UNIQUE,
  amount_minor integer NOT NULL CHECK (amount_minor >= 0),
  status payment_state NOT NULL DEFAULT 'PENDING',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX payments_one_success ON payments (order_id) WHERE status = 'SUCCESS';

CREATE TABLE webhook_events (
  provider_event_id text PRIMARY KEY CHECK (btrim(provider_event_id) <> ''),
  event_type text NOT NULL,
  payload_hash text NOT NULL CHECK (btrim(payload_hash) <> ''),
  processed_at timestamptz NOT NULL DEFAULT now(),
  order_id uuid REFERENCES orders(id)
);

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PROCESSING', 'PROCESSED', 'FAILED')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_retry_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  lease_owner text,
  lease_expires_at timestamptz,
  CHECK ((status = 'PROCESSING' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status <> 'PROCESSING' AND lease_owner IS NULL AND lease_expires_at IS NULL))
);

CREATE INDEX outbox_due ON outbox_events (next_retry_at, id) WHERE status = 'PENDING';
CREATE INDEX outbox_stale ON outbox_events (lease_expires_at) WHERE status = 'PROCESSING';
