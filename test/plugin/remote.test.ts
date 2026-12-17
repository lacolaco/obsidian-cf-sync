import { describe, expect, it } from 'vitest';
import { UnauthorizedError } from '../../src/plugin/ports.js';
import { HttpRemote, type HttpRequest, type HttpResponse } from '../../src/plugin/remote.js';
import { MAX_COMMIT_OPS, type CommitOp, type PathKey, type Sha256 } from '../../src/shared/protocol.js';

function response(status: number, json: unknown, contentType = 'application/json'): HttpResponse {
  const text = JSON.stringify(json);
  return {
    status,
    headers: { 'Content-Type': contentType },
    arrayBuffer: new TextEncoder().encode(text).buffer as ArrayBuffer,
    json,
    text,
  };
}

function setup(answer: (request: HttpRequest) => HttpResponse) {
  const requests: HttpRequest[] = [];
  let unauthorizedCalls = 0;
  const remote = new HttpRemote({
    serverUrl: () => 'https://sync.example.com/',
    tokenSource: {
      headers: () => ({ 'cf-access-token': 'jwt-1' }),
      onUnauthorized: () => {
        unauthorizedCalls++;
      },
    },
    requestUrl: async (request) => {
      requests.push(request);
      return answer(request);
    },
  });
  return { remote, requests, unauthorizedCalls: () => unauthorizedCalls };
}

const op = (i: number): CommitOp => ({ path: `n/${i}.md` as PathKey, baseRevision: 0, hash: null });

describe('HttpRemote', () => {
  it('sends the Access token header to the /api/v1 routes without throwing on status', async () => {
    const { remote, requests } = setup(() => response(200, { entries: [], cursor: 7, hasMore: false }));
    expect(await remote.changes(7, 500)).toEqual({ entries: [], cursor: 7, hasMore: false });
    expect(requests).toEqual([
      {
        url: 'https://sync.example.com/api/v1/changes?since=7&limit=500',
        method: 'GET',
        headers: { 'cf-access-token': 'jwt-1' },
        throw: false,
      },
    ]);
  });

  it.each([
    ['401', response(401, {})],
    ['403', response(403, {})],
    ['a redirect to the Access login', response(302, {})],
    ['the Access login page after a redirect', response(200, '<html>', 'text/html; charset=utf-8')],
  ])('reports %s as unauthorized and aborts', async (_, answer) => {
    const { remote, unauthorizedCalls } = setup(() => answer);
    await expect(remote.getBlob('ab' as Sha256)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(unauthorizedCalls()).toBe(1);
  });

  it(`splits commits at ${MAX_COMMIT_OPS} ops and joins the results`, async () => {
    const { remote, requests } = setup((request) => {
      const { ops } = JSON.parse(request.body as string) as { ops: CommitOp[] };
      return response(200, { results: ops.map((o) => ({ path: o.path, ok: true, entry: { ...o } })) });
    });
    const ops = Array.from({ length: MAX_COMMIT_OPS * 2 + 1 }, (_, i) => op(i));
    const outcome = await remote.commit(ops);
    expect(requests.map((r) => (JSON.parse(r.body as string) as { ops: unknown[] }).ops.length)).toEqual([
      MAX_COMMIT_OPS,
      MAX_COMMIT_OPS,
      1,
    ]);
    expect(outcome.kind).toBe('committed');
    expect(outcome.results.map((r) => r.path)).toEqual(ops.map((o) => o.path));
  });

  it('returns the missing blobs of a 409 with the results committed before it', async () => {
    let call = 0;
    const { remote } = setup((request) => {
      const { ops } = JSON.parse(request.body as string) as { ops: CommitOp[] };
      return ++call === 1
        ? response(200, { results: ops.map((o) => ({ path: o.path, ok: true, entry: { ...o } })) })
        : response(409, { missingBlobs: ['ff'] });
    });
    const outcome = await remote.commit(Array.from({ length: MAX_COMMIT_OPS + 1 }, (_, i) => op(i)));
    expect(outcome).toMatchObject({ kind: 'missingBlobs', missingBlobs: ['ff'] });
    expect(outcome.results).toHaveLength(MAX_COMMIT_OPS);
  });
});
