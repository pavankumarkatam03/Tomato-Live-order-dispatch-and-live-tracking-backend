PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  password_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  cuisine TEXT NOT NULL DEFAULT 'Indian & Fusion',
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  avg_prep_seconds INTEGER NOT NULL DEFAULT 600,
  is_open INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (owner_user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  vehicle_type TEXT NOT NULL DEFAULT 'motorbike',
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity >= 1 AND capacity <= 5),
  active_orders INTEGER NOT NULL DEFAULT 0 CHECK (active_orders >= 0 AND active_orders <= capacity),
  status TEXT NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('ONLINE', 'OFFLINE')),
  lat REAL,
  lng REAL,
  heading REAL,
  speed_mps REAL DEFAULT 0,
  last_ping_at INTEGER,
  total_deliveries INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  assigned_rider_id TEXT,
  batch_id TEXT,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED')),
  subtotal REAL NOT NULL DEFAULT 0,
  surge_multiplier REAL NOT NULL DEFAULT 1.0,
  delivery_fee REAL NOT NULL DEFAULT 40,
  total REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  items_json TEXT NOT NULL,
  pickup_lat REAL NOT NULL,
  pickup_lng REAL NOT NULL,
  dropoff_lat REAL NOT NULL,
  dropoff_lng REAL NOT NULL,
  delivery_address TEXT,
  eta_seconds INTEGER,
  promised_eta_seconds INTEGER NOT NULL DEFAULT 1800,
  delay_reason TEXT,
  cancel_reason TEXT,
  cancelled_by_role TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  placed_at INTEGER NOT NULL,
  paid_at INTEGER,
  accepted_at INTEGER,
  ready_at INTEGER,
  assigned_at INTEGER,
  picked_up_at INTEGER,
  delivered_at INTEGER,
  cancelled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (customer_id, idempotency_key),
  FOREIGN KEY (customer_id) REFERENCES users(id),
  FOREIGN KEY (restaurant_id) REFERENCES restaurants(id),
  FOREIGN KEY (assigned_rider_id) REFERENCES riders(id)
);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  actor_id TEXT,
  actor_role TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'SUPERSEDED', 'CANCELLED')),
  distance_km REAL NOT NULL,
  is_batched INTEGER NOT NULL DEFAULT 0,
  batch_order_id TEXT,
  score REAL NOT NULL DEFAULT 0,
  offered_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  responded_at INTEGER,
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (rider_id) REFERENCES riders(id)
);

CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'PROCESSING', 'WAITING_OFFER', 'DONE', 'FAILED')),
  radius_index INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER NOT NULL,
  locked_until INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  amount REAL NOT NULL,
  signature_timestamp INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  processed_at INTEGER NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE TABLE IF NOT EXISTS rider_location_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rider_id TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  heading REAL,
  speed_mps REAL,
  recorded_at INTEGER NOT NULL,
  FOREIGN KEY (rider_id) REFERENCES riders(id)
);

CREATE TABLE IF NOT EXISTS support_logs (
  id TEXT PRIMARY KEY,
  order_id TEXT,
  user_id TEXT,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  delay_category TEXT,
  tool_calls_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(assigned_rider_id);
CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON dispatch_offers(rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_offers_order_status ON dispatch_offers(order_id, status);
CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_due ON dispatch_jobs(status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, id);
CREATE INDEX IF NOT EXISTS idx_riders_status ON riders(status, active_orders, last_ping_at);
CREATE INDEX IF NOT EXISTS idx_location_history_rider ON rider_location_history(rider_id, recorded_at);
