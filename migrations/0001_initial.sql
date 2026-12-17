-- Global revision tracking for the vault
CREATE TABLE vault_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  latest_revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

INSERT INTO vault_meta (id, latest_revision, updated_at) VALUES (1, 0, 0);

-- File metadata including tombstones (hash IS NULL)
CREATE TABLE files (
  path TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  hash TEXT,
  size INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_files_revision ON files(revision);
CREATE INDEX idx_files_hash ON files(hash);
