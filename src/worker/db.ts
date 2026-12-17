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
 * and SELECT of the current row for reporting CAS failures.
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
