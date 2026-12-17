import type { ChangesPage } from '../shared/protocol.js';
import { listChanges } from './db.js';

const DEFAULT_LIMIT = 500;
const MIN_LIMIT = 1;
const MAX_LIMIT = 1000;
const NON_NEGATIVE_INT_RE = /^\d+$/;
const INTEGER_RE = /^-?\d+$/;

function jsonError(error: string, status: number): Response {
  return Response.json({ error }, { status, headers: { 'content-type': 'application/json' } });
}

/** Handle `GET /api/v1/changes?since=<Revision>&limit=<number>`. */
export async function handleGetChanges(url: URL, db: D1Database): Promise<Response> {
  const sinceParam = url.searchParams.get('since');
  if (sinceParam === null || !NON_NEGATIVE_INT_RE.test(sinceParam)) {
    return jsonError('Invalid since parameter', 400);
  }
  const since = Number(sinceParam);
  if (!Number.isSafeInteger(since)) {
    return jsonError('Invalid since parameter', 400);
  }

  let limit = DEFAULT_LIMIT;
  const limitParam = url.searchParams.get('limit');
  if (limitParam !== null) {
    if (!INTEGER_RE.test(limitParam)) {
      return jsonError('Invalid limit parameter', 400);
    }
    const parsedLimit = Number(limitParam);
    if (!Number.isFinite(parsedLimit)) {
      limit = parsedLimit > 0 ? MAX_LIMIT : MIN_LIMIT;
    } else {
      limit = Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, parsedLimit));
    }
  }

  const { entries, hasMore } = await listChanges(db, since, limit);
  const lastEntry = entries[entries.length - 1];
  const cursor = lastEntry !== undefined ? lastEntry.revision : since;

  const page: ChangesPage = { entries, cursor, hasMore };
  return Response.json(page, { status: 200, headers: { 'content-type': 'application/json' } });
}
