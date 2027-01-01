import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from "node:crypto";

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  accountUrl?: string;
  scopes?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  clockSkewSec?: number;
}

export interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

export interface PendingAuthFlow {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  createdAt: number;
}

export interface VerifiedIdTokenClaims {
  sub: string;
  email: string | null;
  name: string | null;
  iss: string;
  aud: string | string[];
  exp: number;
  nonce?: string;
}

export class OidcError extends Error {
  constructor(
    public readonly code:
      | "AUTH_UNAVAILABLE"
      | "INVALID_STATE"
      | "INVALID_TOKEN"
      | "TOKEN_EXCHANGE_FAILED",
    message: string,
  ) {
    super(code + ": " + message);
    this.name = "OidcError";
  }
}

function base64UrlEncode(buf: Uint8Array | Buffer): string {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlDecode(str: string): Buffer {
  const padded =
    str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

export function sanitizeReturnTo(
  raw: string | null | undefined,
  siteOrigin = "http://localhost",
): string {
  if (!raw || typeof raw !== "string") return "/";
  if (!raw.startsWith("/") || raw.startsWith("//")) return "/";
  if (raw.includes("\\")) return "/";
  if (/\p{Cc}/u.test(raw)) return "/";
  if (/%5c/i.test(raw)) return "/";
  try {
    const base = new URL(siteOrigin);
    const resolved = new URL(raw, base);
    if (resolved.origin !== base.origin) return "/";
    if (!resolved.pathname.startsWith("/") || resolved.pathname.startsWith("//")) return "/";
    if (resolved.username || resolved.password) return "/";
    const out = resolved.pathname + resolved.search + resolved.hash;
    if (out.includes("\\") || /%5c/i.test(out) || /\p{Cc}/u.test(out)) return "/";
    return out;
  } catch {
    return "/";
  }
}

export function computePkceChallenge(verifier: string): string {
  return base64UrlEncode(createHash("sha256").update(verifier).digest());
}

const FLOW_TTL_MS = 10 * 60 * 1000;
const CACHE_TTL_MS = 5 * 60 * 1000;

type SupportedAlg = "RS256" | "RS384" | "RS512" | "ES256" | "ES384" | "ES512" | "EdDSA";

interface AlgSpec {
  hash: "sha256" | "sha384" | "sha512" | null;
  kty: "RSA" | "EC" | "OKP";
  crv?: "P-256" | "P-384" | "P-521" | "Ed25519";
  ecdsa: boolean;
}

/** id_token 签名算法白名单；none 与所有 HS* 不在其中，一律拒绝。 */
const ALG_SPECS: Record<SupportedAlg, AlgSpec> = {
  RS256: { hash: "sha256", kty: "RSA", ecdsa: false },
  RS384: { hash: "sha384", kty: "RSA", ecdsa: false },
  RS512: { hash: "sha512", kty: "RSA", ecdsa: false },
  ES256: { hash: "sha256", kty: "EC", crv: "P-256", ecdsa: true },
  ES384: { hash: "sha384", kty: "EC", crv: "P-384", ecdsa: true },
  ES512: { hash: "sha512", kty: "EC", crv: "P-521", ecdsa: true },
  EdDSA: { hash: null, kty: "OKP", crv: "Ed25519", ecdsa: false },
};

function isSupportedAlg(alg: unknown): alg is SupportedAlg {
  return typeof alg === "string" && Object.prototype.hasOwnProperty.call(ALG_SPECS, alg);
}

type JwkLike = JsonWebKey & { kid?: unknown; alg?: unknown; use?: unknown; crv?: unknown };

/** 算法与密钥严格匹配：kty/crv、jwk.alg（若有）与 jwk.use（若有）。 */
function keyMatchesAlg(key: JsonWebKey, alg: SupportedAlg): boolean {
  if (!key || typeof key !== "object") return false;
  const k = key as JwkLike;
  const spec = ALG_SPECS[alg];
  if (k.kty !== spec.kty) return false;
  if (spec.crv !== undefined && k.crv !== spec.crv) return false;
  if (k.alg !== undefined && k.alg !== alg) return false;
  if (k.use !== undefined && k.use !== "sig") return false;
  return true;
}

type KeySelection = { kind: "found"; key: JsonWebKey } | { kind: "missing" } | { kind: "ambiguous" };

/**
 * header 有 kid：只按 kid 匹配；找不到为 missing（可刷新 JWKS），同一 kid 多把或该 key 与 alg 不兼容则拒绝。
 * header 无 kid：只在与 alg 兼容的 key 恰好一把时选用，零把为 missing，多把为 ambiguous。
 */
function selectJwk(keys: JsonWebKey[], kid: string | undefined, alg: SupportedAlg): KeySelection {
  if (kid !== undefined) {
    const byKid = keys.filter((k) => k && typeof k === "object" && (k as JwkLike).kid === kid);
    if (byKid.length === 0) return { kind: "missing" };
    if (byKid.length > 1) return { kind: "ambiguous" };
    return keyMatchesAlg(byKid[0], alg) ? { kind: "found", key: byKid[0] } : { kind: "ambiguous" };
  }
  const compatible = keys.filter((k) => keyMatchesAlg(k, alg));
  if (compatible.length === 1) return { kind: "found", key: compatible[0] };
  if (compatible.length === 0) return { kind: "missing" };
  return { kind: "ambiguous" };
}

export class OidcClient {
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly clockSkewSec: number;
  private readonly pending = new Map<string, PendingAuthFlow>();
  private discoveryCache: { value: OidcDiscovery; fetchedAt: number } | null = null;
  private jwksCache: { keys: JsonWebKey[]; fetchedAt: number } | null = null;

  constructor(public readonly config: OidcConfig) {
    if (!config.issuer || !config.clientId || !config.redirectUri) {
      throw Error("OIDC config requires issuer, clientId, and redirectUri");
    }
    this.fetchFn = config.fetchImpl ?? fetch;
    this.nowFn = config.now ?? (() => Date.now());
    this.clockSkewSec = config.clockSkewSec ?? 30;
  }

  getAccountUrl(): string {
    if (this.config.accountUrl) return this.config.accountUrl;
    const base = this.config.issuer.replace(/\/oidc\/?$/, "").replace(/\/$/, "");
    return base + "/account";
  }

  private pruneFlows(now: number) {
    for (const [k, v] of this.pending) {
      if (now - v.createdAt > FLOW_TTL_MS) this.pending.delete(k);
    }
  }

  async discover(force = false): Promise<OidcDiscovery> {
    const now = this.nowFn();
    if (!force && this.discoveryCache && now - this.discoveryCache.fetchedAt < CACHE_TTL_MS) {
      return this.discoveryCache.value;
    }
    const url = this.config.issuer.replace(/\/$/, "") + "/.well-known/openid-configuration";
    let res: Response;
    try {
      res = await this.fetchFn(url, { headers: { Accept: "application/json" } });
    } catch (err) {
      throw new OidcError("AUTH_UNAVAILABLE", "无法连接 Logto 认证服务: " + String(err));
    }
    if (!res.ok) {
      throw new OidcError("AUTH_UNAVAILABLE", "Logto 发现文档请求失败 (" + res.status + ")");
    }
    const doc = (await res.json()) as Partial<OidcDiscovery>;
    if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
      throw new OidcError("AUTH_UNAVAILABLE", "Logto 发现文档缺少必要端点");
    }
    const value: OidcDiscovery = {
      issuer: doc.issuer || this.config.issuer,
      authorization_endpoint: doc.authorization_endpoint,
      token_endpoint: doc.token_endpoint,
      jwks_uri: doc.jwks_uri,
      end_session_endpoint: doc.end_session_endpoint,
    };
    this.discoveryCache = { value, fetchedAt: now };
    return value;
  }

  private async fetchJwks(jwksUri: string, force = false): Promise<JsonWebKey[]> {
    const now = this.nowFn();
    if (!force && this.jwksCache && now - this.jwksCache.fetchedAt < CACHE_TTL_MS) {
      return this.jwksCache.keys;
    }
    let res: Response;
    try {
      res = await this.fetchFn(jwksUri, { headers: { Accept: "application/json" } });
    } catch (err) {
      throw new OidcError("AUTH_UNAVAILABLE", "无法获取 Logto JWKS: " + String(err));
    }
    if (!res.ok) {
      throw new OidcError("AUTH_UNAVAILABLE", "Logto JWKS 请求失败 (" + res.status + ")");
    }
    const data = (await res.json()) as { keys?: JsonWebKey[] };
    if (!Array.isArray(data.keys) || !data.keys.length) {
      throw new OidcError("AUTH_UNAVAILABLE", "Logto JWKS 为空");
    }
    this.jwksCache = { keys: data.keys, fetchedAt: now };
    return data.keys;
  }

  async createAuthorizationRequest(returnTo?: string | null): Promise<{
    authorizationUrl: string;
    state: string;
  }> {
    const disc = await this.discover();
    const now = this.nowFn();
    this.pruneFlows(now);

    const state = base64UrlEncode(randomBytes(32));
    const nonce = base64UrlEncode(randomBytes(32));
    const codeVerifier = base64UrlEncode(randomBytes(32));
    const codeChallenge = computePkceChallenge(codeVerifier);

    this.pending.set(state, {
      state,
      nonce,
      codeVerifier,
      returnTo: sanitizeReturnTo(returnTo),
      createdAt: now,
    });

    const url = new URL(disc.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", this.config.redirectUri);
    url.searchParams.set("scope", this.config.scopes ?? "openid profile email");
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");

    return { authorizationUrl: url.toString(), state };
  }

  async handleCallback(params: {
    code: string;
    state: string;
    cookieState: string | null;
  }): Promise<{ claims: VerifiedIdTokenClaims; returnTo: string }> {
    const now = this.nowFn();
    this.pruneFlows(now);

    if (!params.state || !params.cookieState || params.state !== params.cookieState) {
      throw new OidcError("INVALID_STATE", "登录状态校验失败");
    }
    const flow = this.pending.get(params.state);
    if (!flow) {
      throw new OidcError("INVALID_STATE", "登录状态不存在或已过期");
    }
    this.pending.delete(params.state);

    if (!params.code) {
      throw new OidcError("TOKEN_EXCHANGE_FAILED", "缺少授权码");
    }

    const disc = await this.discover();
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: this.config.redirectUri,
      client_id: this.config.clientId,
      code_verifier: flow.codeVerifier,
    });
    if (this.config.clientSecret) {
      form.set("client_secret", this.config.clientSecret);
    }

    let tokenRes: Response;
    try {
      tokenRes = await this.fetchFn(disc.token_endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
      });
    } catch (err) {
      throw new OidcError("AUTH_UNAVAILABLE", "无法连接 Logto 令牌端点: " + String(err));
    }
    if (!tokenRes.ok) {
      throw new OidcError("TOKEN_EXCHANGE_FAILED", "令牌交换失败 (" + tokenRes.status + ")");
    }
    const tokenBody = (await tokenRes.json()) as { id_token?: string };
    if (typeof tokenBody.id_token !== "string" || !tokenBody.id_token) {
      throw new OidcError("INVALID_TOKEN", "响应缺少 id_token");
    }

    const claims = await this.verifyIdToken(tokenBody.id_token, disc.jwks_uri, flow.nonce);
    return { claims, returnTo: flow.returnTo };
  }

  async verifyIdToken(
    idToken: string,
    jwksUri: string,
    expectedNonce: string,
  ): Promise<VerifiedIdTokenClaims> {
    const parts = idToken.split(".");
    if (parts.length !== 3) {
      throw new OidcError("INVALID_TOKEN", "id_token 格式无效");
    }
    const [headerB64, payloadB64, sigB64] = parts;
    let header: { alg?: string; kid?: string };
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(base64UrlDecode(headerB64).toString("utf8"));
      payload = JSON.parse(base64UrlDecode(payloadB64).toString("utf8"));
    } catch {
      throw new OidcError("INVALID_TOKEN", "id_token 解码失败");
    }

    const alg = header.alg;
    if (!isSupportedAlg(alg)) {
      throw new OidcError("INVALID_TOKEN", "不支持的签名算法: " + String(alg));
    }
    if (header.kid !== undefined && typeof header.kid !== "string") {
      throw new OidcError("INVALID_TOKEN", "id_token header kid 无效");
    }
    const kid = header.kid;

    let keys = await this.fetchJwks(jwksUri, false);
    let selection = selectJwk(keys, kid, alg);
    if (selection.kind === "missing") {
      keys = await this.fetchJwks(jwksUri, true);
      selection = selectJwk(keys, kid, alg);
    }
    if (selection.kind !== "found") {
      throw new OidcError("INVALID_TOKEN", "找不到匹配的签名公钥");
    }
    const jwk = selection.key;

    const signingInput = Buffer.from(headerB64 + "." + payloadB64, "utf8");
    const signature = base64UrlDecode(sigB64);
    const spec = ALG_SPECS[alg];
    let validSig = false;
    try {
      const pubKey = createPublicKey({
        key: jwk as unknown as Record<string, unknown>,
        format: "jwk",
      });
      if (spec.ecdsa) {
        validSig = cryptoVerify(
          spec.hash,
          signingInput,
          { key: pubKey, dsaEncoding: "ieee-p1363" },
          signature,
        );
      } else {
        validSig = cryptoVerify(spec.hash, signingInput, pubKey, signature);
      }
    } catch {
      validSig = false;
    }
    if (!validSig) {
      throw new OidcError("INVALID_TOKEN", "id_token 签名校验失败");
    }

    if (payload.iss !== this.config.issuer) {
      throw new OidcError("INVALID_TOKEN", "id_token issuer 不匹配");
    }

    const aud = payload.aud;
    const audOk =
      aud === this.config.clientId ||
      (Array.isArray(aud) &&
        aud.includes(this.config.clientId) &&
        (aud.length === 1 || payload.azp === this.config.clientId));
    if (!audOk) {
      throw new OidcError("INVALID_TOKEN", "id_token audience 不匹配");
    }

    const nowSec = Math.floor(this.nowFn() / 1000);
    if (typeof payload.exp !== "number" || payload.exp + this.clockSkewSec < nowSec) {
      throw new OidcError("INVALID_TOKEN", "id_token 已过期");
    }
    if (typeof payload.nbf === "number" && payload.nbf - this.clockSkewSec > nowSec) {
      throw new OidcError("INVALID_TOKEN", "id_token 尚未生效");
    }

    if (payload.nonce !== expectedNonce) {
      throw new OidcError("INVALID_TOKEN", "id_token nonce 不匹配");
    }

    if (typeof payload.sub !== "string" || !payload.sub.trim()) {
      throw new OidcError("INVALID_TOKEN", "id_token 缺少 sub");
    }

    const email =
      typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : null;
    const name =
      typeof payload.name === "string" && payload.name.trim()
        ? payload.name.trim()
        : typeof payload.preferred_username === "string" && payload.preferred_username.trim()
          ? payload.preferred_username.trim()
          : null;

    return {
      sub: payload.sub.trim(),
      email,
      name,
      iss: payload.iss as string,
      aud: aud as string | string[],
      exp: payload.exp,
      nonce: payload.nonce as string,
    };
  }
}
