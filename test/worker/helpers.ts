import { readdirSync, readFileSync } from 'node:fs';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { Miniflare } from 'miniflare';
import type { Sha256 } from '../../src/shared/protocol.js';
import { createWorker, type Env, type WorkerHandler } from '../../src/worker/index.js';

export const TEST_TEAM_DOMAIN = 'https://test-team.cloudflareaccess.com';
export const TEST_POLICY_AUD = 'test-policy-aud-123';
export const TEST_KID = 'test-key-1';

export interface TestAuth {
  privateKey: CryptoKey;
  publicJwk: JWK;
  signToken: (overrides?: {
    issuer?: string;
    audience?: string;
    kid?: string | null;
    expiresIn?: string | number;
    notBefore?: string | number;
    signingKey?: CryptoKey;
  }) => Promise<string>;
}

export async function createTestAuth(): Promise<TestAuth> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = TEST_KID;
  publicJwk.use = 'sig';
  publicJwk.alg = 'RS256';

  return {
    privateKey,
    publicJwk,
    async signToken(overrides = {}) {
      const header: { alg: string; kid?: string } = { alg: 'RS256' };
      if (overrides.kid !== null) {
        header.kid = overrides.kid ?? TEST_KID;
      }

      let builder = new SignJWT({ email: 'user@example.com' })
        .setProtectedHeader(header)
        .setIssuedAt()
        .setIssuer(overrides.issuer ?? TEST_TEAM_DOMAIN)
        .setAudience(overrides.audience ?? TEST_POLICY_AUD);

      if (overrides.expiresIn !== undefined) {
        builder = builder.setExpirationTime(overrides.expiresIn);
      } else {
        builder = builder.setExpirationTime('1h');
      }

      if (overrides.notBefore !== undefined) {
        builder = builder.setNotBefore(overrides.notBefore);
      }

      return builder.sign(overrides.signingKey ?? privateKey);
    },
  };
}

export interface WorkerHarness {
  worker: WorkerHandler;
  env: Env;
  auth: TestAuth;
  reset: () => Promise<void>;
  dispose: () => Promise<void>;
}

function loadMigrations(): string[] {
  const migrationsDir = new URL('../../migrations/', import.meta.url);
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  return files.map((file) => readFileSync(new URL(file, migrationsDir), 'utf8'));
}

async function applyMigrations(db: D1Database, sqls: readonly string[]): Promise<void> {
  for (const sql of sqls) {
    // D1Database.exec treats line breaks as statement separators unless single-line or clean statements;
    // split on semicolons after stripping line comments so multi-line DDL runs reliably.
    const stripped = sql
      .split('\n')
      .map((line) => line.replace(/--.*$/, ''))
      .join('\n');
    const statements = stripped
      .split(';')
      .map((stmt) => stmt.trim())
      .filter((stmt) => stmt.length > 0);
    for (const stmt of statements) {
      await db.prepare(stmt).run();
    }
  }
}

export async function createWorkerHarness(options?: {
  now?: () => number;
  graceDays?: string;
}): Promise<WorkerHarness> {
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'obsidian-cf-sync-test',
          compatibilityDate: '2026-12-01',
          manifest: {
            mainModule: 'index.js',
            modules: {
              'index.js': { type: 'esm', contents: 'export default { fetch() { return new Response(); } }' },
            },
          },
          env: {
            DB: { type: 'd1', id: 'test-db' },
            BLOBS: { type: 'r2', name: 'test-blobs' },
          },
        },
      },
    ],
  });

  const db = (await mf.getD1Database('DB', 'obsidian-cf-sync-test')) as unknown as D1Database;
  const bucket = (await mf.getR2Bucket('BLOBS', 'obsidian-cf-sync-test')) as unknown as R2Bucket;
  const migrations = loadMigrations();
  await applyMigrations(db, migrations);

  const auth = await createTestAuth();
  const keySet = createLocalJWKSet({ keys: [auth.publicJwk] });
  const worker = createWorker(options?.now ? { getKey: keySet, now: options.now } : { getKey: keySet });

  const env: Env = {
    DB: db,
    BLOBS: bucket,
    TEAM_DOMAIN: TEST_TEAM_DOMAIN,
    POLICY_AUD: TEST_POLICY_AUD,
    GC_GRACE_DAYS: options?.graceDays ?? '30',
  };

  return {
    worker,
    env,
    auth,
    async reset() {
      await db.prepare('DELETE FROM files').run();
      await db.prepare('DELETE FROM blobs').run();
      await db.prepare('UPDATE vault_meta SET latest_revision = 0, updated_at = 0 WHERE id = 1').run();
      const listed = await bucket.list();
      if (listed.objects.length > 0) {
        await bucket.delete(listed.objects.map((obj) => obj.key));
      }
    },
    async dispose() {
      await mf.dispose();
    },
  };
}

export async function sha256Hex(data: Uint8Array | string): Promise<Sha256> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('') as Sha256;
}

export async function authedRequest(
  harness: WorkerHarness,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const token = await harness.auth.signToken();
  const headers = new Headers(init.headers);
  headers.set('Cf-Access-Jwt-Assertion', token);
  const request = new Request(`https://sync.example.com${path}`, {
    ...init,
    headers,
  });
  return harness.worker.fetch(request, harness.env);
}

export async function uploadBlob(
  harness: WorkerHarness,
  content: Uint8Array | string,
): Promise<{ hash: Sha256; size: number }> {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  const hash = await sha256Hex(bytes);
  const res = await authedRequest(harness, `/api/v1/blobs/${hash}`, {
    method: 'PUT',
    body: bytes as BodyInit,
  });
  if (res.status !== 200) {
    throw new Error(`uploadBlob failed with status ${res.status}: ${await res.text()}`);
  }
  return { hash, size: bytes.byteLength };
}
