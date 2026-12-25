/**
 * OAuth 2.0 PKCE helpers (RFC 7636), shared by server and tests.
 * Lichess supports PKCE public clients: no client secret, no app
 * registration — the client_id is an arbitrary identifier string.
 */

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A high-entropy code verifier (43–128 chars, unreserved set). */
export function generateCodeVerifier(randomBytes: (n: number) => Uint8Array): string {
  return base64UrlEncode(randomBytes(32));
}

/** S256 code challenge: base64url(SHA-256(verifier)). */
export async function codeChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

/** Random opaque state parameter for CSRF protection. */
export function generateState(randomBytes: (n: number) => Uint8Array): string {
  return base64UrlEncode(randomBytes(16));
}
