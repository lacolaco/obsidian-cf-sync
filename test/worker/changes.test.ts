import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChangesPage, CommitOp } from '../../src/shared/protocol.js';
import { toPathKey } from '../../src/core/path.js';
import {
  authedRequest,
  createWorkerHarness,
  uploadBlob,
  type WorkerHarness,
} from './helpers.js';

let harness: WorkerHarness;

beforeAll(async () => {
  harness = await createWorkerHarness();
});

beforeEach(async () => {
  await harness.reset();
});

afterAll(async () => {
  await harness.dispose();
});

async function commitOpsViaApi(ops: CommitOp[]): Promise<void> {
  const res = await authedRequest(harness, '/api/v1/commit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ops }),
  });
  expect(res.status).toBe(200);
}

describe('GET /api/v1/changes', () => {
  it('returns an empty page with cursor equal to since when no newer changes exist', async () => {
    const res0 = await authedRequest(harness, '/api/v1/changes?since=0');
    expect(res0.status).toBe(200);
    expect(res0.headers.get('content-type')).toBe('application/json');
    expect(await res0.json()).toEqual({ entries: [], cursor: 0, hasMore: false });

    const res10 = await authedRequest(harness, '/api/v1/changes?since=10');
    expect(res10.status).toBe(200);
    expect(await res10.json()).toEqual({ entries: [], cursor: 10, hasMore: false });
  });

  it('rejects invalid since and limit parameters with 400', async () => {
    for (const path of [
      '/api/v1/changes',
      '/api/v1/changes?since=',
      '/api/v1/changes?since=-1',
      '/api/v1/changes?since=abc',
      '/api/v1/changes?since=1.5',
      '/api/v1/changes?since=0&limit=abc',
      '/api/v1/changes?since=0&limit=1.5',
      '/api/v1/changes?since=0&limit=',
    ]) {
      const res = await authedRequest(harness, path);
      expect(res.status).toBe(400);
      expect(res.headers.get('content-type')).toBe('application/json');
    }
  });

  it('clamps limit below 1 to 1 and above 1000 to 1000', async () => {
    const b1 = await uploadBlob(harness, 'one');
    const b2 = await uploadBlob(harness, 'two');
    await commitOpsViaApi([
      { path: toPathKey('a.md'), baseRevision: 0, hash: b1.hash },
      { path: toPathKey('b.md'), baseRevision: 0, hash: b2.hash },
    ]);

    const resLow = await authedRequest(harness, '/api/v1/changes?since=0&limit=0');
    expect(resLow.status).toBe(200);
    const lowPage = (await resLow.json()) as ChangesPage;
    expect(lowPage.entries).toHaveLength(1);
    expect(lowPage.cursor).toBe(1);
    expect(lowPage.hasMore).toBe(true);

    const resHigh = await authedRequest(harness, '/api/v1/changes?since=0&limit=5000');
    expect(resHigh.status).toBe(200);
    const highPage = (await resHigh.json()) as ChangesPage;
    expect(highPage.entries).toHaveLength(2);
    expect(highPage.cursor).toBe(2);
    expect(highPage.hasMore).toBe(false);
  });

  it('pages across several pages including tombstones and does not skip concurrent commits', async () => {
    const b1 = await uploadBlob(harness, 'alpha');
    const b2 = await uploadBlob(harness, 'beta');
    const b3 = await uploadBlob(harness, 'gamma');
    const b4 = await uploadBlob(harness, 'delta');
    const b1v2 = await uploadBlob(harness, 'alpha-v2');

    // Initial 3 files: rev 1 (a.md), rev 2 (b.md), rev 3 (c.md)
    await commitOpsViaApi([
      { path: toPathKey('a.md'), baseRevision: 0, hash: b1.hash },
      { path: toPathKey('b.md'), baseRevision: 0, hash: b2.hash },
      { path: toPathKey('c.md'), baseRevision: 0, hash: b3.hash },
    ]);
    // Delete b.md -> rev 4 tombstone
    await commitOpsViaApi([{ path: toPathKey('b.md'), baseRevision: 2, hash: null }]);

    // Page 1 (limit=2): gets a.md@1, c.md@3 (note: b.md was updated to rev 4!)
    const page1Res = await authedRequest(harness, '/api/v1/changes?since=0&limit=2');
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as ChangesPage;
    expect(page1).toEqual({
      entries: [
        { path: 'a.md', revision: 1, hash: b1.hash, size: b1.size },
        { path: 'c.md', revision: 3, hash: b3.hash, size: b3.size },
      ],
      cursor: 3,
      hasMore: true,
    });

    // Another commit lands between page 1 and page 2: d.md@5 and a.md@6
    await commitOpsViaApi([
      { path: toPathKey('d.md'), baseRevision: 0, hash: b4.hash },
      { path: toPathKey('a.md'), baseRevision: 1, hash: b1v2.hash },
    ]);

    // Page 2 (since=page1.cursor=3, limit=2): must get b.md@4 (tombstone) and d.md@5 without skipping rev 4
    const page2Res = await authedRequest(harness, `/api/v1/changes?since=${page1.cursor}&limit=2`);
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as ChangesPage;
    expect(page2).toEqual({
      entries: [
        { path: 'b.md', revision: 4, hash: null, size: 0 },
        { path: 'd.md', revision: 5, hash: b4.hash, size: b4.size },
      ],
      cursor: 5,
      hasMore: true,
    });

    // Page 3 (since=page2.cursor=5, limit=2): gets a.md@6, hasMore: false
    const page3Res = await authedRequest(harness, `/api/v1/changes?since=${page2.cursor}&limit=2`);
    expect(page3Res.status).toBe(200);
    const page3 = (await page3Res.json()) as ChangesPage;
    expect(page3).toEqual({
      entries: [{ path: 'a.md', revision: 6, hash: b1v2.hash, size: b1v2.size }],
      cursor: 6,
      hasMore: false,
    });
  });
});
