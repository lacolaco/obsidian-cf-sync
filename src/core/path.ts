import type { PathKey } from '../shared/protocol.js';

/** Error thrown when a raw path cannot be normalized into a valid PathKey. */
export class InvalidPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPathError';
  }
}

/** Normalize a vault-relative path to NFC and validate its segments. */
export function toPathKey(raw: string): PathKey {
  const normalized = raw.normalize('NFC');
  if (normalized.length === 0) {
    throw new InvalidPathError('Path must not be empty');
  }
  if (normalized.startsWith('/')) {
    throw new InvalidPathError(`Path must not start with '/': ${raw}`);
  }
  if (normalized.endsWith('/')) {
    throw new InvalidPathError(`Path must not end with '/': ${raw}`);
  }
  if (normalized.includes('\\')) {
    throw new InvalidPathError(`Path must not contain '\\': ${raw}`);
  }
  for (const segment of normalized.split('/')) {
    if (segment.length === 0) {
      throw new InvalidPathError(`Path must not contain empty segment: ${raw}`);
    }
    if (segment === '.' || segment === '..') {
      throw new InvalidPathError(`Path must not contain '${segment}' segment: ${raw}`);
    }
  }
  return normalized as PathKey;
}

/** Group paths that collide case-insensitively (2+ distinct PathKeys per lowercase key). */
export function findCaseCollisions(paths: Iterable<PathKey>): PathKey[][] {
  const groups = new Map<string, Set<PathKey>>();
  for (const path of paths) {
    const key = path.toLowerCase();
    let group = groups.get(key);
    if (group === undefined) {
      group = new Set<PathKey>();
      groups.set(key, group);
    }
    group.add(path);
  }

  const collisions: PathKey[][] = [];
  for (const group of groups.values()) {
    if (group.size >= 2) {
      collisions.push(Array.from(group).sort());
    }
  }
  collisions.sort((a, b) => {
    const firstA = a[0] ?? '';
    const firstB = b[0] ?? '';
    return firstA < firstB ? -1 : firstA > firstB ? 1 : 0;
  });
  return collisions;
}
