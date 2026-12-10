BEGIN;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('Administrator', 'Operator')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  category TEXT NOT NULL CHECK (category IN ('OFFICE', 'BOOKS', 'TOYS')),
  description TEXT NOT NULL DEFAULT '',
  stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS packages (
  id TEXT PRIMARY KEY,
  rfid_uid VARCHAR(20) NOT NULL UNIQUE,
  category TEXT NOT NULL CHECK (category IN ('OFFICE', 'BOOKS', 'TOYS')),
  status TEXT NOT NULL DEFAULT 'REGISTERED' CHECK (status IN ('REGISTERED', 'ACTIVE', 'ARCHIVED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT packages_rfid_uid_format CHECK (rfid_uid ~ '^[A-F0-9]{8}([A-F0-9]{6})?([A-F0-9]{6})?$')
);

CREATE TABLE IF NOT EXISTS package_products (
  package_id TEXT NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
  PRIMARY KEY (package_id, product_id)
);

CREATE TABLE IF NOT EXISTS processes (
  id TEXT PRIMARY KEY,
  robot_id TEXT NOT NULL DEFAULT 'packbot-01',
  started_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  error_message TEXT
);

CREATE INDEX IF NOT EXISTS processes_started_at_idx ON processes (started_at DESC);
CREATE INDEX IF NOT EXISTS processes_status_idx ON processes (status);

CREATE TABLE IF NOT EXISTS process_packages (
  id BIGSERIAL PRIMARY KEY,
  process_id TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
  package_id TEXT REFERENCES packages(id) ON DELETE SET NULL,
  rfid_uid VARCHAR(20) NOT NULL,
  category TEXT CHECK (category IN ('OFFICE', 'BOOKS', 'TOYS')),
  result_status TEXT NOT NULL DEFAULT 'CLASSIFYING' CHECK (result_status IN ('CLASSIFYING', 'SORTED', 'REJECTED', 'FAILED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS process_packages_process_idx ON process_packages (process_id, created_at);

CREATE TABLE IF NOT EXISTS robot_devices (
  robot_id TEXT PRIMARY KEY,
  last_seen_at TIMESTAMPTZ,
  last_state TEXT NOT NULL DEFAULT 'OFFLINE',
  battery_voltage NUMERIC(5,2),
  active_process_id TEXT REFERENCES processes(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS robot_commands (
  id TEXT PRIMARY KEY,
  robot_id TEXT NOT NULL,
  process_id TEXT REFERENCES processes(id) ON DELETE SET NULL,
  command TEXT NOT NULL CHECK (command IN ('START', 'STOP')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'ACKNOWLEDGED', 'CANCELLED', 'FAILED')),
  requested_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS robot_commands_pending_idx ON robot_commands (robot_id, status, created_at);

CREATE TABLE IF NOT EXISTS robot_events (
  id BIGSERIAL PRIMARY KEY,
  robot_id TEXT NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'STATUS',
  state TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS robot_events_created_idx ON robot_events (created_at DESC);
CREATE INDEX IF NOT EXISTS robot_events_robot_idx ON robot_events (robot_id, created_at DESC);

CREATE OR REPLACE FUNCTION packbot_enforce_package_product_category()
RETURNS TRIGGER AS $$
DECLARE
  package_category TEXT;
  product_category TEXT;
BEGIN
  SELECT category INTO package_category FROM packages WHERE id = NEW.package_id;
  SELECT category INTO product_category FROM products WHERE id = NEW.product_id;
  IF package_category IS NULL OR product_category IS NULL OR package_category <> product_category THEN
    RAISE EXCEPTION 'All products in a package must share the package category';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS package_product_category_guard ON package_products;
CREATE TRIGGER package_product_category_guard
BEFORE INSERT OR UPDATE ON package_products
FOR EACH ROW EXECUTE FUNCTION packbot_enforce_package_product_category();

CREATE OR REPLACE FUNCTION packbot_prevent_linked_product_category_change()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.category <> OLD.category AND EXISTS (
    SELECT 1 FROM package_products WHERE product_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'Cannot change the category of a product assigned to a package';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS linked_product_category_guard ON products;
CREATE TRIGGER linked_product_category_guard
BEFORE UPDATE OF category ON products
FOR EACH ROW EXECUTE FUNCTION packbot_prevent_linked_product_category_change();

INSERT INTO robot_devices (robot_id) VALUES ('packbot-01') ON CONFLICT (robot_id) DO NOTHING;

COMMIT;
