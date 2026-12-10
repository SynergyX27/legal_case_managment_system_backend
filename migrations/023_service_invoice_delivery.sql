CREATE TABLE IF NOT EXISTS legalflow.service_invoice_public_links (
  token_hash text PRIMARY KEY,
  invoice_id text NOT NULL REFERENCES legalflow.service_invoices(id) ON DELETE CASCADE,
  created_by text REFERENCES legalflow.users(id),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS service_invoice_public_links_invoice ON legalflow.service_invoice_public_links(invoice_id);

CREATE TABLE IF NOT EXISTS legalflow.service_invoice_payments (
  id text PRIMARY KEY,
  invoice_id text NOT NULL REFERENCES legalflow.service_invoices(id) ON DELETE CASCADE,
  amount_cents bigint NOT NULL,
  currency text NOT NULL DEFAULT 'usd',
  status text NOT NULL CHECK (status IN ('creating','open','paid','expired','failed')),
  stripe_session_id text UNIQUE,
  payment_mode text NOT NULL CHECK (payment_mode IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);
CREATE INDEX IF NOT EXISTS service_invoice_payments_invoice ON legalflow.service_invoice_payments(invoice_id,created_at DESC);
