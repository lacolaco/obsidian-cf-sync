export type PathKey = string & { readonly __brand: 'PathKey' }; // NFC, '/'-separated, no '..'
export type Sha256 = string & { readonly __brand: 'Sha256' };
export type Revision = number;

export interface RemoteEntry {
  path: PathKey;
  revision: Revision;
  hash: Sha256 | null; // null = tombstone
  size: number;
}

export interface ChangesPage {
  entries: RemoteEntry[];
  cursor: Revision;
  hasMore: boolean;
}

export interface CommitOp {
  path: PathKey;
  baseRevision: Revision;
  hash: Sha256 | null;
}

export const MAX_COMMIT_OPS = 100;

export type CommitResult =
  | { path: PathKey; ok: true; entry: RemoteEntry }
  | { path: PathKey; ok: false; current: RemoteEntry }; // compare-and-set failed

export interface CommitRequest {
  ops: CommitOp[];
}

export interface CommitResponse {
  results: CommitResult[];
}

export interface MissingBlobsResponse {
  missingBlobs: Sha256[];
}
