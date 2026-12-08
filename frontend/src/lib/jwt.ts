export interface TokenClaims {
  sub: string;
  /** Comma-separated string, as issued by the Users service. */
  roles?: string;
  iss?: string;
  aud?: string | string[];
  exp?: number;
  iat?: number;
  [k: string]: unknown;
}

function b64urlDecode(part: string): string {
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function b64urlEncode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Reads a JWT without verifying it. Verification happens at the API Gateway. */
export function decodeJwt(token: string): { header: Record<string, unknown>; claims: TokenClaims } | null {
  try {
    const [h, p] = token.split('.');
    if (!h || !p) return null;
    const header = JSON.parse(b64urlDecode(h));
    const claims = JSON.parse(b64urlDecode(p));
    if (typeof claims?.sub !== 'string') return null;
    return { header, claims };
  } catch {
    return null;
  }
}

export function rolesFromClaims(claims: TokenClaims | null | undefined): string[] {
  if (!claims?.roles) return [];
  return String(claims.roles).split(',').map((r) => r.trim()).filter(Boolean);
}

/** Milliseconds until expiry (negative if expired). */
export function msUntilExpiry(claims: TokenClaims | null | undefined): number {
  if (!claims?.exp) return Infinity;
  return claims.exp * 1000 - Date.now();
}
