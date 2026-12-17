import { describe, expect, it } from 'vitest';
import { toPathKey } from '../src/core/path.js';
import { reconcile, type BaseEntry, type LocalEntry } from '../src/core/reconcile.js';
import type { PathKey, RemoteEntry, Sha256 } from '../src/shared/protocol.js';

const sha = (value: string): Sha256 => value as Sha256;
const baseEntry = (revision: number, hash: Sha256 | null): BaseEntry => ({
  revision,
  hash,
  mtime: 1000,
  size: hash === null ? 0 : 10,
});
const localEntry = (hash: Sha256): LocalEntry => ({
  hash,
  mtime: 2000,
  size: 10,
});
const remoteEntry = (path: PathKey, revision: number, hash: Sha256 | null): RemoteEntry => ({
  path,
  revision,
  hash,
  size: hash === null ? 0 : 10,
});

describe('reconcile', () => {
  describe('Rule 1: neither changed', () => {
    it('returns no action when base and local match and path is absent from remote map', () => {
      const p = toPathKey('notes/same.md');
      const h = sha('h1');
      const actions = reconcile(
        new Map([[p, baseEntry(3, h)]]),
        new Map([[p, localEntry(h)]]),
        new Map(),
      );
      expect(actions).toEqual([]);
    });

    it('returns no action when remote entry has the same revision as base', () => {
      const p = toPathKey('notes/same-rev.md');
      const h = sha('h1');
      const actions = reconcile(
        new Map([[p, baseEntry(3, h)]]),
        new Map([[p, localEntry(h)]]),
        new Map([[p, remoteEntry(p, 3, h)]]),
      );
      expect(actions).toEqual([]);
    });

    it('returns no action for base tombstone with local absent and remote absent', () => {
      const p = toPathKey('notes/gone.md');
      const actions = reconcile(new Map([[p, baseEntry(4, null)]]), new Map(), new Map());
      expect(actions).toEqual([]);
    });
  });

  describe('Rule 2: local only', () => {
    it('pushes with baseRevision 0 for a new local file with no base', () => {
      const p = toPathKey('notes/new.md');
      const h = sha('h-new');
      const actions = reconcile(new Map(), new Map([[p, localEntry(h)]]), new Map());
      expect(actions).toEqual([{ kind: 'push', path: p, baseRevision: 0, hash: h }]);
    });

    it('pushes with base revision when existing file is edited locally', () => {
      const p = toPathKey('notes/edited.md');
      const actions = reconcile(
        new Map([[p, baseEntry(5, sha('h1'))]]),
        new Map([[p, localEntry(sha('h2'))]]),
        new Map(),
      );
      expect(actions).toEqual([{ kind: 'push', path: p, baseRevision: 5, hash: sha('h2') }]);
    });

    it('pushes with base tombstone revision when file is recreated locally after known tombstone', () => {
      const p = toPathKey('notes/recreated.md');
      const actions = reconcile(
        new Map([[p, baseEntry(7, null)]]),
        new Map([[p, localEntry(sha('h2'))]]),
        new Map(),
      );
      expect(actions).toEqual([{ kind: 'push', path: p, baseRevision: 7, hash: sha('h2') }]);
    });

    it('pushes delete with base revision when file is deleted locally', () => {
      const p = toPathKey('notes/deleted.md');
      const actions = reconcile(
        new Map([[p, baseEntry(6, sha('h1'))]]),
        new Map(),
        new Map(),
      );
      expect(actions).toEqual([{ kind: 'pushDelete', path: p, baseRevision: 6 }]);
    });
  });

  describe('Rule 3: remote only', () => {
    it('pulls when remote adds or updates a file and local did not change', () => {
      const pNew = toPathKey('notes/remote-new.md');
      const rNew = remoteEntry(pNew, 2, sha('r1'));
      const pUpdated = toPathKey('notes/remote-updated.md');
      const rUpdated = remoteEntry(pUpdated, 8, sha('r2'));

      const actions = reconcile(
        new Map([[pUpdated, baseEntry(3, sha('r1'))]]),
        new Map([[pUpdated, localEntry(sha('r1'))]]),
        new Map([
          [pNew, rNew],
          [pUpdated, rUpdated],
        ]),
      );

      expect(actions).toEqual([
        { kind: 'pull', path: pNew, remote: rNew },
        { kind: 'pull', path: pUpdated, remote: rUpdated },
      ]);
    });

    it('deletes local file with expectedHash when remote turns into tombstone', () => {
      const p = toPathKey('notes/remote-deleted.md');
      const r = remoteEntry(p, 9, null);
      const actions = reconcile(
        new Map([[p, baseEntry(4, sha('h1'))]]),
        new Map([[p, localEntry(sha('h1'))]]),
        new Map([[p, r]]),
      );
      expect(actions).toEqual([
        { kind: 'deleteLocal', path: p, remote: r, expectedHash: sha('h1') },
      ]);
    });

    it('adopts when remote is a tombstone and local has no file (no base)', () => {
      const p = toPathKey('notes/remote-tombstone.md');
      const r = remoteEntry(p, 10, null);
      const actions = reconcile(new Map(), new Map(), new Map([[p, r]]));
      expect(actions).toEqual([{ kind: 'adopt', path: p, remote: r }]);
    });

    it('adopts when remote changed to the hash local already has', () => {
      const p = toPathKey('notes/remote-same-hash.md');
      const h = sha('h1');
      const r = remoteEntry(p, 5, h);
      const actions = reconcile(
        new Map([[p, baseEntry(1, h)]]),
        new Map([[p, localEntry(h)]]),
        new Map([[p, r]]),
      );
      expect(actions).toEqual([{ kind: 'adopt', path: p, remote: r }]);
    });
  });

  describe('Rule 4: both changed', () => {
    it('adopts when both sides changed to identical content hash', () => {
      const p = toPathKey('notes/same-edit.md');
      const r = remoteEntry(p, 11, sha('h-same'));
      const actions = reconcile(
        new Map([[p, baseEntry(3, sha('h-old'))]]),
        new Map([[p, localEntry(sha('h-same'))]]),
        new Map([[p, r]]),
      );
      expect(actions).toEqual([{ kind: 'adopt', path: p, remote: r }]);
    });

    it('adopts when both sides deleted the file', () => {
      const p = toPathKey('notes/both-deleted.md');
      const r = remoteEntry(p, 12, null);
      const actions = reconcile(
        new Map([[p, baseEntry(3, sha('h-old'))]]),
        new Map(),
        new Map([[p, r]]),
      );
      expect(actions).toEqual([{ kind: 'adopt', path: p, remote: r }]);
    });

    it('reports conflict when both sides changed to different non-null hashes', () => {
      const p = toPathKey('notes/conflict.md');
      const r = remoteEntry(p, 13, sha('h-remote'));
      const actions = reconcile(
        new Map([[p, baseEntry(3, sha('h-old'))]]),
        new Map([[p, localEntry(sha('h-local'))]]),
        new Map([[p, r]]),
      );
      expect(actions).toEqual([
        { kind: 'conflict', path: p, remote: r, localHash: sha('h-local') },
      ]);
    });

    it('pushes with remote tombstone revision when edited locally vs deleted remotely', () => {
      const p = toPathKey('notes/edit-vs-delete.md');
      const r = remoteEntry(p, 14, null);
      const actions = reconcile(
        new Map([[p, baseEntry(3, sha('h-old'))]]),
        new Map([[p, localEntry(sha('h-local'))]]),
        new Map([[p, r]]),
      );
      expect(actions).toEqual([
        { kind: 'push', path: p, baseRevision: 14, hash: sha('h-local') },
      ]);
    });

    it('pushes with tombstone revision when device never saw a tombstone (no base, remote tombstone, local file)', () => {
      const p = toPathKey('notes/unseen-tombstone.md');
      const r = remoteEntry(p, 15, null);
      const actions = reconcile(
        new Map(),
        new Map([[p, localEntry(sha('h-local'))]]),
        new Map([[p, r]]),
      );
      expect(actions).toEqual([
        { kind: 'push', path: p, baseRevision: 15, hash: sha('h-local') },
      ]);
    });

    it('pulls when deleted locally vs edited remotely', () => {
      const p = toPathKey('notes/delete-vs-edit.md');
      const r = remoteEntry(p, 16, sha('h-remote'));
      const actions = reconcile(
        new Map([[p, baseEntry(3, sha('h-old'))]]),
        new Map(),
        new Map([[p, r]]),
      );
      expect(actions).toEqual([{ kind: 'pull', path: p, remote: r }]);
    });
  });

  describe('ordering and uniqueness', () => {
    it('outputs at most one action per path sorted in code-unit order', () => {
      const pLower = toPathKey('a.md');
      const pUpperZ = toPathKey('Z.md');
      const pUpperA = toPathKey('A.md');
      const pNested = toPathKey('b/c.md');

      const actions = reconcile(
        new Map(),
        new Map([
          [pLower, localEntry(sha('h1'))],
          [pUpperZ, localEntry(sha('h2'))],
        ]),
        new Map([
          [pNested, remoteEntry(pNested, 2, sha('h3'))],
          [pUpperA, remoteEntry(pUpperA, 1, sha('h4'))],
        ]),
      );

      expect(actions.map((a) => a.path)).toEqual([pUpperA, pUpperZ, pLower, pNested]);
    });
  });
});
