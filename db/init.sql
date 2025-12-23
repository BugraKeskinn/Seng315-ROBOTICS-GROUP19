CREATE TABLE IF NOT EXISTS robots (
  id TEXT PRIMARY KEY,
  x INT NOT NULL,
  y INT NOT NULL,
  battery INT NOT NULL DEFAULT 100,
  state TEXT NOT NULL DEFAULT 'IDLE'
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pickup_x INT NOT NULL,
  pickup_y INT NOT NULL,
  dropoff_x INT NOT NULL,
  dropoff_y INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'NEW',
  assigned_robot TEXT NULL REFERENCES robots(id)
);

CREATE TABLE IF NOT EXISTS obstacles (
  id TEXT PRIMARY KEY,
  x INT NOT NULL,
  y INT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id BIGSERIAL PRIMARY KEY,
  ts_ms BIGINT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS bb_meta (
  k TEXT PRIMARY KEY,
  v JSONB NOT NULL
);

INSERT INTO robots(id, x, y, battery, state) VALUES
('R1', 2, 2, 100, 'IDLE'),
('R2', 10, 2, 100, 'IDLE'),
('R3', 2, 12, 100, 'IDLE')
ON CONFLICT (id) DO NOTHING;

INSERT INTO bb_meta(k, v) VALUES
('version', '0'),
('proposals', '{}'::jsonb),
('decision', '{}'::jsonb),
('tick_history', '[]'::jsonb),
('active_paths', '{}'::jsonb)
ON CONFLICT (k) DO NOTHING;

INSERT INTO events(ts_ms, kind, message, data)
VALUES (EXTRACT(EPOCH FROM NOW())::bigint * 1000, 'info', 'System initialized (DB-backed blackboard).', '{}'::jsonb);
