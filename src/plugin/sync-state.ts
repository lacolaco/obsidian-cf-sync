import { toPathKey } from '../core/path.js';
import type { BaseEntry } from '../core/reconcile.js';
import type { PathKey, Sha256 } from '../shared/protocol.js';
import type { SyncSnapshot, SyncState, VaultAdapter } from './ports.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseBaseEntry(path: string, value: unknown): BaseEntry {
  if (
    !isRecord(value) ||
    !isCount(value['revision']) ||
    !(value['hash'] === null || typeof value['hash'] === 'string') ||
    typeof value['mtime'] !== 'number' ||
    !isCount(value['size'])
  ) {
    throw new Error(`sync-state.json has an invalid base entry for ${path}`);
  }
  return {
    revision: value['revision'],
    hash: value['hash'] as Sha256 | null,
    mtime: value['mtime'],
    size: value['size'],
  };
}

/** `SyncState` in `<configDir>/plugins/<pluginId>/sync-state.json` (design 6.3). */
export class AdapterSyncState implements SyncState {
  private readonly path: string;

  constructor(
    private readonly adapter: VaultAdapter,
    configDir: string,
    pluginId: string,
  ) {
    this.path = `${configDir}/plugins/${pluginId}/sync-state.json`;
  }

  /** A missing or unparsable file (a crash mid-write) starts over from cursor 0; `reconcile` adopts what matches. */
  async load(): Promise<SyncSnapshot> {
    if ((await this.adapter.stat(this.path)) === null) return { cursor: 0, base: new Map() };
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(await this.adapter.readBinary(this.path)));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { cursor: 0, base: new Map() };
    }
    if (!isRecord(parsed) || !isCount(parsed['cursor']) || !isRecord(parsed['base'])) {
      throw new Error('sync-state.json is not a {cursor, base} object');
    }
    const base = new Map<PathKey, BaseEntry>();
    for (const [path, entry] of Object.entries(parsed['base'])) {
      base.set(toPathKey(path), parseBaseEntry(path, entry));
    }
    return { cursor: parsed['cursor'], base };
  }

  async save(snapshot: SyncSnapshot): Promise<void> {
    const base: Record<string, BaseEntry> = {};
    for (const path of [...snapshot.base.keys()].sort()) base[path] = snapshot.base.get(path)!;
    const bytes = new TextEncoder().encode(JSON.stringify({ cursor: snapshot.cursor, base }));
    await this.adapter.writeBinary(this.path, bytes.buffer as ArrayBuffer);
  }
}
