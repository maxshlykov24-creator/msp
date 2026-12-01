CREATE SEQUENCE IF NOT EXISTS kassa_deal_number_seq;
--> statement-breakpoint
SELECT setval('kassa_deal_number_seq', GREATEST(1, COALESCE((SELECT max(number) FROM deals), 0) + 1), false);
--> statement-breakpoint
ALTER TABLE products ADD COLUMN IF NOT EXISTS barcodes text[] NOT NULL DEFAULT '{}';
--> statement-breakpoint
UPDATE products SET barcodes = ARRAY[barcode] WHERE barcode IS NOT NULL AND barcode <> '' AND cardinality(barcodes) = 0;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS products_barcodes_gin ON products USING gin(barcodes);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS deal_save_jobs (
  deal_number integer PRIMARY KEY REFERENCES deals(number), actor_id uuid NOT NULL, actor_name text NOT NULL,
  actor_role text NOT NULL, photos jsonb NOT NULL, fulfill boolean NOT NULL,
  state text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS task_push_devices (
  endpoint text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), subscription jsonb NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS task_push_keys (id boolean PRIMARY KEY CHECK(id), public_key text NOT NULL, private_key text NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS task_push_deliveries (
  endpoint text NOT NULL REFERENCES task_push_devices(endpoint) ON DELETE CASCADE,
  event_key text NOT NULL, delivered_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(endpoint,event_key)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS removed_test_deals (
  number integer PRIMARY KEY, amo_id bigint, operation_key text, removed_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS removed_test_amo ON removed_test_deals(amo_id);
