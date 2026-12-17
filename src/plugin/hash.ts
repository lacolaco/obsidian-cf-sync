import type { Sha256 } from '../shared/protocol.js';

/** Lowercase hex SHA-256 of `data` through the global Web Crypto API. */
export async function sha256Hex(data: ArrayBuffer): Promise<Sha256> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  let hex = '';
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex as Sha256;
}
