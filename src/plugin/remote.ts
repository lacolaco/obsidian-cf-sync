import {
  MAX_COMMIT_OPS,
  type ChangesPage,
  type CommitOp,
  type CommitResponse,
  type CommitResult,
  type MissingBlobsResponse,
  type Revision,
  type Sha256,
} from '../shared/protocol.js';
import {
  RemoteError,
  UnauthorizedError,
  type CommitOutcome,
  type Remote,
  type TokenSource,
} from './ports.js';

/** The part of Obsidian's `RequestUrlParam` this client sends. */
export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  contentType?: string;
  body?: string | ArrayBuffer;
  throw: false;
}

/** The part of Obsidian's `RequestUrlResponse` this client reads. */
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  json: unknown;
  text: string;
}

export type RequestUrl = (request: HttpRequest) => Promise<HttpResponse>;

export interface HttpRemoteOptions {
  /** The Worker origin from settings, e.g. `https://sync.example.com`. */
  serverUrl: () => string;
  tokenSource: TokenSource;
  requestUrl: RequestUrl;
}

/** Access answers a missing or expired token with 401/403, a redirect, or (after following it) its HTML login page. */
function isUnauthorized(response: HttpResponse): boolean {
  if (response.status === 401 || response.status === 403) return true;
  if (response.status >= 300 && response.status < 400) return true;
  const contentType = Object.entries(response.headers).find(
    ([name]) => name.toLowerCase() === 'content-type',
  )?.[1];
  return response.status === 200 && contentType?.toLowerCase().includes('text/html') === true;
}

/** `Remote` over the Worker REST API, authenticated through `TokenSource`. */
export class HttpRemote implements Remote {
  constructor(private readonly options: HttpRemoteOptions) {}

  async changes(since: Revision, limit: number): Promise<ChangesPage> {
    const response = await this.send('GET', `/changes?since=${since}&limit=${limit}`);
    if (response.status !== 200) throw new RemoteError(response.status, 'GET /changes failed');
    return response.json as ChangesPage;
  }

  async getBlob(hash: Sha256): Promise<ArrayBuffer> {
    const response = await this.send('GET', `/blobs/${hash}`);
    if (response.status !== 200) throw new RemoteError(response.status, `GET /blobs/${hash} failed`);
    return response.arrayBuffer;
  }

  async putBlob(hash: Sha256, data: ArrayBuffer): Promise<void> {
    const response = await this.send('PUT', `/blobs/${hash}`, 'application/octet-stream', data);
    if (response.status < 200 || response.status >= 300) {
      throw new RemoteError(response.status, `PUT /blobs/${hash} failed`);
    }
  }

  async commit(ops: readonly CommitOp[]): Promise<CommitOutcome> {
    const results: CommitResult[] = [];
    for (let start = 0; start < ops.length; start += MAX_COMMIT_OPS) {
      const chunk = ops.slice(start, start + MAX_COMMIT_OPS);
      const response = await this.send(
        'POST',
        '/commit',
        'application/json',
        JSON.stringify({ ops: chunk }),
      );
      if (response.status === 409) {
        const { missingBlobs } = response.json as MissingBlobsResponse;
        return { kind: 'missingBlobs', results, missingBlobs };
      }
      if (response.status !== 200) throw new RemoteError(response.status, 'POST /commit failed');
      results.push(...(response.json as CommitResponse).results);
    }
    return { kind: 'committed', results };
  }

  private async send(
    method: string,
    route: string,
    contentType?: string,
    body?: string | ArrayBuffer,
  ): Promise<HttpResponse> {
    const origin = this.options.serverUrl().trim().replace(/\/+$/, '');
    if (origin === '') throw new Error('The sync server URL is not set');
    const response = await this.options.requestUrl({
      url: `${origin}/api/v1${route}`,
      method,
      headers: this.options.tokenSource.headers(),
      ...(contentType === undefined ? {} : { contentType }),
      ...(body === undefined ? {} : { body }),
      throw: false,
    });
    if (isUnauthorized(response)) {
      this.options.tokenSource.onUnauthorized();
      throw new UnauthorizedError(response.status);
    }
    return response;
  }
}
