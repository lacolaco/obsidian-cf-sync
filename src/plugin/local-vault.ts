import { InvalidPathError, findCaseCollisions, toPathKey } from '../core/path.js';
import type { BaseEntry, LocalEntry } from '../core/reconcile.js';
import type { PathKey, Sha256 } from '../shared/protocol.js';
import { sha256Hex } from './hash.js';
import {
  LocalChanged,
  MAX_FILE_SIZE_BYTES,
  type FileStamp,
  type LocalScan,
  type LocalVault,
  type VaultAdapter,
} from './ports.js';

export interface AdapterLocalVaultOptions {
  adapter: VaultAdapter;
  /** `app.vault.configDir`, normally `.obsidian`. */
  configDir: string;
  pluginId: string;
  syncConfigFolder: () => boolean;
}

function within(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

/** `LocalVault` on Obsidian's vault adapter. Maps NFC `PathKey`s to the spelling found on disk. */
export class AdapterLocalVault implements LocalVault {
  private readonly adapter: VaultAdapter;
  private readonly configDir: string;
  private readonly pluginDir: string;
  private readonly syncConfigFolder: () => boolean;
  /** Disk spelling of every file and folder seen by the last scan or written since. */
  private readonly diskNames = new Map<PathKey, string>();

  constructor(options: AdapterLocalVaultOptions) {
    this.adapter = options.adapter;
    this.configDir = options.configDir.normalize('NFC');
    this.pluginDir = `${this.configDir}/plugins/${options.pluginId}`;
    this.syncConfigFolder = options.syncConfigFolder;
  }

  isExcluded(path: PathKey): boolean {
    return (
      within(path, this.pluginDir) ||
      within(path, '.trash') ||
      (!this.syncConfigFolder() && within(path, this.configDir))
    );
  }

  async scan(base: ReadonlyMap<PathKey, BaseEntry>): Promise<LocalScan> {
    this.diskNames.clear();
    const entries = new Map<PathKey, LocalEntry>();
    const tooLarge: PathKey[] = [];
    const invalidNames: string[] = [];
    const vanished: PathKey[] = [];

    const folders = [''];
    for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
      const listed = await this.adapter.list(folder);
      for (const diskFolder of listed.folders) {
        const key = this.keyOf(diskFolder, invalidNames);
        if (key === undefined || this.isExcluded(key)) continue;
        this.diskNames.set(key, diskFolder);
        folders.push(diskFolder);
      }
      for (const diskFile of listed.files) {
        const key = this.keyOf(diskFile, invalidNames);
        if (key === undefined || this.isExcluded(key)) continue;
        const stat = await this.adapter.stat(diskFile);
        if (stat === null || stat.type !== 'file') {
          vanished.push(key);
          continue;
        }
        if (stat.size > MAX_FILE_SIZE_BYTES) {
          tooLarge.push(key);
          continue;
        }
        this.diskNames.set(key, diskFile);
        const cached = base.get(key);
        const hash =
          cached !== undefined &&
          cached.hash !== null &&
          cached.mtime === stat.mtime &&
          cached.size === stat.size
            ? cached.hash
            : await sha256Hex(await this.adapter.readBinary(diskFile));
        entries.set(key, { hash, mtime: stat.mtime, size: stat.size });
      }
    }

    const collisions = findCaseCollisions(entries.keys());
    for (const group of collisions) {
      for (const path of group) entries.delete(path);
    }
    return {
      entries,
      tooLarge: tooLarge.sort(),
      collisions,
      invalidNames: invalidNames.sort(),
      vanished: vanished.sort(),
    };
  }

  async read(path: PathKey): Promise<ArrayBuffer> {
    return this.adapter.readBinary(this.diskPath(path));
  }

  async write(path: PathKey, data: ArrayBuffer, expectedHash: Sha256 | null): Promise<FileStamp> {
    const diskPath = this.diskPath(path);
    await this.expectHash(path, diskPath, expectedHash);
    await this.makeParents(diskPath);
    await this.adapter.writeBinary(diskPath, data);
    this.diskNames.set(path, diskPath);
    const stat = await this.adapter.stat(diskPath);
    if (stat === null) throw new Error(`File missing right after writing it: ${diskPath}`);
    return { mtime: stat.mtime, size: stat.size };
  }

  async remove(path: PathKey, expectedHash: Sha256): Promise<void> {
    const diskPath = this.diskPath(path);
    await this.expectHash(path, diskPath, expectedHash);
    await this.adapter.remove(diskPath);
    this.diskNames.delete(path);
  }

  async rename(from: PathKey, to: PathKey): Promise<void> {
    const fromDisk = this.diskPath(from);
    const toDisk = this.diskPath(to);
    await this.makeParents(toDisk);
    await this.adapter.rename(fromDisk, toDisk);
    this.diskNames.delete(from);
    this.diskNames.set(to, toDisk);
  }

  private keyOf(diskPath: string, invalidNames: string[]): PathKey | undefined {
    try {
      return toPathKey(diskPath);
    } catch (error) {
      if (!(error instanceof InvalidPathError)) throw error;
      invalidNames.push(diskPath);
      return undefined;
    }
  }

  /** The disk spelling of `path`, or of its deepest known folder followed by the rest as given. */
  private diskPath(path: PathKey): string {
    const known = this.diskNames.get(path);
    if (known !== undefined) return known;
    const segments = path.split('/');
    for (let depth = segments.length - 1; depth > 0; depth--) {
      const folder = this.diskNames.get(segments.slice(0, depth).join('/') as PathKey);
      if (folder !== undefined) return [folder, ...segments.slice(depth)].join('/');
    }
    return path;
  }

  private async expectHash(path: PathKey, diskPath: string, expected: Sha256 | null): Promise<void> {
    const stat = await this.adapter.stat(diskPath);
    if (expected === null) {
      if (stat !== null) throw new LocalChanged(path, 'File appeared on disk');
      return;
    }
    if (stat === null || stat.type !== 'file') {
      throw new LocalChanged(path, 'File disappeared from disk');
    }
    if ((await sha256Hex(await this.adapter.readBinary(diskPath))) !== expected) {
      throw new LocalChanged(path, 'File content changed on disk');
    }
  }

  private async makeParents(diskPath: string): Promise<void> {
    const segments = diskPath.split('/');
    for (let depth = 1; depth < segments.length; depth++) {
      const folder = segments.slice(0, depth).join('/');
      if ((await this.adapter.stat(folder)) === null) await this.adapter.mkdir(folder);
    }
  }
}
