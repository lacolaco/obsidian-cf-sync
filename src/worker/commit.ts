import { toPathKey } from '../core/path.js';
import {
  MAX_COMMIT_OPS,
  type CommitOp,
  type CommitResponse,
  type MissingBlobsResponse,
  type PathKey,
  type Sha256,
} from '../shared/protocol.js';
import { isSha256Hex } from './blobs.js';
import { commitOps, findBlobsByHashes, type ResolvedCommitOp } from './db.js';
import { parseGracePeriodMs } from './gc.js';

function jsonResponse(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { 'content-type': 'application/json' } });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateOps(rawBody: unknown): { ok: true; ops: CommitOp[] } | { ok: false; error: string } {
  if (!isPlainObject(rawBody) || !Array.isArray(rawBody.ops)) {
    return { ok: false, error: 'Request body must contain an ops array' };
  }

  if (rawBody.ops.length > MAX_COMMIT_OPS) {
    return { ok: false, error: `Too many operations (max ${MAX_COMMIT_OPS})` };
  }

  const seenPaths = new Set<PathKey>();
  const ops: CommitOp[] = [];

  for (const item of rawBody.ops) {
    if (!isPlainObject(item)) {
      return { ok: false, error: 'Each operation must be an object' };
    }

    if (typeof item.path !== 'string') {
      return { ok: false, error: 'Operation path must be a string' };
    }

    let pathKey: PathKey;
    try {
      pathKey = toPathKey(item.path);
    } catch {
      return { ok: false, error: `Invalid path: ${item.path}` };
    }
    if (pathKey !== item.path) {
      return { ok: false, error: `Path must be NFC normalized: ${item.path}` };
    }
    if (seenPaths.has(pathKey)) {
      return { ok: false, error: `Duplicate path in commit: ${pathKey}` };
    }
    seenPaths.add(pathKey);

    if (
      typeof item.baseRevision !== 'number' ||
      !Number.isSafeInteger(item.baseRevision) ||
      item.baseRevision < 0
    ) {
      return { ok: false, error: `Invalid baseRevision for ${pathKey}` };
    }

    if (item.hash !== null && !isSha256Hex(item.hash)) {
      return { ok: false, error: `Invalid hash for ${pathKey}` };
    }

    ops.push({
      path: pathKey,
      baseRevision: item.baseRevision,
      hash: item.hash,
    });
  }

  return { ok: true, ops };
}

/** Handle `POST /api/v1/commit` with request-wide validation, registry freshness checks, and per-op CAS. */
export async function handleCommit(
  request: Request,
  db: D1Database,
  gracePeriodDays: string,
  now: number,
): Promise<Response> {
  const gracePeriodMs = parseGracePeriodMs(gracePeriodDays);

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonResponse({ error: 'Malformed JSON body' }, 400);
  }

  const validated = validateOps(rawBody);
  if (!validated.ok) {
    return jsonResponse({ error: validated.error }, 400);
  }

  const { ops } = validated;
  if (ops.length === 0) {
    const empty: CommitResponse = { results: [] };
    return jsonResponse(empty, 200);
  }

  // Deduplicate registry checks across ops sharing identical content hashes.
  const uniqueHashes: Sha256[] = [];
  const seenHashes = new Set<Sha256>();
  for (const op of ops) {
    if (op.hash !== null && !seenHashes.has(op.hash)) {
      seenHashes.add(op.hash);
      uniqueHashes.push(op.hash);
    }
  }

  const blobsByHash = await findBlobsByHashes(db, uniqueHashes);
  const freshnessCutoff = now - gracePeriodMs / 2;
  const missingBlobs: Sha256[] = [];
  const sizeByHash = new Map<Sha256, number>();

  for (const hash of uniqueHashes) {
    const record = blobsByHash.get(hash);
    if (record === undefined || record.uploadedAt <= freshnessCutoff) {
      missingBlobs.push(hash);
    } else {
      sizeByHash.set(hash, record.size);
    }
  }

  if (missingBlobs.length > 0) {
    const conflictBody: MissingBlobsResponse = { missingBlobs };
    return jsonResponse(conflictBody, 409);
  }

  const resolvedOps: ResolvedCommitOp[] = ops.map((op) => ({
    op,
    size: op.hash === null ? 0 : sizeByHash.get(op.hash)!,
  }));

  const results = await commitOps(db, resolvedOps, now);
  const responseBody: CommitResponse = { results };
  return jsonResponse(responseBody, 200);
}
