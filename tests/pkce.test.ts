import { describe, expect, it } from "vitest";
import { base64UrlEncode, codeChallengeS256, generateCodeVerifier } from "../src/shared/pkce.js";

describe("pkce", () => {
  it("matches the RFC 7636 appendix B test vector", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(await codeChallengeS256(verifier)).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("generates verifiers in the unreserved set", () => {
    const verifier = generateCodeVerifier((n) => new Uint8Array(n).fill(7));
    expect(verifier).toMatch(/^[A-Za-z0-9\-_]{43,128}$/);
  });

  it("base64url-encodes without padding or unsafe chars", () => {
    expect(base64UrlEncode(new Uint8Array([251, 255, 254]))).toBe("-__-");
  });
});
