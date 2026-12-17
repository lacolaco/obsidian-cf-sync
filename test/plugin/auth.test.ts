import { describe, expect, it } from 'vitest';
import { AccessTokenSource, loginUrl, tokenFromAuthLink } from '../../src/plugin/auth.js';

describe('loginUrl', () => {
  it('points at /auth/start with the encoded vault name', () => {
    expect(loginUrl('https://sync.example.com/', 'My Vault/日本')).toBe(
      'https://sync.example.com/auth/start?vault=My%20Vault%2F%E6%97%A5%E6%9C%AC',
    );
  });
});

describe('tokenFromAuthLink', () => {
  it('returns the token only for a link started from this vault', () => {
    expect(tokenFromAuthLink({ action: 'cf-sync-auth', vault: 'Notes', jwt: 'jwt-1' }, 'Notes')).toBe('jwt-1');
    expect(tokenFromAuthLink({ action: 'cf-sync-auth', vault: 'Other', jwt: 'jwt-1' }, 'Notes')).toBeUndefined();
    expect(tokenFromAuthLink({ action: 'cf-sync-auth', jwt: 'jwt-1' }, 'Notes')).toBeUndefined();
    expect(tokenFromAuthLink({ action: 'cf-sync-auth', vault: 'Notes', jwt: '' }, 'Notes')).toBeUndefined();
    expect(tokenFromAuthLink({ action: 'cf-sync-auth', vault: 'Notes' }, 'Notes')).toBeUndefined();
  });
});

describe('AccessTokenSource', () => {
  it('sends the stored token and asks to log in once until a new token arrives', async () => {
    const saved: string[] = [];
    let asked = 0;
    const tokens = new AccessTokenSource(undefined, async (t) => void saved.push(t), () => asked++);
    expect(tokens.headers()).toEqual({});

    tokens.onUnauthorized();
    tokens.onUnauthorized();
    expect(asked).toBe(1);

    await tokens.store('jwt-2');
    expect(saved).toEqual(['jwt-2']);
    expect(tokens.headers()).toEqual({ 'cf-access-token': 'jwt-2' });
    tokens.onUnauthorized();
    expect(asked).toBe(2);
  });
});
