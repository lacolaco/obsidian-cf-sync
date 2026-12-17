import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

export type AccessKeySource = JWTVerifyGetKey;

export interface AccessEnv {
  TEAM_DOMAIN: string;
  POLICY_AUD: string;
}

export type AccessResult =
  | { ok: true; payload: JWTPayload; token: string }
  | { ok: false; reason: string };

const remoteJwksCache = new Map<string, AccessKeySource>();

function getDefaultKeySource(teamDomain: string): AccessKeySource {
  let keySource = remoteJwksCache.get(teamDomain);
  if (keySource === undefined) {
    keySource = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
    remoteJwksCache.set(teamDomain, keySource);
  }
  return keySource;
}

/**
 * Verify the `Cf-Access-Jwt-Assertion` header against the configured Cloudflare Access team
 * JWKS (`kid`, RS256 signature, `aud`, `iss`, `exp`, and `nbf`).
 */
export async function verifyAccessJwt(
  request: Request,
  env: AccessEnv,
  keySource?: AccessKeySource,
): Promise<AccessResult> {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) {
    return { ok: false, reason: 'Missing Access token' };
  }

  const teamDomain = env.TEAM_DOMAIN.replace(/\/+$/, '');
  if (!teamDomain || !env.POLICY_AUD) {
    return { ok: false, reason: 'Access configuration missing' };
  }

  const baseGetKey = keySource ?? getDefaultKeySource(teamDomain);
  // Require `kid` in the protected header even when the key set holds a single key.
  const getKey: AccessKeySource = (protectedHeader, input) => {
    if (typeof protectedHeader?.kid !== 'string' || protectedHeader.kid.length === 0) {
      throw new Error('Missing kid header');
    }
    return baseGetKey(protectedHeader, input);
  };

  try {
    const { payload } = await jwtVerify(token, getKey, {
      issuer: teamDomain,
      audience: env.POLICY_AUD,
      algorithms: ['RS256'],
      requiredClaims: ['exp'],
    });
    return { ok: true, payload, token };
  } catch {
    return { ok: false, reason: 'Invalid Access token' };
  }
}
