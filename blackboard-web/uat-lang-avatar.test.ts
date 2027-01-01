import http from "node:http";
import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board } from "../mvp/src/board";
import { IdentityStore, identityStorePath } from "../mvp/src/identity";
import { OidcClient } from "../mvp/src/oidc";
import { createAppServer, discover, snapshot } from "./server";

const dirs: string[] = [];
const cleanups: (() => void)[] = [];
function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {}
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const b64url = (input: Buffer | string) =>
  Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

type MockUser = { sub: string; email: string | null; name: string };

function startOidc() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-384" });
  const pubJwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", use: "sig", alg: "ES384" };
  let nextUser: MockUser = { sub: "sub-anders", email: "anders@example.com", name: "Anders Hsueh" };
  const codes = new Map<string, { nonce: string; challenge: string; user: MockUser }>();
  const srv: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      const base = "http://127.0.0.1:" + srv.port;
      if (url.pathname === "/oidc/.well-known/openid-configuration")
        return Response.json({
          issuer: base + "/oidc",
          authorization_endpoint: base + "/oidc/authorize",
          token_endpoint: base + "/oidc/token",
          jwks_uri: base + "/oidc/jwks",
        });
      if (url.pathname === "/oidc/jwks") return Response.json({ keys: [pubJwk] });
      if (url.pathname === "/oidc/authorize") {
        const code = "c" + Math.random().toString(36).slice(2);
        codes.set(code, {
          nonce: url.searchParams.get("nonce")!,
          challenge: url.searchParams.get("code_challenge")!,
          user: { ...nextUser },
        });
        const target = new URL(url.searchParams.get("redirect_uri")!);
        target.searchParams.set("code", code);
        target.searchParams.set("state", url.searchParams.get("state")!);
        return new Response(null, { status: 302, headers: { Location: target.toString() } });
      }
      if (url.pathname === "/oidc/token" && req.method === "POST") {
        const body = new URLSearchParams(await req.text());
        const entry = codes.get(body.get("code") || "");
        if (!entry) return new Response("bad", { status: 400 });
        codes.delete(body.get("code") || "");
        const expected = b64url(createHash("sha256").update(body.get("code_verifier") || "").digest());
        if (expected !== entry.challenge) return new Response("pkce", { status: 400 });
        const now = Math.floor(Date.now() / 1000);
        const header = b64url(JSON.stringify({ alg: "ES384", typ: "JWT", kid: "k1" }));
        const payload = b64url(
          JSON.stringify({
            iss: base + "/oidc",
            aud: "nb-web-client",
            sub: entry.user.sub,
            email: entry.user.email,
            name: entry.user.name,
            nonce: entry.nonce,
            iat: now,
            exp: now + 300,
          }),
        );
        const sig = cryptoSign("sha384", Buffer.from(header + "." + payload), {
          key: privateKey,
          dsaEncoding: "ieee-p1363",
        });
        return Response.json({ id_token: header + "." + payload + "." + b64url(sig), token_type: "Bearer" });
      }
      return new Response("nf", { status: 404 });
    },
  });
  cleanups.push(() => srv.stop(true));
  return {
    issuer: "http://127.0.0.1:" + srv.port + "/oidc",
    setUser(u: MockUser) {
      nextUser = u;
    },
  };
}

function cookies(res: Response): string[] {
  const h = res.headers as unknown as { getSetCookie?: () => string[] };
  return typeof h.getSetCookie === "function" ? h.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
}

async function login(appBase: string, oidc: ReturnType<typeof startOidc>, user: MockUser) {
  oidc.setUser(user);
  const r1 = await fetch(appBase + "/auth/login", { redirect: "manual" });
  const c1 = cookies(r1);
  const r2 = await fetch(r1.headers.get("location")!, { redirect: "manual" });
  const r3 = await fetch(r2.headers.get("location")!, {
    redirect: "manual",
    headers: { Cookie: c1.map((c) => c.split(";")[0]).join("; ") },
  });
  expect(r3.status).toBe(302);
  return cookies(r3).find((c) => c.startsWith("nb_session="))!.split(";")[0];
}

function setup(withAuth = true) {
  const dir = tempDir("nbuat-");
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "index.html"), "<!doctype html><html lang=\"zh-CN\"><body>APP</body></html>");
  const boardPath = join(dir, "board.sqlite");
  const b1 = new Board(boardPath, "alpha");
  cleanups.push(() => b1.close());
  b1.migrate();
  b1.register({ agent: "worker-1", read: ["room"], publish: ["room"] });
  b1.publish("worker-1", { topic: "room", type: "news", summary: "worker post" }, "k1");
  const b2 = new Board(boardPath, "beta");
  cleanups.push(() => b2.close());
  b2.register({ agent: "worker-2", read: ["room"], publish: ["room"] });

  const oidc = startOidc();
  let store: IdentityStore | undefined;
  let auth;
  if (withAuth) {
    store = IdentityStore.open(identityStorePath(boardPath), { boardPath, adminSubs: ["sub-anders"] });
    cleanups.push(() => store!.close());
    const oidcClient = new OidcClient({
      issuer: oidc.issuer,
      clientId: "nb-web-client",
      redirectUri: "http://placeholder/auth/callback",
    });
    auth = { identityStore: store, oidcClient, botIconsDir: resolve(import.meta.dir, "../bot-icons"), projectBoard: b1 };
  }
  const server = createAppServer({ port: 0, dataRoot: dir, projectsFile: "", distDir, auth });
  cleanups.push(() => server.stop(true));
  const appBase = "http://127.0.0.1:" + server.port;
  if (auth) (auth.oidcClient.config as { redirectUri: string }).redirectUri = appBase + "/auth/callback";
  const entries = discover(dir, "");
  return {
    appBase,
    dir,
    store: store!,
    oidc,
    b1,
    alpha: entries.find((e) => e.project === "alpha")!,
    beta: entries.find((e) => e.project === "beta")!,
  };
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PNG2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1, 2]);

async function me(appBase: string, cookie: string) {
  return (await (await fetch(appBase + "/api/me", { headers: { Cookie: cookie } })).json()) as any;
}
async function board(appBase: string, cookie: string, id?: string) {
  const r = await fetch(appBase + "/api/board" + (id ? "?id=" + id : ""), { headers: { Cookie: cookie } });
  expect(r.status).toBe(200);
  return (await r.json()) as { sources: any[]; data: { agents: any[] } | null };
}

test("identity: human members carry avatarUrl + current displayName; rename and avatar change show on next request", async () => {
  const { appBase, oidc, store, alpha } = setup();
  const adminCookie = await login(appBase, oidc, { sub: "sub-anders", email: "anders@example.com", name: "Anders Hsueh" });
  const bobCookie = await login(appBase, oidc, { sub: "sub-bob", email: "bob@example.com", name: "Bob" });
  const admin = await me(appBase, adminCookie);
  const bob = await me(appBase, bobCookie);
  store.grantProject(admin.memberId, bob.memberId, alpha.id);

  let b = await board(appBase, bobCookie);
  let human = b.data!.agents.find((a) => a.agent === admin.memberId)!;
  expect(human.kind).toBe("human");
  expect(human.displayName).toBe("Anders Hsueh");
  expect(human.name).toBe("Anders Hsueh");
  expect(human.displayLabel).toBe("Anders Hsueh (人类)");
  expect(human.avatarUrl).toMatch(new RegExp("^/api/members/" + admin.memberId + "/avatar\\?v=\\d+$"));
  // non-human members get no avatarUrl
  const worker = b.data!.agents.find((a) => a.agent === "worker-1")!;
  expect(worker.avatarUrl).toBeUndefined();
  expect(worker.displayName).toBeUndefined();
  const firstUrl = human.avatarUrl;

  // rename
  const renamed = await fetch(appBase + "/api/me", {
    method: "PATCH",
    headers: { Cookie: adminCookie, Origin: appBase, "X-CSRF-Token": admin.csrfToken, "Content-Type": "application/json" },
    body: JSON.stringify({ displayName: "Anders 老板" }),
  });
  expect(renamed.status).toBe(200);
  // upload custom avatar
  const up = await fetch(appBase + "/api/me/avatar", {
    method: "PUT",
    headers: { Cookie: adminCookie, Origin: appBase, "X-CSRF-Token": admin.csrfToken, "Content-Type": "image/png" },
    body: PNG,
  });
  expect(up.status).toBe(200);

  b = await board(appBase, bobCookie);
  human = b.data!.agents.find((a) => a.agent === admin.memberId)!;
  expect(human.displayName).toBe("Anders 老板");
  expect(human.name).toBe("Anders 老板");
  expect(human.displayLabel).toBe("Anders 老板 (人类)");
  expect(human.avatarUrl).not.toBe(firstUrl);
  const img = await fetch(appBase + human.avatarUrl, { headers: { Cookie: bobCookie } });
  expect(img.status).toBe(200);
  expect(img.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);
  const afterUpload = human.avatarUrl;

  // change avatar again -> version changes
  await Bun.sleep(2);
  const up2 = await fetch(appBase + "/api/me/avatar", {
    method: "PUT",
    headers: { Cookie: adminCookie, Origin: appBase, "X-CSRF-Token": admin.csrfToken, "Content-Type": "image/png" },
    body: PNG2,
  });
  expect(up2.status).toBe(200);
  b = await board(appBase, bobCookie);
  human = b.data!.agents.find((a) => a.agent === admin.memberId)!;
  expect(human.avatarUrl).not.toBe(afterUpload);
  const img2 = await fetch(appBase + human.avatarUrl, { headers: { Cookie: bobCookie } });
  expect(new Uint8Array(await img2.arrayBuffer())).toEqual(PNG2);

  // avatar URL leaks no private data
  expect(human.avatarUrl).not.toContain("anders@example.com");
  expect(human.avatarUrl).not.toContain("sub-anders");
  expect(JSON.stringify(human)).not.toContain("sub-anders");
  expect(JSON.stringify(human)).not.toContain("anders@example.com");
});

test("identity: member avatar endpoint access control (same project 200, other project 403, anonymous 401, disabled 403)", async () => {
  const { appBase, oidc, store, alpha, beta } = setup();
  const adminCookie = await login(appBase, oidc, { sub: "sub-anders", email: "anders@example.com", name: "Anders Hsueh" });
  const bobCookie = await login(appBase, oidc, { sub: "sub-bob", email: "bob@example.com", name: "Bob" });
  const carolCookie = await login(appBase, oidc, { sub: "sub-carol", email: "carol@example.com", name: "Carol" });
  const admin = await me(appBase, adminCookie);
  const bob = await me(appBase, bobCookie);
  const carol = await me(appBase, carolCookie);
  store.grantProject(admin.memberId, bob.memberId, alpha.id);
  store.grantProject(admin.memberId, carol.memberId, beta.id);
  const url = "/api/members/" + admin.memberId + "/avatar";

  // anonymous -> 401
  const anon = await fetch(appBase + url);
  expect(anon.status).toBe(401);
  expect(((await anon.json()) as any).error.code).toBe("UNAUTHENTICATED");

  // admin sees themself; bob shares alpha with admin (admin sees all projects)
  for (const c of [adminCookie, bobCookie]) {
    const r = await fetch(appBase + url + "?v=1", { headers: { Cookie: c } });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-type")).toMatch(/^image\//);
  }
  // bob sees carol? bob: alpha, carol: beta -> 403
  const cross = await fetch(appBase + "/api/members/" + carol.memberId + "/avatar", { headers: { Cookie: bobCookie } });
  expect(cross.status).toBe(403);
  expect(((await cross.json()) as any).error.code).toBe("FORBIDDEN");
  // carol sees bob -> 403
  expect((await fetch(appBase + "/api/members/" + bob.memberId + "/avatar", { headers: { Cookie: carolCookie } })).status).toBe(403);
  // carol sees herself
  expect((await fetch(appBase + "/api/members/" + carol.memberId + "/avatar", { headers: { Cookie: carolCookie } })).status).toBe(200);
  // unknown member -> 404
  const missing = await fetch(appBase + "/api/members/human-nope/avatar", { headers: { Cookie: adminCookie } });
  expect(missing.status).toBe(404);
  expect(((await missing.json()) as any).error.code).toBe("NOT_FOUND");
  // non-GET -> rejected
  expect((await fetch(appBase + url, { method: "DELETE", headers: { Cookie: adminCookie } })).status).toBe(403);

  // disabled viewer -> 403 MEMBER_DISABLED
  store.disableMember(admin.memberId, bob.memberId);
  const dis = await fetch(appBase + url, { headers: { Cookie: bobCookie } });
  expect(dis.status).toBe(403);
  expect(((await dis.json()) as any).error.code).toBe("MEMBER_DISABLED");
});

test("no identity / no Logto: legacy snapshot keeps default icon and original names (no avatarUrl)", async () => {
  const { appBase, alpha } = setup(false);
  const r = await fetch(appBase + "/api/board");
  expect(r.status).toBe(200);
  const body = (await r.json()) as { data: { agents: any[] } };
  expect(body.data.agents.length).toBeGreaterThan(0);
  for (const a of body.data.agents) {
    expect(a.avatarUrl).toBeUndefined();
    expect(a.displayName).toBeUndefined();
  }
  expect((await fetch(appBase + "/api/members/human-x/avatar")).status).toBe(404);
  const snap = snapshot(alpha);
  expect(snap.agents.every((a) => a.avatarUrl === undefined)).toBe(true);
});

test("lang: first HTML served by the server and source index.html declare zh-CN with a Chinese title", async () => {
  const src = await Bun.file(resolve(import.meta.dir, "src/index.html")).text();
  expect(src).toContain('<html lang="zh-CN" translate="no">');
  expect(src).toContain("<title>Blackboard · 协作观察台</title>");
  const { appBase } = setup(false);
  // dist fixture here is irrelevant; check the fallback HTML when dist/index.html is missing
  const authSetup = setup(true);
  const adminCookie = await login(authSetup.appBase, authSetup.oidc, { sub: "sub-anders", email: null, name: "Anders" });
  const spa = await fetch(authSetup.appBase + "/settings", { headers: { Cookie: adminCookie } });
  expect(spa.status).toBe(200);
  // setup writes a fixture index.html; the built-in fallback is checked in source below
  const { renameSync } = await import("node:fs");
  renameSync(join(authSetup.dir, "dist", "index.html"), join(authSetup.dir, "dist", "index.moved"));
  const fallback = await fetch(authSetup.appBase + "/settings", { headers: { Cookie: adminCookie } });
  expect(fallback.status).toBe(200);
  expect(await fallback.text()).toBe('<!doctype html><html lang="zh-CN"><body>Blackboard</body></html>');
  const home = await fetch(appBase + "/");
  expect(await home.text()).toContain('<html lang="zh-CN">');
});
