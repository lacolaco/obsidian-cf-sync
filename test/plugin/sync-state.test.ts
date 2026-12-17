import { describe, expect, it } from 'vitest';
import type { VaultAdapter } from '../../src/plugin/ports.js';
import { AdapterSyncState } from '../../src/plugin/sync-state.js';
import { bytes, key } from './fakes.js';

const PATH = '.obsidian/plugins/cf-sync/sync-state.json';

function adapterWith(files: Map<string, ArrayBuffer>): VaultAdapter {
  const unused = async (): Promise<never> => {
    throw new Error('not used');
  };
  return {
    stat: async (path) => (files.has(path) ? { type: 'file', mtime: 1, size: files.get(path)!.byteLength } : null),
    readBinary: async (path) => files.get(path)!,
    writeBinary: async (path, data) => void files.set(path, data),
    list: unused,
    remove: unused,
    mkdir: unused,
    rename: unused,
  };
}

describe('AdapterSyncState', () => {
  it('round-trips the cursor and base', async () => {
    const state = new AdapterSyncState(adapterWith(new Map()), '.obsidian', 'cf-sync');
    expect(await state.load()).toEqual({ cursor: 0, base: new Map() });
    const base = new Map([[key('a.md'), { revision: 3, hash: null, mtime: 0, size: 0 }]]);
    await state.save({ cursor: 3, base });
    expect(await state.load()).toEqual({ cursor: 3, base });
  });

  it('starts over from an empty state when the file is not valid JSON', async () => {
    const files = new Map([[PATH, bytes('{"cursor": 3, "base": {"a.m')]]);
    const state = new AdapterSyncState(adapterWith(files), '.obsidian', 'cf-sync');
    expect(await state.load()).toEqual({ cursor: 0, base: new Map() });
  });
});
