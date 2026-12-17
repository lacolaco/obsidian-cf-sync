import type {
  CommitOp,
  CommitResult,
  PathKey,
  RemoteEntry,
  Revision,
  Sha256,
} from '../shared/protocol.js';

interface FileRow {
  path: string;
  revision: number;
  hash: string | null;
  size: number;
}

interface BlobRow {
  hash: string;
  size: number;
  uploaded_at: number;
}

export interface BlobRecord {
  hash: Sha256;
  size: number;
  uploadedAt: number;
}

export interface ResolvedCommitOp {
  op: CommitOp;
  size: number;
}

function toRemoteEntry(row: FileRow): RemoteEntry {
  return {
    path: row.path as PathKey,
    revision: row.revision,
    hash: row.hash as Sha256 | null,
    size: row.size,
  };
}

/** Query file changes strictly after `since`, ordered by ascending revision. */
export async function listChanges(
  db: D1Database,
  since: Revision,
  limit: number,
): Promise<{ entries: RemoteEntry[]; hasMore: boolean }> {
  const result = await db
    .prepare(
      'SELECT path, revision, hash, size FROM files WHERE revision > ?1 ORDER BY revision ASC LIMIT ?2',
    )
    .bind(since, limit + 1)
    .all<FileRow>();

  const rows = result.results;
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  return {
    entries: pageRows.map(toRemoteEntry),
    hasMore,
  };
}

/**
 * Execute a batch of validated commit operations using per-op CAS in one D1 transaction.
 * Each operation executes 3 statements: increment vault_meta, conditional upsert with RETURNING,
 * and SELECT of the current row for reporting CAS failures. A final statement clears
 * `unreferenced_since` on every blob the commit references, so a blob that is referenced again
 * between GC runs gets a fresh recovery window when it becomes unreferenced later.
 */
export async function commitOps(
  db: D1Database,
  ops: readonly ResolvedCommitOp[],
  now: number,
): Promise<CommitResult[]> {
  if (ops.length === 0) {
    return [];
  }

  const statements: D1PreparedStatement[] = [];
  for (const { op, size } of ops) {
    statements.push(
      db
        .prepare(
          'UPDATE vault_meta SET latest_revision = latest_revision + 1, updated_at = ?1 WHERE id = 1',
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO files (path, revision, hash, size, updated_at)
           VALUES (?2, (SELECT latest_revision FROM vault_meta WHERE id = 1), ?3, ?4, ?1)
           ON CONFLICT (path) DO UPDATE SET
             revision = excluded.revision,
             hash = excluded.hash,
             size = excluded.size,
             updated_at = excluded.updated_at
           WHERE files.revision = ?5
           RETURNING path, revision, hash, size`,
        )
        .bind(now, op.path, op.hash, size, op.baseRevision),
      db
        .prepare('SELECT path, revision, hash, size FROM files WHERE path = ?1')
        .bind(op.path),
    );
  }

  const referencedHashes = [...new Set(ops.flatMap(({ op }) => (op.hash === null ? [] : [op.hash])))];
  if (referencedHashes.length > 0) {
    const placeholders = referencedHashes.map((_, index) => `?${index + 1}`).join(', ');
    statements.push(
      db
        .prepare(
          `UPDATE blobs SET unreferenced_since = NULL
           WHERE unreferenced_since IS NOT NULL AND hash IN (${placeholders})`,
        )
        .bind(...referencedHashes),
    );
  }

  const batchResults = await db.batch<FileRow>(statements);
  const results: CommitResult[] = [];

  for (let i = 0; i < ops.length; i++) {
    const { op } = ops[i]!;
    const returningResult = batchResults[i * 3 + 1];
    const selectResult = batchResults[i * 3 + 2];
    const applied = returningResult?.results[0];

    if (applied !== undefined) {
      results.push({
        path: op.path,
        ok: true,
        entry: toRemoteEntry(applied),
      });
    } else {
      const current = selectResult?.results[0];
      if (current === undefined) {
        throw new Error(`Missing current row after CAS failure for path: ${op.path}`);
      }
      results.push({
        path: op.path,
        ok: false,
        current: toRemoteEntry(current),
      });
    }
  }

  return results;
}

/** Register or refresh a blob in the D1 registry, preserving any existing `unreferenced_since`. */
export async function registerBlob(
  db: D1Database,
  hash: Sha256,
  size: number,
  uploadedAt: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO blobs (hash, size, uploaded_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT (hash) DO UPDATE SET
         size = excluded.size,
         uploaded_at = MAX(blobs.uploaded_at, excluded.uploaded_at)`,
    )
    .bind(hash, size, uploadedAt)
    .run();
}

/** Fetch blob registry records for the given distinct hashes in one query. */
export async function findBlobsByHashes(
  db: D1Database,
  hashes: readonly Sha256[],
): Promise<Map<Sha256, BlobRecord>> {
  const map = new Map<Sha256, BlobRecord>();
  if (hashes.length === 0) {
    return map;
  }

  const placeholders = hashes.map((_, index) => `?${index + 1}`).join(', ');
  const result = await db
    .prepare(`SELECT hash, size, uploaded_at FROM blobs WHERE hash IN (${placeholders})`)
    .bind(...hashes)
    .all<BlobRow>();

  for (const row of result.results) {
    const hash = row.hash as Sha256;
    map.set(hash, {
      hash,
      size: row.size,
      uploadedAt: row.uploaded_at,
    });
  }

  return map;
}

/** Stamp `unreferenced_since` on registry rows that no file references and that have none yet. */
export async function markUnreferencedBlobs(db: D1Database, now: number): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE blobs
       SET unreferenced_since = ?1
       WHERE unreferenced_since IS NULL
         AND NOT EXISTS (SELECT 1 FROM files WHERE files.hash = blobs.hash)`,
    )
    .bind(now)
    .run();
  return result.meta.changes;
}

/** Delete up to `limit` expired unreferenced blobs from the registry and return their hashes. */
export async function deleteExpiredUnreferencedBlobs(
  db: D1Database,
  cutoff: number,
  limit: number,
): Promise<Sha256[]> {
  const result = await db
    .prepare(
      `DELETE FROM blobs
       WHERE hash IN (
         SELECT hash FROM blobs
         WHERE unreferenced_since IS NOT NULL
           AND unreferenced_since <= ?1
           AND uploaded_at <= ?1
           AND NOT EXISTS (SELECT 1 FROM files WHERE files.hash = blobs.hash)
         LIMIT ?2
       )
         AND unreferenced_since IS NOT NULL
         AND unreferenced_since <= ?1
         AND uploaded_at <= ?1
         AND NOT EXISTS (SELECT 1 FROM files WHERE files.hash = blobs.hash)
       RETURNING hash`,
    )
    .bind(cutoff, limit)
    .all<{ hash: string }>();

  return result.results.map((row) => row.hash as Sha256);
}
