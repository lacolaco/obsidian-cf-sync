import { generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkerHarness, type WorkerHarness } from './helpers.js';

let harness: WorkerHarness;

beforeAll(async () => {
  harness = await createWorkerHarness();
});

afterAll(async () => {
  await harness.dispose();
});

function authStart(query: string, token?: string): Promise<Response> {
  const headers = token === undefined ? undefined : { 'Cf-Access-Jwt-Assertion': token };
  return harness.worker.fetch(
    new Request(`https://sync.example.com/auth/start${query}`, headers ? { headers } : {}),
    harness.env,
  );
}

function returnLink(html: string): string {
  const match = /<a href="([^"]*)">Obsidianに戻る<\/a>/.exec(html);
  if (!match?.[1]) {
    throw new Error(`no return link in: ${html}`);
  }
  return match[1].replaceAll('&amp;', '&').replaceAll('&#39;', "'");
}

describe('GET /auth/start', () => {
  it('returns 401 without a token', async () => {
    const res = await authStart('');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Missing Access token' });
  });

  it('returns 401 for a token signed by another key', async () => {
    const other = await generateKeyPair('RS256');
    const res = await authStart('', await harness.auth.signToken({ signingKey: other.privateKey }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid Access token' });
  });

  it('links back to Obsidian with the vault and the verified token, URL-encoded', async () => {
    const token = await harness.auth.signToken();
    const vault = 'My Vault/日本語&"<x>';
    const res = await authStart(`?vault=${encodeURIComponent(vault)}`, token);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('<x>');
    const link = new URL(returnLink(html));
    expect(link.protocol).toBe('obsidian:');
    expect(link.host).toBe('cf-sync-auth');
    expect([...link.searchParams]).toEqual([
      ['vault', vault],
      ['jwt', token],
    ]);
    expect(returnLink(html)).toBe(
      `obsidian://cf-sync-auth?vault=${encodeURIComponent(vault)}&jwt=${encodeURIComponent(token)}`,
    );
  });

  it('omits vault from the link when the query has none', async () => {
    const token = await harness.auth.signToken();
    const res = await authStart('', token);

    expect(res.status).toBe(200);
    expect(returnLink(await res.text())).toBe(`obsidian://cf-sync-auth?jwt=${encodeURIComponent(token)}`);
  });

  it('sets HTML, no-store, CSP without scripts, and no-referrer headers', async () => {
    const res = await authStart('?vault=v', await harness.auth.signToken());

    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain('script-src');
    expect(csp).not.toContain('unsafe-inline');
    const html = await res.text();
    expect(html).not.toContain('<script');

    // The CSP must allow the page's own inline style by hash, or the button renders unstyled.
    const style = /<style>([^<]*)<\/style>/.exec(html)?.[1] ?? '';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(style));
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    expect(csp).toContain(`style-src 'sha256-${hash}'`);
  });

  it('allows a 256-character vault and rejects a longer one with 400', async () => {
    const token = await harness.auth.signToken();

    expect((await authStart(`?vault=${'a'.repeat(256)}`, token)).status).toBe(200);
    const res = await authStart(`?vault=${'a'.repeat(257)}`, token);
    expect(res.status).toBe(400);
  });
});
