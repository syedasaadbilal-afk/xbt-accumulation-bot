-- Wick ladder: optional second pot that rests post-only bids below the market.
CREATE TABLE IF NOT EXISTS neoxa_ladder (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_json TEXT NOT NULL DEFAULT '{}',
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0
);
