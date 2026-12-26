CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> ''),
  email text NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND email !~ '[[:space:]]' AND email <> ''),
  password_hash text NOT NULL CHECK (btrim(password_hash) <> ''),
  role text NOT NULL CHECK (role IN ('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id)
);

CREATE DOMAIN latitude_deg AS double precision CHECK (VALUE BETWEEN -90 AND 90);
CREATE DOMAIN longitude_deg AS double precision CHECK (VALUE BETWEEN -180 AND 180);

CREATE TABLE restaurants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id),
  name text NOT NULL CHECK (btrim(name) <> ''),
  latitude latitude_deg NOT NULL,
  longitude longitude_deg NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE riders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id),
  capacity integer NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active_load integer NOT NULL DEFAULT 0 CHECK (active_load BETWEEN 0 AND capacity),
  is_available boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE DOMAIN order_state AS text CHECK (
  VALUE IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')
);
CREATE DOMAIN payment_state AS text CHECK (
  VALUE IN ('PENDING', 'SUCCESS', 'FAILED', 'REFUNDED')
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  assigned_rider_id uuid REFERENCES riders(id),
  status order_state NOT NULL DEFAULT 'PLACED',
  payment_status payment_state NOT NULL DEFAULT 'PENDING',
  total_minor integer NOT NULL CHECK (total_minor >= 0),
  delivery_latitude latitude_deg NOT NULL,
  delivery_longitude longitude_deg NOT NULL,
  items jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  ready_at timestamptz,
  assigned_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  estimated_delivery_at timestamptz,
  cancellation_reason text,
  -- Target for the customer-scoped idempotency FK.
  UNIQUE (customer_id, id)
);

CREATE INDEX orders_customer_history ON orders (customer_id, created_at DESC, id DESC);
CREATE INDEX orders_restaurant_status ON orders (restaurant_id, status, created_at DESC);
CREATE INDEX orders_active_rider ON orders (assigned_rider_id, assigned_at)
  WHERE assigned_rider_id IS NOT NULL AND status NOT IN ('DELIVERED', 'CANCELLED');

CREATE TABLE order_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  previous_status order_state,
  new_status order_state NOT NULL,
  actor_user_id uuid REFERENCES users(id),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX history_by_order ON order_status_history (order_id, created_at);

CREATE TABLE idempotency_keys (
  customer_id uuid NOT NULL REFERENCES customers(id),
  idempotency_key text NOT NULL CHECK (btrim(idempotency_key) <> ''),
  request_fingerprint text NOT NULL CHECK (btrim(request_fingerprint) <> ''),
  order_id uuid NOT NULL,
  response_metadata jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, idempotency_key),
  FOREIGN KEY (customer_id, order_id) REFERENCES orders(customer_id, id)
    DEFERRABLE INITIALLY DEFERRED
);
