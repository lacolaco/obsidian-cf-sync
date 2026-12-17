import type { BaseEntry, LocalEntry } from '../core/reconcile.js';
import type {
  ChangesPage,
  CommitOp,
  CommitResult,
  PathKey,
  Revision,
  Sha256,
} from '../shared/protocol.js';

/** Files larger than this are never synced (design 7.1). */
export const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024;

/** Thrown when a file on disk changed between planning and a write or remove. */
export class LocalChanged extends Error {
  readonly path: PathKey;

  constructor(path: PathKey, reason: string) {
    super(`${reason}: ${path}`);
    this.name = 'LocalChanged';
    this.path = path;
  }
}

/** Thrown when the server answers the way Cloudflare Access does for a missing or expired token. */
export class UnauthorizedError extends Error {
  constructor(status: number) {
    super(`Unauthorized response from the sync server (status ${status})`);
    this.name = 'UnauthorizedError';
  }
}

/** Thrown when a remote API call fails with an unexpected HTTP status. */
export class RemoteError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(`${message} (status ${status})`);
    this.name = 'RemoteError';
    this.status = status;
  }
}

/** The subset of Obsidian's `DataAdapter` that the plugin uses. */
export interface VaultAdapter {
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
  stat(path: string): Promise<{ type: 'file' | 'folder'; mtime: number; size: number } | null>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(path: string, newPath: string): Promise<void>;
}

export interface LocalScan {
  entries: Map<PathKey, LocalEntry>;
  /** Files over `MAX_FILE_SIZE_BYTES`, left out of `entries`. */
  tooLarge: PathKey[];
  /** Groups of paths equal under `toLowerCase()`, left out of `entries`. */
  collisions: PathKey[][];
  /** Disk names that are not valid `PathKey`s, left out of `entries`. */
  invalidNames: string[];
  /** Listed files that were gone or no longer files when stat ran, left out of `entries`. */
  vanished: PathKey[];
}

export interface FileStamp {
  mtime: number;
  size: number;
}

/** The local vault. The only layer that sees the disk spelling of paths. */
export interface LocalVault {
  /** Whether the path is outside the synced set (plugin dir, `.trash/`, config dir by setting). */
  isExcluded(path: PathKey): boolean;
  /** List and hash synced files, reusing the base hash when mtime and size match. */
  scan(base: ReadonlyMap<PathKey, BaseEntry>): Promise<LocalScan>;
  read(path: PathKey): Promise<ArrayBuffer>;
  /** Write after checking the file still has `expectedHash` (`null`: it must not exist). */
  write(path: PathKey, data: ArrayBuffer, expectedHash: Sha256 | null): Promise<FileStamp>;
  /** Remove after checking the file still has `expectedHash`. */
  remove(path: PathKey, expectedHash: Sha256): Promise<void>;
  rename(from: PathKey, to: PathKey): Promise<void>;
}

export type CommitOutcome =
  | { kind: 'committed'; results: CommitResult[] }
  /** The server lacks these blobs. `results` holds the chunks committed before the 409. */
  | { kind: 'missingBlobs'; results: CommitResult[]; missingBlobs: Sha256[] };

export interface Remote {
  changes(since: Revision, limit: number): Promise<ChangesPage>;
  getBlob(hash: Sha256): Promise<ArrayBuffer>;
  putBlob(hash: Sha256, data: ArrayBuffer): Promise<void>;
  /** Commit in chunks of `MAX_COMMIT_OPS`, stopping at the first 409. */
  commit(ops: readonly CommitOp[]): Promise<CommitOutcome>;
}

export interface SyncSnapshot {
  cursor: Revision;
  base: Map<PathKey, BaseEntry>;
}

export interface SyncState {
  load(): Promise<SyncSnapshot>;
  save(snapshot: SyncSnapshot): Promise<void>;
}

/** Owns the auth token. Only the HTTP `Remote` uses it. */
export interface TokenSource {
  headers(): Record<string, string>;
  onUnauthorized(): void;
}
