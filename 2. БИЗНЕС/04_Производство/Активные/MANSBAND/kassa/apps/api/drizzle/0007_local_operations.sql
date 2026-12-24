-- Additive. No old document or stock balance is changed by installing this schema.
CREATE TABLE IF NOT EXISTS local_cutover (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  started_at timestamptz NOT NULL DEFAULT now(),
  last_import timestamptz, import_failure timestamptz
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS local_stock_snapshot (LIKE stock INCLUDING ALL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS local_baseline (
  deal_number integer PRIMARY KEY, snapshot jsonb NOT NULL,
  sync_status text NOT NULL, error_class text, reconciled_at timestamptz
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS local_movements (
  operation text PRIMARY KEY, deal_number integer, product_id text NOT NULL,
  warehouse_id text NOT NULL, warehouse_name text NOT NULL,
  delta numeric NOT NULL CHECK(delta <> 0), balance numeric NOT NULL,
  discrepancy boolean NOT NULL, actor text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS local_receipts (
  document text PRIMARY KEY, version text NOT NULL, revision integer NOT NULL,
  lines jsonb NOT NULL, historical boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS local_photos (
  deal_number integer NOT NULL, digest text NOT NULL, filename text NOT NULL, target text,
  content bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(deal_number,digest)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS local_crm_queue (
  deal_number integer PRIMARY KEY, version uuid NOT NULL DEFAULT gen_random_uuid(),
  due timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0,
  prior jsonb, reason text, state text NOT NULL DEFAULT 'pending', actor text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS local_crm_pending ON local_crm_queue(due) WHERE state='pending';
