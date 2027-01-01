import { expect, test } from "bun:test";
import {
  createHmac,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { OidcClient, OidcError } from "../src/oidc";

type Alg = "RS256" | "RS384" | "RS512" | "ES256" | "ES384" | "ES512" | "EdDSA";

interface KeyPair {
  privateKey: KeyObject;
  jwk: Record<string, unknown>;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function rsa(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateKey, jwk: publicKey.export({ format: "jwk" }) as Record<string, unknown> };
}
function ec(namedCurve: "P-256" | "P-384" | "P-521"): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve });
  return { privateKey, jwk: publicKey.export({ format: "jwk" }) as Record<string, unknown> };
}
function ed(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { privateKey, jwk: publicKey.export({ format: "jwk" }) as Record<string, unknown> };
}

const HASH: Record<Alg, string | null> = {
  RS256: "sha256",
  RS384: "sha384",
  RS512: "sha512",
  ES256: "sha256",
  ES384: "sha384",
  ES512: "sha512",
  EdDSA: null,
};

const ISSUER = "http://idp.test/oidc";
const JWKS = ISSUER + "/jwks";
const CLIENT = "nb-web-client";
const NONCE = "nonce-1";

function signJwt(
  alg: string,
  key: KeyObject,
  headerExtra: Record<string, unknown> = {},
  claimsExtra: Record<string, unknown> = {},
  signAs?: Alg,
): string {
  const header = b64url(JSON.stringify({ alg, typ: "JWT", ...headerExtra }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(
    JSON.stringify({
      iss: ISSUER,
      aud: CLIENT,
      sub: "sub-1",
      nonce: NONCE,
      iat: now,
      exp: now + 300,
      ...claimsExtra,
    }),
  );
  const input = Buffer.from(header + "." + payload);
  let sig: Buffer;
  const how = signAs ?? alg;
  if (how.startsWith("ES")) {
    sig = cryptoSign(HASH[how as Alg], input, { key, dsaEncoding: "ieee-p1363" });
  } else if (how === "EdDSA") {
    sig = cryptoSign(null, input, key);
  } else if (how.startsWith("HS")) {
    sig = createHmac("sha256", "shared-secret").update(input).digest();
  } else if (how === "none") {
    sig = Buffer.alloc(0);
  } else {
    sig = cryptoSign(HASH[how as Alg] ?? "sha256", input, key);
  }
  return header + "." + payload + "." + b64url(sig);
}

/** 本地 JWKS 服务替身：按调用次序返回 keys 列表，记录请求次数。 */
function jwksServer(sequence: Record<string, unknown>[][]) {
  let calls = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== JWKS) return new Response("not found", { status: 404 });
    const keys = sequence[Math.min(calls, sequence.length - 1)];
    calls++;
    return Response.json({ keys });
  }) as typeof fetch;
  return { fetchImpl, calls: () => calls };
}

function client(fetchImpl: typeof fetch) {
  return new OidcClient({
    issuer: ISSUER,
    clientId: CLIENT,
    redirectUri: "http://app.test/auth/callback",
    fetchImpl,
  });
}

async function expectInvalid(p: Promise<unknown>) {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(OidcError);
  expect((err as OidcError).code).toBe("INVALID_TOKEN");
}

const keys = {
  rsa: rsa(),
  rsa2: rsa(),
  p256: ec("P-256"),
  p384: ec("P-384"),
  p384b: ec("P-384"),
  p521: ec("P-521"),
  ed: ed(),
};

const cases: [Alg, KeyPair][] = [
  ["RS256", keys.rsa],
  ["RS384", keys.rsa],
  ["RS512", keys.rsa],
  ["ES256", keys.p256],
  ["ES384", keys.p384],
  ["ES512", keys.p521],
  ["EdDSA", keys.ed],
];

for (const [alg, kp] of cases) {
  test(`verifyIdToken accepts ${alg} signed by a matching key (with kid)`, async () => {
    const srv = jwksServer([[{ ...kp.jwk, kid: "k1", use: "sig" }]]);
    const claims = await client(srv.fetchImpl).verifyIdToken(signJwt(alg, kp.privateKey, { kid: "k1" }), JWKS, NONCE);
    expect(claims.sub).toBe("sub-1");
  });
  test(`verifyIdToken accepts ${alg} without kid when exactly one compatible key exists`, async () => {
    const srv = jwksServer([[{ ...kp.jwk, kid: "k1", alg }]]);
    const claims = await client(srv.fetchImpl).verifyIdToken(signJwt(alg, kp.privateKey), JWKS, NONCE);
    expect(claims.sub).toBe("sub-1");
  });
}

test("verifyIdToken rejects alg that does not match key type or curve", async () => {
  const mismatches: [string, KeyPair, Alg][] = [
    // [header alg, published key (also used to sign, with its own native algorithm)]
    ["ES384", keys.p256, "ES256"],
    ["ES256", keys.rsa, "RS256"],
    ["RS256", keys.p256, "ES256"],
    ["ES512", keys.p384, "ES384"],
    ["ES256", keys.p384, "ES384"],
    ["RS384", keys.p384, "ES384"],
    ["EdDSA", keys.p256, "ES256"],
    ["ES256", keys.ed, "EdDSA"],
    ["RS512", keys.ed, "EdDSA"],
  ];
  for (const [alg, published, native] of mismatches) {
    const withKid = jwksServer([[{ ...published.jwk, kid: "k1" }]]);
    await expectInvalid(
      client(withKid.fetchImpl).verifyIdToken(signJwt(alg, published.privateKey, { kid: "k1" }, {}, native), JWKS, NONCE),
    );
    const noKid = jwksServer([[{ ...published.jwk, kid: "k1" }]]);
    await expectInvalid(
      client(noKid.fetchImpl).verifyIdToken(signJwt(alg, published.privateKey, {}, {}, native), JWKS, NONCE),
    );
  }
});

test("verifyIdToken rejects jwk.alg conflicting with header alg", async () => {
  const srv = jwksServer([[{ ...keys.rsa.jwk, kid: "k1", alg: "RS512" }]]);
  await expectInvalid(client(srv.fetchImpl).verifyIdToken(signJwt("RS256", keys.rsa.privateKey, { kid: "k1" }), JWKS, NONCE));
  const ec = jwksServer([[{ ...keys.p384.jwk, kid: "k1", alg: "ES256" }]]);
  await expectInvalid(client(ec.fetchImpl).verifyIdToken(signJwt("ES384", keys.p384.privateKey, { kid: "k1" }), JWKS, NONCE));
});

test("verifyIdToken rejects jwk.use = enc", async () => {
  const srv = jwksServer([[{ ...keys.p384.jwk, kid: "k1", use: "enc" }]]);
  await expectInvalid(client(srv.fetchImpl).verifyIdToken(signJwt("ES384", keys.p384.privateKey, { kid: "k1" }), JWKS, NONCE));
  const noKid = jwksServer([[{ ...keys.rsa.jwk, kid: "k1", use: "enc" }]]);
  await expectInvalid(client(noKid.fetchImpl).verifyIdToken(signJwt("RS256", keys.rsa.privateKey), JWKS, NONCE));
});

test("verifyIdToken without kid rejects when several compatible keys exist", async () => {
  const twoRsa = jwksServer([[{ ...keys.rsa.jwk, kid: "a" }, { ...keys.rsa2.jwk, kid: "b" }]]);
  await expectInvalid(client(twoRsa.fetchImpl).verifyIdToken(signJwt("RS256", keys.rsa.privateKey), JWKS, NONCE));
  const twoEc = jwksServer([[{ ...keys.p384.jwk, kid: "a" }, { ...keys.p384b.jwk, kid: "b" }]]);
  await expectInvalid(client(twoEc.fetchImpl).verifyIdToken(signJwt("ES384", keys.p384.privateKey), JWKS, NONCE));
});

test("verifyIdToken without kid picks the single compatible key among incompatible ones", async () => {
  const srv = jwksServer([[
    { ...keys.rsa.jwk, kid: "r" },
    { ...keys.p256.jwk, kid: "e256" },
    { ...keys.p384.jwk, kid: "e384" },
    { ...keys.ed.jwk, kid: "ed" },
  ]]);
  const claims = await client(srv.fetchImpl).verifyIdToken(signJwt("ES384", keys.p384.privateKey), JWKS, NONCE);
  expect(claims.sub).toBe("sub-1");
});

test("verifyIdToken with kid selects only by kid, never the first key", async () => {
  const srv = jwksServer([[{ ...keys.p384b.jwk, kid: "other" }, { ...keys.p384.jwk, kid: "right" }]]);
  const claims = await client(srv.fetchImpl).verifyIdToken(signJwt("ES384", keys.p384.privateKey, { kid: "right" }), JWKS, NONCE);
  expect(claims.sub).toBe("sub-1");
  const wrong = jwksServer([[{ ...keys.p384b.jwk, kid: "other" }, { ...keys.p384.jwk, kid: "right" }]]);
  await expectInvalid(client(wrong.fetchImpl).verifyIdToken(signJwt("ES384", keys.p384.privateKey, { kid: "other" }), JWKS, NONCE));
});

test("verifyIdToken with unknown kid refreshes JWKS once, then rejects if still missing", async () => {
  const rotated = jwksServer([[{ ...keys.p384b.jwk, kid: "old" }], [{ ...keys.p384.jwk, kid: "new" }]]);
  const claims = await client(rotated.fetchImpl).verifyIdToken(signJwt("ES384", keys.p384.privateKey, { kid: "new" }), JWKS, NONCE);
  expect(claims.sub).toBe("sub-1");
  expect(rotated.calls()).toBe(2);

  const missing = jwksServer([[{ ...keys.p384.jwk, kid: "k1" }]]);
  await expectInvalid(client(missing.fetchImpl).verifyIdToken(signJwt("ES384", keys.p384.privateKey, { kid: "nope" }), JWKS, NONCE));
  expect(missing.calls()).toBe(2);
});

test("verifyIdToken rejects tampered signatures for every algorithm", async () => {
  for (const [alg, kp] of cases) {
    const token = signJwt(alg, kp.privateKey, { kid: "k1" });
    const [h, p, s] = token.split(".");
    const sig = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    sig[sig.length - 1] ^= 0x01;
    const srv = jwksServer([[{ ...kp.jwk, kid: "k1" }]]);
    await expectInvalid(client(srv.fetchImpl).verifyIdToken(`${h}.${p}.${b64url(sig)}`, JWKS, NONCE));
  }
});

test("verifyIdToken rejects alg none and HS256", async () => {
  const none = jwksServer([[{ ...keys.rsa.jwk, kid: "k1" }]]);
  await expectInvalid(client(none.fetchImpl).verifyIdToken(signJwt("none", keys.rsa.privateKey, { kid: "k1" }), JWKS, NONCE));
  const hs = jwksServer([[{ kty: "oct", k: b64url("shared-secret"), kid: "k1" }]]);
  await expectInvalid(client(hs.fetchImpl).verifyIdToken(signJwt("HS256", keys.rsa.privateKey, { kid: "k1" }), JWKS, NONCE));
  for (const alg of ["HS384", "HS512", "RS1", "es384"]) {
    const srv = jwksServer([[{ ...keys.rsa.jwk, kid: "k1" }]]);
    await expectInvalid(client(srv.fetchImpl).verifyIdToken(signJwt(alg, keys.rsa.privateKey, { kid: "k1" }), JWKS, NONCE));
  }
});
