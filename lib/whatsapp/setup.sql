-- Run once in a dedicated Neon database as its owner.
CREATE TABLE IF NOT EXISTS public.doorly_whatsapp (
  singleton boolean PRIMARY KEY CHECK (singleton),
  sealed bytea
);
INSERT INTO public.doorly_whatsapp (singleton) VALUES (true) ON CONFLICT DO NOTHING;
REVOKE ALL ON public.doorly_whatsapp FROM PUBLIC;
