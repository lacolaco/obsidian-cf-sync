-- Content-addressed blob registry for deferred GC and commit precheck
CREATE TABLE blobs (
  hash TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL,
  unreferenced_since INTEGER
);

CREATE INDEX idx_blobs_unreferenced ON blobs(unreferenced_since);
