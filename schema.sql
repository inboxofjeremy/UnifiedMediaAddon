PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS source_state (
  source_id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('silo', 'jellyfin')),
  last_success_at TEXT,
  last_attempt_at TEXT,
  last_error TEXT,
  item_count INTEGER NOT NULL DEFAULT 0,
  cursor TEXT,
  refresh_generation INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS source_items (
  source_id TEXT NOT NULL,
  source_item_id TEXT NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('movie', 'series', 'episode')),
  title TEXT NOT NULL,
  year INTEGER,
  release_date TEXT,
  air_date TEXT,
  series_source_item_id TEXT,
  season_number INTEGER,
  episode_number INTEGER,
  imdb_id TEXT,
  tmdb_id TEXT,
  tvdb_id TEXT,
  poster_url TEXT,
  backdrop_url TEXT,
  overview TEXT,
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  generation INTEGER NOT NULL,
  PRIMARY KEY (source_id, source_item_id, generation),
  FOREIGN KEY (source_id) REFERENCES source_state(source_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_source_items_type ON source_items(item_type);
CREATE INDEX IF NOT EXISTS idx_source_items_imdb ON source_items(imdb_id);
CREATE INDEX IF NOT EXISTS idx_source_items_tmdb ON source_items(tmdb_id);
CREATE INDEX IF NOT EXISTS idx_source_items_tvdb ON source_items(tvdb_id);
CREATE INDEX IF NOT EXISTS idx_source_items_title_year ON source_items(title, year);
CREATE INDEX IF NOT EXISTS idx_source_items_series ON source_items(source_id, series_source_item_id);
CREATE INDEX IF NOT EXISTS idx_source_items_generation ON source_items(source_id, generation);

CREATE TABLE IF NOT EXISTS source_config (
  source_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_ciphertext TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS addon_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Composite indexes for the on-demand catalogue and latest-episode sort.
CREATE INDEX IF NOT EXISTS idx_source_items_type_generation
  ON source_items(item_type,generation);
CREATE INDEX IF NOT EXISTS idx_source_items_episode_dates
  ON source_items(source_id,series_source_item_id,item_type,generation,air_date);
CREATE INDEX IF NOT EXISTS idx_source_items_source_type_generation
  ON source_items(source_id,item_type,generation);
