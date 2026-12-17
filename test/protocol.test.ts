import { describe, expect, it } from 'vitest';
import type {
  ChangesPage,
  CommitOp,
  CommitResult,
  PathKey,
  RemoteEntry,
  Revision,
  Sha256,
} from '../src/shared/protocol.js';

describe('protocol types', () => {
  it('supports RemoteEntry, ChangesPage, CommitOp, and CommitResult shapes', () => {
    const path = 'notes/hello.md' as PathKey;
    const hash = 'abc123' as Sha256;
    const revision: Revision = 1;

    const entry: RemoteEntry = { path, revision, hash, size: 42 };
    const tombstone: RemoteEntry = { path, revision: 2, hash: null, size: 0 };
    const page: ChangesPage = { entries: [entry, tombstone], cursor: 2, hasMore: false };
    const op: CommitOp = { path, baseRevision: 1, hash: null };
    const okResult: CommitResult = { path, ok: true, entry: tombstone };
    const failResult: CommitResult = { path, ok: false, current: entry };

    expect(page.entries).toHaveLength(2);
    expect(op.baseRevision).toBe(1);
    expect(okResult.ok).toBe(true);
    expect(failResult.ok).toBe(false);
  });
});
