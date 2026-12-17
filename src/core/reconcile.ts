import type { PathKey, RemoteEntry, Revision, Sha256 } from '../shared/protocol.js';

export interface BaseEntry {
  revision: Revision;
  hash: Sha256 | null;
  mtime: number;
  size: number;
}

export interface LocalEntry {
  hash: Sha256;
  mtime: number;
  size: number;
}

export type Action =
  | { kind: 'push'; path: PathKey; baseRevision: Revision; hash: Sha256 }
  | { kind: 'pushDelete'; path: PathKey; baseRevision: Revision }
  | { kind: 'pull'; path: PathKey; remote: RemoteEntry }
  | { kind: 'deleteLocal'; path: PathKey; remote: RemoteEntry; expectedHash: Sha256 }
  | { kind: 'conflict'; path: PathKey; remote: RemoteEntry; localHash: Sha256 }
  | { kind: 'adopt'; path: PathKey; remote: RemoteEntry };

function reconcilePath(
  path: PathKey,
  b: BaseEntry | undefined,
  l: LocalEntry | undefined,
  r: RemoteEntry | undefined,
): Action | undefined {
  const localHash = l?.hash ?? null;
  const baseHash = b?.hash ?? null;
  const localChanged = localHash !== baseHash;
  const changedRemote =
    r !== undefined && (b === undefined || r.revision !== b.revision) ? r : undefined;
  const remoteHash = changedRemote !== undefined ? changedRemote.hash : baseHash;

  // Rule 1: neither changed
  if (!localChanged && changedRemote === undefined) {
    return undefined;
  }

  // Rule 2: local only
  if (changedRemote === undefined) {
    if (localHash !== null) {
      return { kind: 'push', path, baseRevision: b?.revision ?? 0, hash: localHash };
    }
    if (b === undefined) {
      throw new Error(`Unreachable: local deletion without base for ${path}`);
    }
    return { kind: 'pushDelete', path, baseRevision: b.revision };
  }

  // Remote changed from here on.
  if (localHash === remoteHash) {
    return { kind: 'adopt', path, remote: changedRemote };
  }

  // Rule 3: remote only
  if (!localChanged) {
    if (remoteHash !== null) {
      return { kind: 'pull', path, remote: changedRemote };
    }
    if (localHash === null) {
      throw new Error(`Unreachable: remote tombstone with null localHash for ${path}`);
    }
    return { kind: 'deleteLocal', path, remote: changedRemote, expectedHash: localHash };
  }

  // Rule 4: both changed (hashes differ)
  if (localHash !== null && remoteHash !== null) {
    return { kind: 'conflict', path, remote: changedRemote, localHash };
  }
  if (localHash !== null) {
    return { kind: 'push', path, baseRevision: changedRemote.revision, hash: localHash };
  }
  return { kind: 'pull', path, remote: changedRemote };
}

/** Compute deterministic sync actions across base, local, and remote change entries. */
export function reconcile(
  base: ReadonlyMap<PathKey, BaseEntry>,
  local: ReadonlyMap<PathKey, LocalEntry>,
  remote: ReadonlyMap<PathKey, RemoteEntry>,
): Action[] {
  const paths = new Set<PathKey>();
  for (const path of base.keys()) paths.add(path);
  for (const path of local.keys()) paths.add(path);
  for (const path of remote.keys()) paths.add(path);

  const sortedPaths = Array.from(paths).sort();
  const actions: Action[] = [];
  for (const path of sortedPaths) {
    const action = reconcilePath(path, base.get(path), local.get(path), remote.get(path));
    if (action !== undefined) {
      actions.push(action);
    }
  }
  return actions;
}
