import { describe, expect, it } from 'vitest';
import type { BaseEntry } from '../../src/core/reconcile.js';
import { sha256Hex } from '../../src/plugin/hash.js';
import { AdapterLocalVault } from '../../src/plugin/local-vault.js';
import { LocalChanged, MAX_FILE_SIZE_BYTES, type VaultAdapter } from '../../src/plugin/ports.js';
import type { PathKey } from '../../src/shared/protocol.js';
import { bytes, key, text } from './fakes.js';

/** Disk-like adapter: exact-spelling paths, explicit folders, optional fake sizes. */
class FakeAdapter implements VaultAdapter {
  readonly files = new Map<string, { data: ArrayBuffer; mtime: number; size: number }>();
  readonly folders = new Set<string>();
  reads = 0;

  add(path: string, content: string, options: { mtime?: number; size?: number } = {}): void {
    const data = bytes(content);
    this.files.set(path, { data, mtime: options.mtime ?? 1, size: options.size ?? data.byteLength });
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) this.folders.add(parts.slice(0, i).join('/'));
  }

  async list(folder: string) {
    const child = (path: string) =>
      folder === '' ? !path.includes('/') : path.startsWith(`${folder}/`) && !path.slice(folder.length + 1).includes('/');
    return { files: [...this.files.keys()].filter(child), folders: [...this.folders].filter(child) };
  }

  async stat(path: string) {
    const file = this.files.get(path);
    if (file !== undefined) return { type: 'file' as const, mtime: file.mtime, size: file.size };
    return this.folders.has(path) ? { type: 'folder' as const, mtime: 0, size: 0 } : null;
  }

  async readBinary(path: string) {
    this.reads++;
    return this.files.get(path)!.data;
  }

  async writeBinary(path: string, data: ArrayBuffer) {
    const parent = path.split('/').slice(0, -1).join('/');
    if (parent !== '' && !this.folders.has(parent)) throw new Error(`ENOENT ${parent}`);
    this.files.set(path, { data, mtime: 99, size: data.byteLength });
  }

  async remove(path: string) {
    this.files.delete(path);
  }

  async mkdir(path: string) {
    this.folders.add(path);
  }

  async rename(from: string, to: string) {
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }
}

function vaultOn(adapter: FakeAdapter, syncConfigFolder = false) {
  return new AdapterLocalVault({
    adapter,
    configDir: '.obsidian',
    pluginId: 'cf-sync',
    syncConfigFolder: () => syncConfigFolder,
  });
}

const NFD_FOLDER = 'がぎ'.normalize('NFD');
const NFD_FILE = 'テスト_ぐげご.md'.normalize('NFD');

describe('AdapterLocalVault', () => {
  it('keys NFD disk names by NFC and writes back to the disk spelling', async () => {
    const adapter = new FakeAdapter();
    adapter.add(`${NFD_FOLDER}/${NFD_FILE}`, 'old');
    const vault = vaultOn(adapter);
    const scan = await vault.scan(new Map());
    const nfcKey = key(`がぎ/テスト_ぐげご.md`);
    expect([...scan.entries.keys()]).toEqual([nfcKey]);
    expect(text(await vault.read(nfcKey))).toBe('old');

    await vault.write(nfcKey, bytes('new'), await sha256Hex(bytes('old')));
    await vault.write(key('がぎ/added.md'), bytes('added'), null);
    expect([...adapter.files.keys()].sort()).toEqual([`${NFD_FOLDER}/added.md`, `${NFD_FOLDER}/${NFD_FILE}`].sort());
    expect(text(adapter.files.get(`${NFD_FOLDER}/${NFD_FILE}`)!.data)).toBe('new');
  });

  it('excludes its own folder, .trash and files over 25 MB, and the config folder unless enabled', async () => {
    const adapter = new FakeAdapter();
    adapter.add('note.md', 'n');
    adapter.add('.obsidian/app.json', '{}');
    adapter.add('.obsidian/plugins/cf-sync/data.json', '{"token":"x"}');
    adapter.add('.obsidian/plugins/cf-sync/sync-state.json', '{}');
    adapter.add('.trash/old.md', 'gone');
    adapter.add('big.pdf', 'x', { size: MAX_FILE_SIZE_BYTES + 1 });

    const without = await vaultOn(adapter).scan(new Map());
    expect([...without.entries.keys()]).toEqual([key('note.md')]);
    expect(without.tooLarge).toEqual([key('big.pdf')]);

    const withConfig = vaultOn(adapter, true);
    expect([...(await withConfig.scan(new Map())).entries.keys()].sort()).toEqual([
      key('.obsidian/app.json'),
      key('note.md'),
    ]);
    expect(withConfig.isExcluded(key('.obsidian/plugins/cf-sync/data.json'))).toBe(true);
    expect(vaultOn(adapter).isExcluded(key('.obsidian/app.json'))).toBe(true);
  });

  it('reuses the base hash when mtime and size match and re-hashes otherwise', async () => {
    const adapter = new FakeAdapter();
    adapter.add('same.md', 'same', { mtime: 5 });
    adapter.add('touched.md', 'touched', { mtime: 6 });
    const cachedHash = 'cached' as BaseEntry['hash'];
    const base = new Map<PathKey, BaseEntry>([
      [key('same.md'), { revision: 1, hash: cachedHash, mtime: 5, size: 4 }],
      [key('touched.md'), { revision: 2, hash: cachedHash, mtime: 1, size: 7 }],
    ]);
    const scan = await vaultOn(adapter).scan(base);
    expect(adapter.reads).toBe(1);
    expect(scan.entries.get(key('same.md'))?.hash).toBe(cachedHash);
    expect(scan.entries.get(key('touched.md'))?.hash).toBe(await sha256Hex(bytes('touched')));
  });

  it('throws LocalChanged when the file no longer has the expected hash', async () => {
    const adapter = new FakeAdapter();
    adapter.add('doc.md', 'edited by the user');
    const vault = vaultOn(adapter);
    await vault.scan(new Map());
    const planned = await sha256Hex(bytes('what the plan saw'));
    await expect(vault.write(key('doc.md'), bytes('remote'), planned)).rejects.toBeInstanceOf(LocalChanged);
    await expect(vault.remove(key('doc.md'), planned)).rejects.toBeInstanceOf(LocalChanged);
    await expect(vault.write(key('doc.md'), bytes('remote'), null)).rejects.toBeInstanceOf(LocalChanged);
    expect(text(adapter.files.get('doc.md')!.data)).toBe('edited by the user');
  });

  it('reports paths that differ only in case and leaves them out', async () => {
    const adapter = new FakeAdapter();
    adapter.add('Note.md', 'a');
    adapter.add('note.md', 'b');
    adapter.add('other.md', 'c');
    const scan = await vaultOn(adapter).scan(new Map());
    expect(scan.collisions).toEqual([[key('Note.md'), key('note.md')]]);
    expect([...scan.entries.keys()]).toEqual([key('other.md')]);
  });

  it('reports a listed file that is gone at stat time as vanished, not as a local deletion', async () => {
    const adapter = new FakeAdapter();
    adapter.add('a.md', 'a');
    adapter.add('b.md', 'b');
    const list = adapter.list.bind(adapter);
    adapter.list = async (folder) => {
      const listed = await list(folder);
      adapter.files.delete('b.md');
      return listed;
    };
    const scan = await vaultOn(adapter).scan(new Map());
    expect([...scan.entries.keys()]).toEqual([key('a.md')]);
    expect(scan.vanished).toEqual([key('b.md')]);
  });

  it('creates missing parent folders before writing', async () => {
    const adapter = new FakeAdapter();
    const vault = vaultOn(adapter);
    await vault.write(key('a/b/c.md'), bytes('deep'), null);
    expect(text(adapter.files.get('a/b/c.md')!.data)).toBe('deep');
  });
});
