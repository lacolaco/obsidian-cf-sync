import { verifyAccessJwt, type AccessKeySource } from './access.js';
import { handleGetBlob, handlePutBlob } from './blobs.js';
import { handleGetChanges } from './changes.js';
import { handleCommit } from './commit.js';

export interface Env {
  DB: D1Database;
  BLOBS: R2Bucket;
  TEAM_DOMAIN: string;
  POLICY_AUD: string;
}

export interface WorkerOptions {
  getKey?: AccessKeySource;
}

function jsonError(error: string, status: number, extraHeaders?: Record<string, string>): Response {
  return Response.json(
    { error },
    {
      status,
      headers: {
        'content-type': 'application/json',
        ...extraHeaders,
      },
    },
  );
}

function methodNotAllowed(allow: readonly string[]): Response {
  return jsonError('Method not allowed', 405, { allow: allow.join(', ') });
}

const BLOBS_PREFIX = '/api/v1/blobs/';

export interface WorkerHandler extends ExportedHandler<Env> {
  fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response>;
}

/** Create a Cloudflare Worker handler with an optional injectable JWKS key resolver for tests. */
export function createWorker(options?: WorkerOptions): WorkerHandler {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const { pathname } = url;

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        const auth = await verifyAccessJwt(request, env, options?.getKey);
        if (!auth.ok) {
          return jsonError(auth.reason, 401);
        }
      }

      if (pathname === '/api/v1/changes') {
        if (request.method !== 'GET') {
          return methodNotAllowed(['GET']);
        }
        return handleGetChanges(url, env.DB);
      }

      if (pathname === '/api/v1/commit') {
        if (request.method !== 'POST') {
          return methodNotAllowed(['POST']);
        }
        return handleCommit(request, env.DB, env.BLOBS);
      }

      if (pathname.startsWith(BLOBS_PREFIX)) {
        const sha256Param = pathname.slice(BLOBS_PREFIX.length);
        if (sha256Param.length === 0 || sha256Param.includes('/')) {
          return jsonError('Not found', 404);
        }
        if (request.method === 'PUT') {
          return handlePutBlob(request, env.BLOBS, sha256Param);
        }
        if (request.method === 'GET') {
          return handleGetBlob(env.BLOBS, sha256Param);
        }
        return methodNotAllowed(['GET', 'PUT']);
      }

      return jsonError('Not found', 404);
    },
  };
}

export default createWorker();
