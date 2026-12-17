import { toPathKey } from '../../src/core/path.js';
import type { BaseEntry, LocalEntry } from '../../src/core/reconcile.js';
import { sha256Hex } from '../../src/plugin/hash.js';
import {
  LocalChanged,
  type CommitOutcome,
  type FileStamp,
  type LocalScan,
  type LocalVault,
  type Remote,
  type SyncSnapshot,
  type SyncState,
} from '../../src/plugin/ports.js';
import type {
  ChangesPage,
  CommitOp,
  CommitResult,
  PathKey,
  RemoteEntry,
  Revision,
  Sha256,
} from '../../src/shared/protocol.js';

export const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;
export const text = (data: ArrayBuffer): string => new TextDecoder().decode(data);
export const key = (raw: string): PathKey => toPathKey(raw);

/** In-memory Worker with the same CAS, 409 and paging rules as the real one. */
export class FakeServer {
  readonly files = new Map<PathKey, RemoteEntry>();
  readonly blobs = new Map<Sha256, ArrayBuffer>();
  revision = 0;
  commitRequests = 0;
  /** Apply the next commit but throw instead of answering (lost response). */
  loseNextCommitResponse = false;

  client(): Remote {
    return {
      changes: async (since, limit) => this.changes(since, limit),
      getBlob: async (hash) => {
        const blob = this.blobs.get(hash);
        if (blob === undefined) throw new Error(`404 ${hash}`);
        return blob.slice(0);
      },
      putBlob: async (hash, data) => {
        if ((await sha256Hex(data)) !== hash) throw new Error('400 hash mismatch');
        this.blobs.set(hash, data.slice(0));
      },
      commit: async (ops) => this.commit(ops),
    };
  }

  async put(path: string, content: string): Promise<void> {
    const data = bytes(content);
    const hash = await sha256Hex(data);
    this.blobs.set(hash, data);
    await this.commit([{ path: key(path), baseRevision: this.files.get(key(path))?.revision ?? 0, hash }]);
  }

  async content(path: string): Promise<string | undefined> {
    const hash = this.files.get(key(path))?.hash;
    return hash === undefined || hash === null ? undefined : text(this.blobs.get(hash)!);
  }

  private changes(since: Revision, limit: number): ChangesPage {
    const newer = [...this.files.values()]
      .filter((entry) => entry.revision > since)
      .sort((a, b) => a.revision - b.revision);
    const entries = newer.slice(0, limit);
    return {
      entries,
      cursor: entries.at(-1)?.revision ?? since,
      hasMore: newer.length > limit,
    };
  }

  private commit(ops: readonly CommitOp[]): CommitOutcome {
    this.commitRequests++;
    const missingBlobs = [
      ...new Set(ops.flatMap((op) => (op.hash !== null && !this.blobs.has(op.hash) ? [op.hash] : []))),
    ];
    if (missingBlobs.length > 0) return { kind: 'missingBlobs', results: [], missingBlobs };
    const results: CommitResult[] = ops.map((op) => {
      const current = this.files.get(op.path);
      if ((current?.revision ?? 0) !== op.baseRevision) {
        return { path: op.path, ok: false, current: current! };
      }
      const size = op.hash === null ? 0 : this.blobs.get(op.hash)!.byteLength;
      const entry: RemoteEntry = { path: op.path, revision: ++this.revision, hash: op.hash, size };
      this.files.set(op.path, entry);
      return { path: op.path, ok: true, entry };
    });
    if (this.loseNextCommitResponse) {
      this.loseNextCommitResponse = false;
      throw new Error('connection reset');
    }
    return { kind: 'committed', results };
  }
}

/** In-memory `LocalVault` with a manual clock for mtimes. */
export class FakeVault implements LocalVault {
  readonly files = new Map<PathKey, { data: ArrayBuffer; mtime: number }>();
  private clock = 1;
  /** Called right before a write or remove checks the expected hash (simulates a user edit). */
  beforeChange: ((path: PathKey) => void) | undefined;
  /** Paths the next scans list but find gone when they stat them (a rename or delete racing the scan). */
  readonly vanishing = new Set<PathKey>();

  isExcluded(): boolean {
    return false;
  }

  set(path: string, content: string): void {
    this.files.set(key(path), { data: bytes(content), mtime: this.clock++ });
  }

  get(path: string): string | undefined {
    const file = this.files.get(key(path));
    return file === undefined ? undefined : text(file.data);
  }

  async scan(base: ReadonlyMap<PathKey, BaseEntry>): Promise<LocalScan> {
    const entries = new Map<PathKey, LocalEntry>();
    for (const [path, file] of this.files) {
      if (this.vanishing.has(path)) continue;
      const cached = base.get(path);
      const hash =
        cached?.hash != null && cached.mtime === file.mtime && cached.size === file.data.byteLength
          ? cached.hash
          : await sha256Hex(file.data);
      entries.set(path, { hash, mtime: file.mtime, size: file.data.byteLength });
    }
    return { entries, tooLarge: [], collisions: [], invalidNames: [], vanished: [...this.vanishing].sort() };
  }

  async read(path: PathKey): Promise<ArrayBuffer> {
    return this.files.get(path)!.data.slice(0);
  }

  async write(path: PathKey, data: ArrayBuffer, expectedHash: Sha256 | null): Promise<FileStamp> {
    await this.expect(path, expectedHash);
    const mtime = this.clock++;
    this.files.set(path, { data: data.slice(0), mtime });
    return { mtime, size: data.byteLength };
  }

  async remove(path: PathKey, expectedHash: Sha256): Promise<void> {
    await this.expect(path, expectedHash);
    this.files.delete(path);
  }

  async rename(from: PathKey, to: PathKey): Promise<void> {
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }

  private async expect(path: PathKey, expected: Sha256 | null): Promise<void> {
    this.beforeChange?.(path);
    const file = this.files.get(path);
    const actual = file === undefined ? null : await sha256Hex(file.data);
    if (actual !== expected) throw new LocalChanged(path, 'changed');
  }
}

export class MemoryState implements SyncState {
  snapshot: SyncSnapshot = { cursor: 0, base: new Map() };

  async load(): Promise<SyncSnapshot> {
    return { cursor: this.snapshot.cursor, base: new Map(this.snapshot.base) };
  }

  async save(snapshot: SyncSnapshot): Promise<void> {
    this.snapshot = { cursor: snapshot.cursor, base: new Map(snapshot.base) };
  }
}
