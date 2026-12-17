import type { PathKey } from '../shared/protocol.js';

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatUtcStamp(now: Date): string {
  const year = String(now.getUTCFullYear()).padStart(4, '0');
  const month = pad2(now.getUTCMonth() + 1);
  const day = pad2(now.getUTCDate());
  const hours = pad2(now.getUTCHours());
  const minutes = pad2(now.getUTCMinutes());
  const seconds = pad2(now.getUTCSeconds());
  return `conflict-${year}${month}${day}-${hours}${minutes}${seconds}`;
}

/** Build a conflict copy PathKey using UTC timestamp before the last segment's extension. */
export function conflictName(p: PathKey, now: Date): PathKey {
  const stamp = formatUtcStamp(now);
  const lastSlash = p.lastIndexOf('/');
  const dir = lastSlash === -1 ? '' : p.slice(0, lastSlash + 1);
  const filename = lastSlash === -1 ? p : p.slice(lastSlash + 1);
  const lastDot = filename.lastIndexOf('.');

  if (lastDot > 0) {
    const stem = filename.slice(0, lastDot);
    const ext = filename.slice(lastDot);
    return `${dir}${stem}.${stamp}${ext}` as PathKey;
  }
  return `${dir}${filename}.${stamp}` as PathKey;
}
