import { generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  authedRequest,
  createWorkerHarness,
  TEST_KID,
  TEST_POLICY_AUD,
  TEST_TEAM_DOMAIN,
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

describe('Cloudflare Access JWT verification and routing', () => {
  it('accepts a valid token on an API route', async () => {
    const res = await authedRequest(harness, '/api/v1/changes?since=0');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
  });

  it('rejects requests missing Cf-Access-Jwt-Assertion with 401 and no detail leak', async () => {
    const res = await harness.worker.fetch(
      new Request('https://sync.example.com/api/v1/changes?since=0'),
      harness.env,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toBe('application/json');
    const body = (await res.json()) as { error: string };
    expect(body).toEqual({ error: 'Missing Access token' });
  });

  it('rejects a token signed by a different RSA key', async () => {
    const other = await generateKeyPair('RS256');
    const token = await harness.auth.signToken({ signingKey: other.privateKey });

    const res = await harness.worker.fetch(
      new Request('https://sync.example.com/api/v1/changes?since=0', {
        headers: { 'Cf-Access-Jwt-Assertion': token },
      }),
      harness.env,
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid Access token' });
  });

  it('rejects a token with wrong aud', async () => {
    const token = await harness.auth.signToken({ audience: 'other-aud' });

    const res = await harness.worker.fetch(
      new Request('https://sync.example.com/api/v1/changes?since=0', {
        headers: { 'Cf-Access-Jwt-Assertion': token },
      }),
      harness.env,
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid Access token' });
  });

  it('rejects a token with wrong iss', async () => {
    const token = await harness.auth.signToken({ issuer: 'https://other-team.cloudflareaccess.com' });

    const res = await harness.worker.fetch(
      new Request('https://sync.example.com/api/v1/changes?since=0', {
        headers: { 'Cf-Access-Jwt-Assertion': token },
      }),
      harness.env,
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid Access token' });
  });

  it('rejects an expired token', async () => {
    const token = await harness.auth.signToken({ expiresIn: '-10s' });

    const res = await harness.worker.fetch(
      new Request('https://sync.example.com/api/v1/changes?since=0', {
        headers: { 'Cf-Access-Jwt-Assertion': token },
      }),
      harness.env,
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid Access token' });
  });

  it('rejects a token whose nbf is in the future', async () => {
    const futureEpoch = Math.floor(Date.now() / 1000) + 300;
    const token = await harness.auth.signToken({ notBefore: futureEpoch });

    const res = await harness.worker.fetch(
      new Request('https://sync.example.com/api/v1/changes?since=0', {
        headers: { 'Cf-Access-Jwt-Assertion': token },
      }),
      harness.env,
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid Access token' });
  });

  it('rejects a token with missing or unknown kid', async () => {
    const noKidToken = await harness.auth.signToken({ kid: null });
    const unknownKidToken = await harness.auth.signToken({ kid: 'unknown-kid' });

    for (const token of [noKidToken, unknownKidToken]) {
      const res = await harness.worker.fetch(
        new Request('https://sync.example.com/api/v1/changes?since=0', {
          headers: { 'Cf-Access-Jwt-Assertion': token },
        }),
        harness.env,
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Invalid Access token' });
    }
  });

  it('rejects tokens with alg none, HS256, or no exp', async () => {
    const encode = (value: object) =>
      btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: TEST_TEAM_DOMAIN, aud: TEST_POLICY_AUD, iat: now, exp: now + 3600 };
    const algNone = `${encode({ alg: 'none', kid: TEST_KID })}.${encode(claims)}.`;
    const hs256 = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', kid: TEST_KID })
      .sign(new TextEncoder().encode('a-shared-secret-of-at-least-32-bytes!'));
    const noExp = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: TEST_KID })
      .setIssuedAt()
      .setIssuer(TEST_TEAM_DOMAIN)
      .setAudience(TEST_POLICY_AUD)
      .sign(harness.auth.privateKey);

    for (const token of [algNone, hs256, noExp]) {
      const res = await harness.worker.fetch(
        new Request('https://sync.example.com/api/v1/changes?since=0', {
          headers: { 'Cf-Access-Jwt-Assertion': token },
        }),
        harness.env,
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Invalid Access token' });
    }
  });

  it('normalizes trailing slash on TEAM_DOMAIN when validating issuer', async () => {
    const token = await harness.auth.signToken({ issuer: TEST_TEAM_DOMAIN });
    const res = await harness.worker.fetch(
      new Request('https://sync.example.com/api/v1/changes?since=0', {
        headers: { 'Cf-Access-Jwt-Assertion': token },
      }),
      { ...harness.env, TEAM_DOMAIN: `${TEST_TEAM_DOMAIN}/` },
    );
    expect(res.status).toBe(200);
  });

  it('requires authentication on unknown /api routes too', async () => {
    const res = await harness.worker.fetch(
      new Request('https://sync.example.com/api/v1/nonexistent'),
      harness.env,
    );
    expect(res.status).toBe(401);
  });

  it('returns 404 JSON for unknown routes and 405 JSON for wrong methods', async () => {
    const notFoundApi = await authedRequest(harness, '/api/v1/unknown');
    expect(notFoundApi.status).toBe(404);
    expect(notFoundApi.headers.get('content-type')).toBe('application/json');

    const notFoundRoot = await authedRequest(harness, '/unknown');
    expect(notFoundRoot.status).toBe(404);
    expect(notFoundRoot.headers.get('content-type')).toBe('application/json');

    const notFoundBlobsRoot = await authedRequest(harness, '/api/v1/blobs/');
    expect(notFoundBlobsRoot.status).toBe(404);

    const wrongChangesMethod = await authedRequest(harness, '/api/v1/changes?since=0', {
      method: 'POST',
    });
    expect(wrongChangesMethod.status).toBe(405);
    expect(wrongChangesMethod.headers.get('content-type')).toBe('application/json');

    const wrongCommitMethod = await authedRequest(harness, '/api/v1/commit', {
      method: 'GET',
    });
    expect(wrongCommitMethod.status).toBe(405);
    expect(wrongCommitMethod.headers.get('content-type')).toBe('application/json');

    const wrongBlobMethod = await authedRequest(harness, `/api/v1/blobs/${'0'.repeat(64)}`, {
      method: 'DELETE',
    });
    expect(wrongBlobMethod.status).toBe(405);
    expect(wrongBlobMethod.headers.get('content-type')).toBe('application/json');
  });
});
