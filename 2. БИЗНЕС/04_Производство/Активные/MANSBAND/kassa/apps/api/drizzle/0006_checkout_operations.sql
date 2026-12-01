CREATE SEQUENCE IF NOT EXISTS kassa_deal_number_seq;
--> statement-breakpoint
SELECT setval('kassa_deal_number_seq', GREATEST((SELECT last_value + CASE WHEN is_called THEN 1 ELSE 0 END FROM kassa_deal_number_seq), COALESCE((SELECT max(number) FROM deals), 0) + 1), false);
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
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS push_assigned_at timestamptz;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kassa_task_assignment_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN NEW.push_assigned_at := now();
  ELSIF (NEW.assignee_role, NEW.store, NEW.metadata->>'assigneeName', NEW.status) IS DISTINCT FROM
        (OLD.assignee_role, OLD.store, OLD.metadata->>'assigneeName', OLD.status) THEN NEW.push_assigned_at := now();
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS kassa_task_assignment_time ON tasks;
--> statement-breakpoint
CREATE TRIGGER kassa_task_assignment_time BEFORE INSERT OR UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION kassa_task_assignment_time();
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
  event_key text NOT NULL, delivered_at timestamptz, retry_at timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0, PRIMARY KEY(endpoint,event_key)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS removed_test_deals (
  number integer PRIMARY KEY, amo_id bigint, operation_key text, removed_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS removed_test_amo ON removed_test_deals(amo_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS removed_test_crm (amo_id bigint PRIMARY KEY, removed_at timestamptz NOT NULL DEFAULT now());
