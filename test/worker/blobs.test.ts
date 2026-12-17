import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { authedRequest, createWorkerHarness, sha256Hex, type WorkerHarness } from './helpers.js';

let currentTime = 1_700_000_000_000;
let harness: WorkerHarness;

beforeAll(async () => {
  harness = await createWorkerHarness({ now: () => currentTime });
});

beforeEach(async () => {
  currentTime = 1_700_000_000_000;
  await harness.reset();
});

afterAll(async () => {
  await harness.dispose();
});

describe('/api/v1/blobs/:sha256', () => {
  it('returns 400 when :sha256 is not 64 lowercase hex characters', async () => {
    for (const invalid of ['abc', 'A'.repeat(64), 'g'.repeat(64), '0'.repeat(63)]) {
      const putRes = await authedRequest(harness, `/api/v1/blobs/${invalid}`, {
        method: 'PUT',
        body: 'data',
      });
      expect(putRes.status).toBe(400);
      expect(putRes.headers.get('content-type')).toBe('application/json');

      const getRes = await authedRequest(harness, `/api/v1/blobs/${invalid}`);
      expect(getRes.status).toBe(400);
      expect(getRes.headers.get('content-type')).toBe('application/json');
    }
  });

  it('rejects PUT with 400 when body SHA-256 does not match the path parameter', async () => {
    const expectedHash = await sha256Hex('actual-content');
    const wrongHash = await sha256Hex('other-content');

    const res = await authedRequest(harness, `/api/v1/blobs/${expectedHash}`, {
      method: 'PUT',
      body: 'different-content',
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toBe('application/json');

    // Neither hash should have been stored in R2
    const getExpected = await authedRequest(harness, `/api/v1/blobs/${expectedHash}`);
    expect(getExpected.status).toBe(404);
    const getWrong = await authedRequest(harness, `/api/v1/blobs/${wrongHash}`);
    expect(getWrong.status).toBe(404);
  });

  it('stores and returns binary bytes round-trip and allows idempotent re-PUT', async () => {
    const payload = new Uint8Array([0, 1, 2, 127, 128, 255, 10, 13]);
    const hash = await sha256Hex(payload);

    const put1 = await authedRequest(harness, `/api/v1/blobs/${hash}`, {
      method: 'PUT',
      body: payload,
    });
    expect(put1.status).toBe(200);
    expect(put1.headers.get('content-type')).toBe('application/json');

    // Idempotent re-PUT succeeds
    const put2 = await authedRequest(harness, `/api/v1/blobs/${hash}`, {
      method: 'PUT',
      body: payload,
    });
    expect(put2.status).toBe(200);

    const getRes = await authedRequest(harness, `/api/v1/blobs/${hash}`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('application/octet-stream');
    const received = new Uint8Array(await getRes.arrayBuffer());
    expect(received).toEqual(payload);
  });

  it('supports empty 0-byte blobs', async () => {
    const empty = new Uint8Array(0);
    const hash = await sha256Hex(empty);

    const putRes = await authedRequest(harness, `/api/v1/blobs/${hash}`, {
      method: 'PUT',
      body: empty,
    });
    expect(putRes.status).toBe(200);

    const getRes = await authedRequest(harness, `/api/v1/blobs/${hash}`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(empty);
  });

  it('returns 404 JSON when the blob does not exist', async () => {
    const missingHash = await sha256Hex('never-uploaded');
    const res = await authedRequest(harness, `/api/v1/blobs/${missingHash}`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/json');
  });

  it('registers the blob on PUT and refreshes uploaded_at on re-PUT without clearing unreferenced_since', async () => {
    const content = new TextEncoder().encode('registry-test');
    const hash = await sha256Hex(content);

    currentTime = 1_000_000;
    const put1 = await authedRequest(harness, `/api/v1/blobs/${hash}`, {
      method: 'PUT',
      body: content,
    });
    expect(put1.status).toBe(200);

    const row1 = await harness.env.DB.prepare(
      'SELECT hash, size, uploaded_at, unreferenced_since FROM blobs WHERE hash = ?1',
    )
      .bind(hash)
      .first<{ hash: string; size: number; uploaded_at: number; unreferenced_since: number | null }>();
    expect(row1).toEqual({
      hash,
      size: content.byteLength,
      uploaded_at: 1_000_000,
      unreferenced_since: null,
    });

    await harness.env.DB.prepare('UPDATE blobs SET unreferenced_since = ?1 WHERE hash = ?2')
      .bind(2_000_000, hash)
      .run();

    currentTime = 5_000_000;
    const put2 = await authedRequest(harness, `/api/v1/blobs/${hash}`, {
      method: 'PUT',
      body: content,
    });
    expect(put2.status).toBe(200);

    const row2 = await harness.env.DB.prepare(
      'SELECT hash, size, uploaded_at, unreferenced_since FROM blobs WHERE hash = ?1',
    )
      .bind(hash)
      .first<{ hash: string; size: number; uploaded_at: number; unreferenced_since: number | null }>();
    expect(row2).toEqual({
      hash,
      size: content.byteLength,
      uploaded_at: 5_000_000,
      unreferenced_since: 2_000_000,
    });

    // A slower concurrent PUT that registers after a newer one must not move uploaded_at back.
    currentTime = 4_000_000;
    const put3 = await authedRequest(harness, `/api/v1/blobs/${hash}`, {
      method: 'PUT',
      body: content,
    });
    expect(put3.status).toBe(200);
    const row3 = await harness.env.DB.prepare('SELECT uploaded_at FROM blobs WHERE hash = ?1')
      .bind(hash)
      .first<{ uploaded_at: number }>();
    expect(row3).toEqual({ uploaded_at: 5_000_000 });
  });
});
