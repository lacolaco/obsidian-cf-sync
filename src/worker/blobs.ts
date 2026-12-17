import type { Sha256 } from '../shared/protocol.js';
import { registerBlob } from './db.js';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Type guard for 64-character lowercase hexadecimal SHA-256 digests. */
export function isSha256Hex(value: unknown): value is Sha256 {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

/** Construct the R2 object key for a content-addressed blob. */
export function blobKey(hash: Sha256): string {
  return `blobs/${hash}`;
}

async function computeSha256Hex(data: ArrayBuffer): Promise<Sha256> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex as Sha256;
}

function jsonResponse(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { 'content-type': 'application/json' } });
}

/** Handle `PUT /api/v1/blobs/:sha256` with SHA-256 verification, R2 write, and D1 registry upsert. */
export async function handlePutBlob(
  request: Request,
  bucket: R2Bucket,
  db: D1Database,
  sha256Param: string,
  now: number,
): Promise<Response> {
  if (!isSha256Hex(sha256Param)) {
    return jsonResponse({ error: 'Invalid sha256' }, 400);
  }

  const body = await request.arrayBuffer();
  const actualHash = await computeSha256Hex(body);
  if (actualHash !== sha256Param) {
    return jsonResponse({ error: 'SHA-256 mismatch' }, 400);
  }

  // Write R2 before D1 so the registry never claims a blob R2 lacks.
  await bucket.put(blobKey(sha256Param), body);
  await registerBlob(db, sha256Param, body.byteLength, now);
  return jsonResponse({ hash: sha256Param, size: body.byteLength }, 200);
}

/** Handle `GET /api/v1/blobs/:sha256`, returning raw bytes or 404. */
export async function handleGetBlob(bucket: R2Bucket, sha256Param: string): Promise<Response> {
  if (!isSha256Hex(sha256Param)) {
    return jsonResponse({ error: 'Invalid sha256' }, 400);
  }

  const object = await bucket.get(blobKey(sha256Param));
  if (object === null) {
    return jsonResponse({ error: 'Blob not found' }, 404);
  }

  return new Response(object.body, {
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(object.size),
    },
  });
}
