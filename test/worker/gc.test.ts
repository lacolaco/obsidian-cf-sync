import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CommitOp, CommitResponse, MissingBlobsResponse } from '../../src/shared/protocol.js';
import { toPathKey } from '../../src/core/path.js';
import { blobKey } from '../../src/worker/blobs.js';
import { runGc } from '../../src/worker/gc.js';
import {
  authedRequest,
  createWorkerHarness,
  sha256Hex,
  uploadBlob,
  type WorkerHarness,
} from './helpers.js';

const DAY_MS = 24 * 60 * 60 * 1000;
let currentTime = 1_700_000_000_000;
let harness: WorkerHarness;

beforeAll(async () => {
  harness = await createWorkerHarness({ now: () => currentTime });
});

beforeEach(async () => {
  currentTime = 1_700_000_000_000;
  harness.env.GC_GRACE_DAYS = '30';
  await harness.reset();
});

afterAll(async () => {
  await harness.dispose();
});

async function commitOpsViaApi(ops: CommitOp[]): Promise<CommitResponse> {
  const res = await authedRequest(harness, '/api/v1/commit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ops }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as CommitResponse;
}

async function getBlobRow(hash: string) {
  return harness.env.DB.prepare(
    'SELECT hash, size, uploaded_at, unreferenced_since FROM blobs WHERE hash = ?1',
  )
    .bind(hash)
    .first<{
      hash: string;
      size: number;
      uploaded_at: number;
      unreferenced_since: number | null;
    }>();
}

describe('Deferred blob GC and scheduled handler', () => {
  it('throws on invalid GC_GRACE_DAYS values', async () => {
    for (const bad of ['', '0', '-1', '1.5', 'abc', '30d']) {
      harness.env.GC_GRACE_DAYS = bad;
      await expect(runGc(harness.env, currentTime)).rejects.toThrow();
    }
  });

  it('never deletes a blob referenced by a file even well past the grace period', async () => {
    const t0 = currentTime;
    const blob = await uploadBlob(harness, 'still-referenced');
    await commitOpsViaApi([{ path: toPathKey('keep.md'), baseRevision: 0, hash: blob.hash }]);

    const result = await runGc(harness.env, t0 + 90 * DAY_MS);
    expect(result).toEqual({ marked: 0, deleted: 0 });
    expect(await getBlobRow(blob.hash)).toEqual({
      hash: blob.hash,
      size: blob.size,
      uploaded_at: t0,
      unreferenced_since: null,
    });
    expect(await harness.env.BLOBS.head(blobKey(blob.hash))).not.toBeNull();
  });

  it('marks unreferenced blobs, keeps them before G, and deletes them from D1 and R2 at G', async () => {
    const t0 = currentTime;
    const graceMs = 30 * DAY_MS;

    const blob = await uploadBlob(harness, 'to-expire');
    await commitOpsViaApi([{ path: toPathKey('temp.md'), baseRevision: 0, hash: blob.hash }]);
    await commitOpsViaApi([{ path: toPathKey('temp.md'), baseRevision: 1, hash: null }]);

    // First GC marks unreferenced_since = tMark (tombstones do not keep blobs referenced)
    const tMark = t0 + DAY_MS;
    expect(await runGc(harness.env, tMark)).toEqual({ marked: 1, deleted: 0 });
    expect(await getBlobRow(blob.hash)).toEqual({
      hash: blob.hash,
      size: blob.size,
      uploaded_at: t0,
      unreferenced_since: tMark,
    });

    // 1ms before unreferenced_since + G -> stays
    expect(await runGc(harness.env, tMark + graceMs - 1)).toEqual({
      marked: 0,
      deleted: 0,
    });
    expect(await getBlobRow(blob.hash)).not.toBeNull();
    expect(await harness.env.BLOBS.head(blobKey(blob.hash))).not.toBeNull();

    // At unreferenced_since + G (and uploaded_at <= now - G) -> deleted from D1 and R2
    expect(await runGc(harness.env, tMark + graceMs)).toEqual({
      marked: 0,
      deleted: 1,
    });
    expect(await getBlobRow(blob.hash)).toBeNull();
    expect(await harness.env.BLOBS.head(blobKey(blob.hash))).toBeNull();
  });

  it('clears unreferenced_since when a commit re-references a blob before expiry', async () => {
    const t0 = currentTime;
    const blob = await uploadBlob(harness, 're-referenced');

    // GC at t0 + 1 day marks the unattached upload as unreferenced
    const tMark = t0 + DAY_MS;
    expect(await runGc(harness.env, tMark)).toEqual({ marked: 1, deleted: 0 });
    expect((await getBlobRow(blob.hash))?.unreferenced_since).toBe(tMark);

    // Commit references it within G/2
    currentTime = t0 + 10 * DAY_MS;
    await commitOpsViaApi([{ path: toPathKey('revived.md'), baseRevision: 0, hash: blob.hash }]);

    // The commit cleared unreferenced_since, so GC well past tMark + G keeps the blob
    expect(await runGc(harness.env, tMark + 40 * DAY_MS)).toEqual({
      marked: 0,
      deleted: 0,
    });
    expect(await getBlobRow(blob.hash)).toEqual({
      hash: blob.hash,
      size: blob.size,
      uploaded_at: t0,
      unreferenced_since: null,
    });
    expect(await harness.env.BLOBS.head(blobKey(blob.hash))).not.toBeNull();
  });

  it('keeps a blob with an old unreferenced_since but a recent uploaded_at', async () => {
    const t0 = currentTime;
    const graceMs = 30 * DAY_MS;
    const blob = await uploadBlob(harness, 'recently-reuploaded');

    const tMark = t0 + DAY_MS;
    expect(await runGc(harness.env, tMark)).toEqual({ marked: 1, deleted: 0 });

    // Re-PUT refreshes uploaded_at without clearing unreferenced_since
    const tReput = t0 + 25 * DAY_MS;
    currentTime = tReput;
    await uploadBlob(harness, 'recently-reuploaded');

    // At tMark + G, unreferenced_since <= now - G holds, but uploaded_at > now - G
    expect(await runGc(harness.env, tMark + graceMs)).toEqual({
      marked: 0,
      deleted: 0,
    });
    expect(await getBlobRow(blob.hash)).toEqual({
      hash: blob.hash,
      size: blob.size,
      uploaded_at: tReput,
      unreferenced_since: tMark,
    });
    expect(await harness.env.BLOBS.head(blobKey(blob.hash))).not.toBeNull();
  });

  it('supports delete-and-recover within the grace window after re-PUT', async () => {
    const t0 = currentTime;
    const blob = await uploadBlob(harness, 'recoverable-note');
    await commitOpsViaApi([{ path: toPathKey('note.md'), baseRevision: 0, hash: blob.hash }]);

    // Delete file at day 2 and mark unreferenced at day 3
    currentTime = t0 + 2 * DAY_MS;
    await commitOpsViaApi([{ path: toPathKey('note.md'), baseRevision: 1, hash: null }]);
    expect(await runGc(harness.env, t0 + 3 * DAY_MS)).toEqual({
      marked: 1,
      deleted: 0,
    });

    // At day 20 (past G/2 = 15d, within G = 30d), commit alone returns 409; re-PUT then commit recovers it
    currentTime = t0 + 20 * DAY_MS;
    const staleCommitRes = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [{ path: toPathKey('note.md'), baseRevision: 2, hash: blob.hash }],
      }),
    });
    expect(staleCommitRes.status).toBe(409);
    expect((await staleCommitRes.json()) as MissingBlobsResponse).toEqual({
      missingBlobs: [blob.hash],
    });

    await uploadBlob(harness, 'recoverable-note');
    await commitOpsViaApi([{ path: toPathKey('note.md'), baseRevision: 2, hash: blob.hash }]);

    // The recovering commit cleared unreferenced_since, so later GC preserves the blob
    expect(await runGc(harness.env, t0 + 35 * DAY_MS)).toEqual({
      marked: 0,
      deleted: 0,
    });
    expect((await getBlobRow(blob.hash))?.unreferenced_since).toBeNull();
    expect(await harness.env.BLOBS.head(blobKey(blob.hash))).not.toBeNull();
  });

  it('restarts the recovery window when a commit re-references a blob between GC runs', async () => {
    const t0 = currentTime;
    const blob = await uploadBlob(harness, 'referenced-again');
    await commitOpsViaApi([{ path: toPathKey('a.md'), baseRevision: 0, hash: blob.hash }]);
    await commitOpsViaApi([{ path: toPathKey('a.md'), baseRevision: 1, hash: null }]);
    await runGc(harness.env, t0 + 1 * DAY_MS);
    expect((await getBlobRow(blob.hash))?.unreferenced_since).toBe(t0 + 1 * DAY_MS);

    // Restored and deleted again on day 10, with no GC run in between.
    currentTime = t0 + 10 * DAY_MS;
    await commitOpsViaApi([{ path: toPathKey('a.md'), baseRevision: 2, hash: blob.hash }]);
    await commitOpsViaApi([{ path: toPathKey('a.md'), baseRevision: 3, hash: null }]);

    const dayAfterOriginalExpiry = await runGc(harness.env, t0 + 31 * DAY_MS);
    expect(dayAfterOriginalExpiry.deleted).toBe(0);
    expect(await harness.env.BLOBS.head(blobKey(blob.hash))).not.toBeNull();

    const afterNewWindow = await runGc(harness.env, t0 + 62 * DAY_MS);
    expect(afterNewWindow.deleted).toBe(1);
    expect(await harness.env.BLOBS.head(blobKey(blob.hash))).toBeNull();
  });

  it('deletes more than 1000 expired blobs across loop iterations and leaves unregistered R2 objects untouched', async () => {
    const t0 = currentTime;
    const totalExpired = 1050;
    const expiredHashes: string[] = [];

    for (let i = 0; i < totalExpired; i++) {
      const hash = i.toString(16).padStart(64, '0');
      expiredHashes.push(hash);
    }

    // Seed R2 objects and D1 registry rows in batches (max 100 D1 bound params per statement)
    for (let offset = 0; offset < totalExpired; offset += 25) {
      const chunk = expiredHashes.slice(offset, offset + 25);
      await Promise.all(chunk.map((hash) => harness.env.BLOBS.put(blobKey(hash as never), 'x')));
      const placeholders = chunk.map((_, idx) => {
        const base = idx * 4;
        return `(?${base + 1}, ?${base + 2}, ?${base + 3}, ?${base + 4})`;
      });
      const params = chunk.flatMap((hash) => [hash, 1, t0, t0]);
      await harness.env.DB.prepare(
        `INSERT INTO blobs (hash, size, uploaded_at, unreferenced_since) VALUES ${placeholders.join(', ')}`,
      )
        .bind(...params)
        .run();
    }

    // Also place an unregistered object in R2 without a registry row
    const orphanHash = await sha256Hex('unregistered-r2-object');
    await harness.env.BLOBS.put(blobKey(orphanHash), 'orphan');

    const result = await runGc(harness.env, t0 + 30 * DAY_MS);
    expect(result).toEqual({ marked: 0, deleted: totalExpired });

    const remainingCount = await harness.env.DB.prepare('SELECT COUNT(*) AS cnt FROM blobs').first<{
      cnt: number;
    }>();
    expect(remainingCount?.cnt).toBe(0);

    expect(await harness.env.BLOBS.head(blobKey(expiredHashes[0] as never))).toBeNull();
    expect(await harness.env.BLOBS.head(blobKey(expiredHashes[1049] as never))).toBeNull();
    expect(await harness.env.BLOBS.head(blobKey(orphanHash))).not.toBeNull();
  });

  it('runs GC from the scheduled handler at the actual run time, not the scheduled time', async () => {
    const t0 = currentTime;
    const blob = await uploadBlob(harness, 'scheduled-gc-target');
    const cron = (scheduledTime: number) =>
      ({ scheduledTime, cron: '0 18 * * *', noRetry() {} }) satisfies ScheduledController;

    // The trigger fires 60 s late; the mark must not predate the actual run.
    currentTime = t0 + DAY_MS + 60_000;
    await harness.worker.scheduled(cron(t0 + DAY_MS), harness.env);
    expect((await getBlobRow(blob.hash))?.unreferenced_since).toBe(t0 + DAY_MS + 60_000);

    currentTime = t0 + 31 * DAY_MS;
    await harness.worker.scheduled(cron(currentTime), harness.env);
    expect(await getBlobRow(blob.hash)).not.toBeNull();

    currentTime = t0 + 31 * DAY_MS + 60_000;
    await harness.worker.scheduled(cron(t0 + 31 * DAY_MS), harness.env);
    expect(await getBlobRow(blob.hash)).toBeNull();
    expect(await harness.env.BLOBS.head(blobKey(blob.hash))).toBeNull();
  });
});
