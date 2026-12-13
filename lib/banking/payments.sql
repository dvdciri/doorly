-- One-time cutover as database owner. Keep the old ledger for reconciliation.
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'doorly_banking_production' THEN
    RAISE EXCEPTION 'Wrong database';
  END IF;
END $$;
LOCK TABLE public.doorly_payment_pilot IN ACCESS EXCLUSIVE MODE;
REVOKE INSERT (id,recipient) ON public.doorly_payment_pilot FROM doorly_bank_prod;
REVOKE INSERT ON public.doorly_payment_pilot FROM doorly_bank_prod;

CREATE TABLE public.doorly_payments (
  id text PRIMARY KEY,
  recipient uuid NOT NULL,
  amount_pence integer NOT NULL CHECK (amount_pence BETWEEN 1 AND 500000),
  reference text NOT NULL CHECK (reference ~ '^[A-Za-z0-9 .-]{1,18}$' AND reference = btrim(reference) AND reference ~ '[A-Za-z0-9]'),
  order_uid uuid UNIQUE,
  attempted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.doorly_daily (
  london_day date PRIMARY KEY,
  reserved integer NOT NULL CHECK (reserved BETWEEN 1 AND 1000000)
);
-- The pilot did not store amounts. Charge its maximum £1 per same-day attempt.
INSERT INTO public.doorly_daily
SELECT (attempted_at AT TIME ZONE 'Europe/London')::date, least(count(*) * 100,1000000)
FROM public.doorly_payment_pilot
WHERE (attempted_at AT TIME ZONE 'Europe/London')::date =
      (clock_timestamp() AT TIME ZONE 'Europe/London')::date
GROUP BY 1;

-- AFTER INSERT runs only for a newly acquired request ID. The daily row
-- serializes concurrent reservations. A failed cap check rolls back both.
CREATE FUNCTION public.doorly_reserve_daily() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.doorly_daily AS totals (london_day,reserved)
  VALUES ((NEW.attempted_at AT TIME ZONE 'Europe/London')::date, NEW.amount_pence)
  ON CONFLICT (london_day) DO UPDATE SET reserved = totals.reserved + excluded.reserved
    WHERE totals.reserved + excluded.reserved <= 1000000;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Daily payment limit exceeded' USING ERRCODE='P5001';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.doorly_reserve_daily() FROM PUBLIC;
CREATE TRIGGER enforce_daily AFTER INSERT ON public.doorly_payments
FOR EACH ROW EXECUTE FUNCTION public.doorly_reserve_daily();
REVOKE ALL ON public.doorly_daily, public.doorly_payments FROM PUBLIC, doorly_bank_prod;
GRANT SELECT, INSERT (id,recipient,amount_pence,reference), UPDATE (order_uid)
ON public.doorly_payments TO doorly_bank_prod;
COMMIT;
