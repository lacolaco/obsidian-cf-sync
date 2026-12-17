import type { TokenSource } from './ports.js';

/** The protocol action the Worker's `/auth/start` page links back to (`obsidian://cf-sync-auth`). */
export const AUTH_PROTOCOL_ACTION = 'cf-sync-auth';

/** The URL that starts the Access login in the external browser (design 3.2). */
export function loginUrl(serverUrl: string, vaultName: string): string {
  const origin = serverUrl.trim().replace(/\/+$/, '');
  return `${origin}/auth/start?vault=${encodeURIComponent(vaultName)}`;
}

/**
 * The JWT an `obsidian://cf-sync-auth` link carries. Obsidian consumes the link's `vault` param to pick the
 * vault window and does not pass it to the handler, so the vault is already matched when this runs.
 */
export function tokenFromAuthLink(params: Record<string, string>): string | undefined {
  const jwt = params['jwt'];
  return jwt !== undefined && jwt !== '' ? jwt : undefined;
}

/** `TokenSource` holding the Access JWT that the protocol handler stores. */
export class AccessTokenSource implements TokenSource {
  private noticeShown = false;

  constructor(
    private token: string | undefined,
    private readonly persist: (token: string) => Promise<void>,
    private readonly askToLogIn: () => void,
  ) {}

  get loggedIn(): boolean {
    return this.token !== undefined;
  }

  headers(): Record<string, string> {
    return this.token === undefined ? {} : { 'cf-access-token': this.token };
  }

  /** Ask once per expired or missing token; a new login re-arms the notice. */
  onUnauthorized(): void {
    if (this.noticeShown) return;
    this.noticeShown = true;
    this.askToLogIn();
  }

  async store(token: string): Promise<void> {
    this.token = token;
    this.noticeShown = false;
    await this.persist(token);
  }
}
