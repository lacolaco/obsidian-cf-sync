import { conflictName } from '../core/conflict-name.js';
import { findCaseCollisions } from '../core/path.js';
import { reconcile, type Action } from '../core/reconcile.js';
import type { CommitOp, PathKey, RemoteEntry, Revision, Sha256 } from '../shared/protocol.js';
import { sha256Hex } from './hash.js';
import {
  LocalChanged,
  MAX_FILE_SIZE_BYTES,
  UnauthorizedError,
  type LocalVault,
  type Remote,
  type SyncState,
} from './ports.js';

export interface SyncDeps {
  vault: LocalVault;
  remote: Remote;
  state: SyncState;
  now: () => Date;
}

export interface SyncSummary {
  pushed: number;
  pulled: number;
  deletedRemote: number;
  deletedLocal: number;
  conflicts: number;
  adopted: number;
  /** Paths left for the next run because the local file changed mid-run (`LocalChanged`). */
  skipped: PathKey[];
  tooLarge: PathKey[];
  collisions: PathKey[][];
  invalidNames: string[];
  errors: { path: PathKey; message: string }[];
}

const CHANGES_PAGE_SIZE = 500;

/** Run one sync cycle (design 6.5). Throws `UnauthorizedError` and transport failures; per-path failures go to the summary. */
export async function syncOnce(deps: SyncDeps): Promise<SyncSummary> {
  const { vault, remote: server, state } = deps;
  const { cursor: startCursor, base } = await state.load();

  const remote = new Map<PathKey, RemoteEntry>();
  let pageCursor: Revision = startCursor;
  for (;;) {
    const page = await server.changes(pageCursor, CHANGES_PAGE_SIZE);
    for (const entry of page.entries) remote.set(entry.path, entry);
    pageCursor = page.cursor;
    if (!page.hasMore) break;
  }

  const scan = await vault.scan(base);
  const found =
    scan.entries.size + scan.tooLarge.length + scan.collisions.length + scan.vanished.length;
  const known = [...base].filter(([path, entry]) => entry.hash !== null && !vault.isExcluded(path)).length;
  if (found === 0 && known > 0) {
    throw new Error(
      `The vault scan found no files but the last sync knew ${known}; not syncing so they are not deleted remotely`,
    );
  }
  const summary: SyncSummary = {
    pushed: 0,
    pulled: 0,
    deletedRemote: 0,
    deletedLocal: 0,
    conflicts: 0,
    adopted: 0,
    skipped: [...scan.vanished],
    tooLarge: [...scan.tooLarge],
    collisions: [...scan.collisions],
    invalidNames: scan.invalidNames,
    errors: [],
  };

  // Paths this run leaves alone. Remote changes on them stay below the saved cursor.
  const untouched = new Set<PathKey>([...scan.tooLarge, ...scan.collisions.flat(), ...scan.vanished]);
  for (const entry of remote.values()) {
    if (
      entry.hash !== null &&
      entry.size > MAX_FILE_SIZE_BYTES &&
      !vault.isExcluded(entry.path) &&
      !untouched.has(entry.path)
    ) {
      summary.tooLarge.push(entry.path);
      untouched.add(entry.path);
    }
  }
  const liveRemote = [...remote.values()]
    .filter((e) => e.hash !== null && !vault.isExcluded(e.path))
    .map((e) => e.path);
  for (const group of findCaseCollisions(new Set([...scan.entries.keys(), ...liveRemote]))) {
    summary.collisions.push(group);
    for (const path of group) untouched.add(path);
  }

  const inScope = (path: PathKey): boolean => !vault.isExcluded(path) && !untouched.has(path);
  const pick = <V>(map: ReadonlyMap<PathKey, V>): Map<PathKey, V> =>
    new Map([...map].filter(([path]) => inScope(path)));
  const local = pick(scan.entries);

  const checkpoint = (cursor: Revision): Promise<void> => state.save({ cursor, base });

  const fail = (path: PathKey, error: unknown): void => {
    if (error instanceof UnauthorizedError) throw error;
    untouched.add(path);
    if (error instanceof LocalChanged) {
      summary.skipped.push(path);
    } else {
      summary.errors.push({ path, message: error instanceof Error ? error.message : String(error) });
    }
  };

  const setBase = (path: PathKey, entry: RemoteEntry): void => {
    const file = entry.hash === null ? undefined : local.get(path);
    const stamp = file?.hash === entry.hash ? file : { mtime: 0, size: 0 };
    base.set(path, { revision: entry.revision, hash: entry.hash, mtime: stamp.mtime, size: stamp.size });
  };

  const pull = async (path: PathKey, entry: RemoteEntry, expected: Sha256 | null): Promise<void> => {
    const hash = entry.hash!;
    const data = await server.getBlob(hash);
    if ((await sha256Hex(data)) !== hash) throw new Error(`Downloaded blob does not match ${hash}`);
    const stamp = await vault.write(path, data, expected);
    base.set(path, { revision: entry.revision, hash, ...stamp });
  };

  const ops = new Map<PathKey, CommitOp>();

  const apply = async (action: Action): Promise<void> => {
    const { path } = action;
    try {
      switch (action.kind) {
        case 'push':
          ops.set(path, { path, baseRevision: action.baseRevision, hash: action.hash });
          return;
        case 'pushDelete':
          ops.set(path, { path, baseRevision: action.baseRevision, hash: null });
          return;
        case 'pull':
          await pull(path, action.remote, local.get(path)?.hash ?? null);
          summary.pulled++;
          return;
        case 'deleteLocal':
          await vault.remove(path, action.expectedHash);
          setBase(path, action.remote);
          summary.deletedLocal++;
          return;
        case 'conflict': {
          const mine = await vault.read(path);
          if ((await sha256Hex(mine)) !== action.localHash) {
            throw new LocalChanged(path, 'File content changed on disk');
          }
          await vault.write(conflictName(path, deps.now()), mine, null);
          await pull(path, action.remote, action.localHash);
          summary.conflicts++;
          return;
        }
        case 'adopt':
          setBase(path, action.remote);
          summary.adopted++;
          return;
      }
    } catch (error) {
      fail(path, error);
    }
  };

  for (const action of reconcile(pick(base), local, pick(remote))) await apply(action);
  await checkpoint(startCursor);

  // Blobs the server is known to hold; a 409 removes the ones it reports missing.
  const uploaded = new Set<Sha256>();
  for (const entry of [...base.values(), ...remote.values()]) {
    if (entry.hash !== null) uploaded.add(entry.hash);
  }

  // Blobs put during this run. Putting one again is not progress.
  const put = new Set<Sha256>();
  // Rounds go on while each commits an op, puts a blob, or learns of a blob to put (409).
  // A 409 for a blob already put this run, with nothing committed, ends the loop.
  while (ops.size > 0) {
    let progressed = false;
    for (const op of [...ops.values()]) {
      if (op.hash === null || uploaded.has(op.hash)) continue;
      try {
        const data = await vault.read(op.path);
        if ((await sha256Hex(data)) !== op.hash) {
          throw new LocalChanged(op.path, 'File content changed on disk');
        }
        await server.putBlob(op.hash, data);
        uploaded.add(op.hash);
        if (!put.has(op.hash)) progressed = true;
        put.add(op.hash);
      } catch (error) {
        ops.delete(op.path);
        fail(op.path, error);
      }
    }
    if (ops.size === 0) break;

    const outcome = await server.commit([...ops.values()]);
    const conflicted: PathKey[] = [];
    for (const result of outcome.results) {
      ops.delete(result.path);
      if (result.ok) {
        progressed = true;
        setBase(result.path, result.entry);
        if (result.entry.hash === null) summary.deletedRemote++;
        else summary.pushed++;
      } else {
        remote.set(result.path, result.current);
        conflicted.push(result.path);
      }
    }
    // The single conflict path: re-plan each rejected op with the server's current entry.
    for (const path of conflicted) {
      const one = <V>(value: V | undefined): Map<PathKey, V> =>
        value === undefined ? new Map() : new Map([[path, value]]);
      for (const action of reconcile(one(base.get(path)), one(local.get(path)), one(remote.get(path)))) {
        await apply(action);
      }
    }
    if (outcome.kind === 'missingBlobs') {
      for (const hash of outcome.missingBlobs) {
        uploaded.delete(hash);
        if (!put.has(hash)) progressed = true;
      }
    }
    await checkpoint(startCursor);
    if (!progressed) {
      for (const path of ops.keys()) fail(path, new Error('Commit did not settle; retrying next run'));
      break;
    }
  }

  let cursor = pageCursor;
  for (const path of untouched) {
    const entry = remote.get(path);
    const applied = base.get(path)?.revision === entry?.revision;
    if (entry !== undefined && !applied) cursor = Math.min(cursor, entry.revision - 1);
  }
  await checkpoint(cursor);
  return summary;
}

