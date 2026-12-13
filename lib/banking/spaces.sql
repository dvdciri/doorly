-- Run once as database owner before enabling Spaces transfers.
BEGIN;
DO $$ BEGIN
 IF current_database() <> 'doorly_banking_production' THEN
  RAISE EXCEPTION 'Wrong database';
 END IF;
END $$;
CREATE TABLE public.doorly_space_transfers (
 id uuid PRIMARY KEY,
 space_uid uuid NOT NULL,
 direction text NOT NULL CHECK (direction IN ('to_main','to_space')),
 amount_pence bigint NOT NULL CHECK (amount_pence > 0),
 attempted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON public.doorly_space_transfers FROM PUBLIC, doorly_bank_prod;
GRANT INSERT(id,space_uid,direction,amount_pence), SELECT(id)
 ON public.doorly_space_transfers TO doorly_bank_prod;
COMMIT;
