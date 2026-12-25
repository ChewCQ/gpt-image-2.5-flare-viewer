CREATE TABLE IF NOT EXISTS history (
  id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  url TEXT NOT NULL,
  prompt TEXT NOT NULL,
  cost_usd REAL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (key_hash, id)
);

CREATE INDEX IF NOT EXISTS idx_history_key_created
  ON history (key_hash, created_at DESC);
