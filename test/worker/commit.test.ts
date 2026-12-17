import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_COMMIT_OPS,
  type ChangesPage,
  type CommitResponse,
  type MissingBlobsResponse,
} from '../../src/shared/protocol.js';
import { toPathKey } from '../../src/core/path.js';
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

describe('POST /api/v1/commit', () => {
  it('creates, updates, and deletes (tombstone with size 0) via per-op CAS', async () => {
    const v1 = await uploadBlob(harness, 'hello');
    const v2 = await uploadBlob(harness, 'hello world!');

    const createRes = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [{ path: 'notes/a.md', baseRevision: 0, hash: v1.hash }],
      }),
    });
    expect(createRes.status).toBe(200);
    expect(createRes.headers.get('content-type')).toBe('application/json');
    expect((await createRes.json()) as CommitResponse).toEqual({
      results: [
        {
          path: toPathKey('notes/a.md'),
          ok: true,
          entry: { path: toPathKey('notes/a.md'), revision: 1, hash: v1.hash, size: v1.size },
        },
      ],
    });

    const updateRes = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [{ path: 'notes/a.md', baseRevision: 1, hash: v2.hash }],
      }),
    });
    expect(updateRes.status).toBe(200);
    expect((await updateRes.json()) as CommitResponse).toEqual({
      results: [
        {
          path: toPathKey('notes/a.md'),
          ok: true,
          entry: { path: toPathKey('notes/a.md'), revision: 2, hash: v2.hash, size: v2.size },
        },
      ],
    });

    const deleteRes = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [{ path: 'notes/a.md', baseRevision: 2, hash: null }],
      }),
    });
    expect(deleteRes.status).toBe(200);
    expect((await deleteRes.json()) as CommitResponse).toEqual({
      results: [
        {
          path: toPathKey('notes/a.md'),
          ok: true,
          entry: { path: toPathKey('notes/a.md'), revision: 3, hash: null, size: 0 },
        },
      ],
    });

    // Re-create over tombstone requires the tombstone's revision as baseRevision
    const staleRecreate = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [{ path: 'notes/a.md', baseRevision: 0, hash: v1.hash }],
      }),
    });
    expect(staleRecreate.status).toBe(200);
    expect((await staleRecreate.json()) as CommitResponse).toEqual({
      results: [
        {
          path: toPathKey('notes/a.md'),
          ok: false,
          current: { path: toPathKey('notes/a.md'), revision: 3, hash: null, size: 0 },
        },
      ],
    });

    const recreateRes = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [{ path: 'notes/a.md', baseRevision: 3, hash: v1.hash }],
      }),
    });
    expect(recreateRes.status).toBe(200);
    expect((await recreateRes.json()) as CommitResponse).toEqual({
      results: [
        {
          path: toPathKey('notes/a.md'),
          ok: true,
          entry: { path: toPathKey('notes/a.md'), revision: 5, hash: v1.hash, size: v1.size },
        },
      ],
    });
  });

  it('returns ok:false with current entry when baseRevision is stale and allows mixed batch outcomes', async () => {
    const a1 = await uploadBlob(harness, 'a1');
    const a2 = await uploadBlob(harness, 'a2');
    const b1 = await uploadBlob(harness, 'b1');
    const c1 = await uploadBlob(harness, 'c1');

    // Seed a.md at rev 1, b.md at rev 2
    await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [
          { path: 'a.md', baseRevision: 0, hash: a1.hash },
          { path: 'b.md', baseRevision: 0, hash: b1.hash },
        ],
      }),
    });

    // Mixed batch:
    // 1. a.md with stale baseRevision=0 -> ok: false, current at rev 1
    // 2. b.md delete with valid baseRevision=2 -> ok: true
    // 3. c.md create with baseRevision=0 -> ok: true
    const mixedRes = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [
          { path: 'a.md', baseRevision: 0, hash: a2.hash },
          { path: 'b.md', baseRevision: 2, hash: null },
          { path: 'c.md', baseRevision: 0, hash: c1.hash },
        ],
      }),
    });
    expect(mixedRes.status).toBe(200);
    const body = (await mixedRes.json()) as CommitResponse;
    expect(body.results).toEqual([
      {
        path: toPathKey('a.md'),
        ok: false,
        current: { path: toPathKey('a.md'), revision: 1, hash: a1.hash, size: a1.size },
      },
      {
        path: toPathKey('b.md'),
        ok: true,
        entry: { path: toPathKey('b.md'), revision: 4, hash: null, size: 0 },
      },
      {
        path: toPathKey('c.md'),
        ok: true,
        entry: { path: toPathKey('c.md'), revision: 5, hash: c1.hash, size: c1.size },
      },
    ]);

    const changesRes = await authedRequest(harness, '/api/v1/changes?since=0');
    const changes = (await changesRes.json()) as ChangesPage;
    expect(changes.entries).toEqual([
      { path: 'a.md', revision: 1, hash: a1.hash, size: a1.size },
      { path: 'b.md', revision: 4, hash: null, size: 0 },
      { path: 'c.md', revision: 5, hash: c1.hash, size: c1.size },
    ]);
  });

  it('answers a resent commit after a lost response with ok:false and the already-applied entry', async () => {
    const blob = await uploadBlob(harness, 'retry me');
    const deleteTarget = await uploadBlob(harness, 'to be deleted');
    const post = (ops: unknown[]) =>
      authedRequest(harness, '/api/v1/commit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ops }),
      });

    await post([{ path: 'gone.md', baseRevision: 0, hash: deleteTarget.hash }]);
    const ops = [
      { path: 'retry.md', baseRevision: 0, hash: blob.hash },
      { path: 'gone.md', baseRevision: 1, hash: null },
    ];
    const first = (await (await post(ops)).json()) as CommitResponse;
    const resent = (await (await post(ops)).json()) as CommitResponse;

    const applied = first.results.map((result) => {
      if (!result.ok) throw new Error(`first commit failed for ${result.path}`);
      return result.entry;
    });
    expect(resent.results).toEqual(
      applied.map((entry) => ({ path: entry.path, ok: false, current: entry })),
    );

    const changes = (await (await authedRequest(harness, '/api/v1/changes?since=0')).json()) as ChangesPage;
    expect(changes.entries).toEqual(applied);
  });

  it('returns 409 with missingBlobs and writes nothing to D1 when any blob is absent from R2', async () => {
    const present = await uploadBlob(harness, 'present');
    const missingHash = await sha256Hex('not-in-r2');

    const res = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [
          { path: 'present.md', baseRevision: 0, hash: present.hash },
          { path: 'missing.md', baseRevision: 0, hash: missingHash },
        ],
      }),
    });
    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect((await res.json()) as MissingBlobsResponse).toEqual({
      missingBlobs: [missingHash],
    });

    const changesRes = await authedRequest(harness, '/api/v1/changes?since=0');
    expect(await changesRes.json()).toEqual({ entries: [], cursor: 0, hasMore: false });

    const metaRow = await harness.env.DB.prepare(
      'SELECT latest_revision FROM vault_meta WHERE id = 1',
    ).first<{ latest_revision: number }>();
    expect(metaRow?.latest_revision).toBe(0);
  });

  it('rejects invalid paths (including non-NFC) with 400 and writes nothing to D1', async () => {
    const blob = await uploadBlob(harness, 'data');
    const nfdPath = 'テスト_か\u3099.md';

    for (const badPath of ['', '/a.md', 'a.md/', 'a/../b.md', 'a\\b.md', '.', nfdPath]) {
      const res = await authedRequest(harness, '/api/v1/commit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ops: [{ path: badPath, baseRevision: 0, hash: blob.hash }],
        }),
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('content-type')).toBe('application/json');
    }

    const changesRes = await authedRequest(harness, '/api/v1/changes?since=0');
    expect(await changesRes.json()).toEqual({ entries: [], cursor: 0, hasMore: false });
  });

  it('rejects duplicate paths within a single commit with 400', async () => {
    const blob = await uploadBlob(harness, 'data');
    const res = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [
          { path: 'dup.md', baseRevision: 0, hash: blob.hash },
          { path: 'dup.md', baseRevision: 0, hash: null },
        ],
      }),
    });
    expect(res.status).toBe(400);
  });

  it('rejects malformed payloads, invalid baseRevision, invalid hash, and > MAX_COMMIT_OPS with 400', async () => {
    const blob = await uploadBlob(harness, 'data');

    const malformed = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    });
    expect(malformed.status).toBe(400);

    for (const payload of [
      { ops: 'not-an-array' },
      { ops: [{ path: 'a.md', baseRevision: -1, hash: blob.hash }] },
      { ops: [{ path: 'a.md', baseRevision: 1.5, hash: blob.hash }] },
      { ops: [{ path: 'a.md', baseRevision: 0, hash: 'not-sha256' }] },
      {
        ops: Array.from({ length: MAX_COMMIT_OPS + 1 }, (_, i) => ({
          path: `file-${i}.md`,
          baseRevision: 0,
          hash: blob.hash,
        })),
      },
    ]) {
      const res = await authedRequest(harness, '/api/v1/commit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    }
  });

  it('accepts an empty ops array and up to MAX_COMMIT_OPS ops sharing a blob', async () => {
    const emptyRes = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops: [] }),
    });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ results: [] });

    const shared = await uploadBlob(harness, 'shared-content');
    expect(MAX_COMMIT_OPS).toBe(100);
    const maxOps = Array.from({ length: MAX_COMMIT_OPS }, (_, i) => ({
      path: `batch-${i}.md`,
      baseRevision: 0,
      hash: shared.hash,
    }));
    const batchRes = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops: maxOps }),
    });
    expect(batchRes.status).toBe(200);
    const body = (await batchRes.json()) as CommitResponse;
    expect(body.results).toHaveLength(MAX_COMMIT_OPS);
    expect(body.results.every((r) => r.ok)).toBe(true);
  });

  it('accepts 100 ops with 100 distinct blob hashes in one commit', async () => {
    const ops = await Promise.all(
      Array.from({ length: 100 }, async (_, i) => {
        const uploaded = await uploadBlob(harness, `distinct-${i}`);
        return { path: `distinct-${i}.md`, baseRevision: 0, hash: uploaded.hash };
      }),
    );

    const res = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CommitResponse;
    expect(body.results).toHaveLength(100);
    expect(body.results.every((r) => r.ok)).toBe(true);
  });

  it('returns 409 when a blob is at or older than G/2, and succeeds after re-PUT', async () => {
    harness.env.GC_GRACE_DAYS = '10'; // G = 10 days, G/2 = 5 days
    const halfGraceMs = 5 * DAY_MS;

    currentTime = 1_000_000_000;
    const blob = await uploadBlob(harness, 'aging-blob');

    // Exactly at now - G/2 (uploaded_at <= now - G/2) -> 409 missingBlobs
    currentTime = 1_000_000_000 + halfGraceMs;
    const expiredRes = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [{ path: 'stale.md', baseRevision: 0, hash: blob.hash }],
      }),
    });
    expect(expiredRes.status).toBe(409);
    expect((await expiredRes.json()) as MissingBlobsResponse).toEqual({
      missingBlobs: [blob.hash],
    });

    const changesRes = await authedRequest(harness, '/api/v1/changes?since=0');
    expect(await changesRes.json()).toEqual({ entries: [], cursor: 0, hasMore: false });

    // Re-PUT refreshes uploaded_at so commit succeeds
    const reuploaded = await uploadBlob(harness, 'aging-blob');
    expect(reuploaded.hash).toBe(blob.hash);

    // Advance to 1ms before G/2 boundary -> still valid (uploaded_at > now - G/2)
    currentTime += halfGraceMs - 1;
    const okRes = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [{ path: 'stale.md', baseRevision: 0, hash: blob.hash }],
      }),
    });
    expect(okRes.status).toBe(200);
    const commitBody = (await okRes.json()) as CommitResponse;
    expect(commitBody).toEqual({
      results: [
        {
          path: toPathKey('stale.md'),
          ok: true,
          entry: {
            path: toPathKey('stale.md'),
            revision: 1,
            hash: blob.hash,
            size: blob.size,
          },
        },
      ],
    });
  });

  it('reads file size from the D1 blob registry', async () => {
    const hash = await sha256Hex('registry-sized');
    // Register directly in D1 without placing an object in R2 to prove precheck uses the registry.
    await harness.env.DB.prepare('INSERT INTO blobs (hash, size, uploaded_at) VALUES (?1, ?2, ?3)')
      .bind(hash, 4321, currentTime)
      .run();

    const res = await authedRequest(harness, '/api/v1/commit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [{ path: 'from-registry.md', baseRevision: 0, hash }],
      }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as CommitResponse).toEqual({
      results: [
        {
          path: toPathKey('from-registry.md'),
          ok: true,
          entry: {
            path: toPathKey('from-registry.md'),
            revision: 1,
            hash,
            size: 4321,
          },
        },
      ],
    });
  });

  it('throws when GC_GRACE_DAYS is invalid on commit', async () => {
    harness.env.GC_GRACE_DAYS = '0';
    await expect(
      authedRequest(harness, '/api/v1/commit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ops: [] }),
      }),
    ).rejects.toThrow();
  });
});
