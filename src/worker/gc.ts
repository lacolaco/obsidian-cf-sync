import { blobKey } from './blobs.js';
import { deleteExpiredUnreferencedBlobs, markUnreferencedBlobs } from './db.js';
import type { Env } from './index.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const POSITIVE_INT_RE = /^\d+$/;
const GC_DELETE_BATCH_SIZE = 1000;
const MAX_GC_DELETE_BATCHES = 10;

export interface GcResult {
  marked: number;
  deleted: number;
}

/** Parse `GC_GRACE_DAYS` as a positive integer and return the grace period in milliseconds. */
export function parseGracePeriodMs(raw: string): number {
  if (typeof raw !== 'string' || !POSITIVE_INT_RE.test(raw)) {
    throw new Error(`Invalid GC_GRACE_DAYS: ${String(raw)}`);
  }
  const days = Number(raw);
  if (!Number.isSafeInteger(days) || days <= 0) {
    throw new Error(`Invalid GC_GRACE_DAYS: ${raw}`);
  }
  const ms = days * MS_PER_DAY;
  if (!Number.isSafeInteger(ms)) {
    throw new Error(`GC_GRACE_DAYS overflow: ${raw}`);
  }
  return ms;
}

/**
 * Mark newly unreferenced blobs and delete expired blobs from D1 then R2.
 */
export async function runGc(env: Env, now: number): Promise<GcResult> {
  const gracePeriodMs = parseGracePeriodMs(env.GC_GRACE_DAYS);
  const cutoff = now - gracePeriodMs;

  // Commits clear `unreferenced_since` on the blobs they reference, so GC only stamps new marks.
  const marked = await markUnreferencedBlobs(env.DB, now);

  let deleted = 0;
  for (let i = 0; i < MAX_GC_DELETE_BATCHES; i++) {
    const hashes = await deleteExpiredUnreferencedBlobs(env.DB, cutoff, GC_DELETE_BATCH_SIZE);
    if (hashes.length > 0) {
      // Delete D1 rows before R2 objects so a failed R2 delete only leaks an unregistered object.
      await env.BLOBS.delete(hashes.map(blobKey));
      deleted += hashes.length;
    }
    if (hashes.length < GC_DELETE_BATCH_SIZE) {
      break;
    }
  }

  return { marked, deleted };
}
