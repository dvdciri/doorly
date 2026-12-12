CREATE TABLE doorly_payment_pilot (
  id text PRIMARY KEY,
  recipient uuid NOT NULL,
  order_uid uuid UNIQUE,
  attempted_at timestamptz NOT NULL DEFAULT now()
);
