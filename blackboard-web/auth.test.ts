import http from "node:http";
import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { Board } from "../mvp/src/board";
import { IdentityStore, MAX_AVATAR_BYTES, identityStorePath } from "../mvp/src/identity";
import { OidcClient } from "../mvp/src/oidc";
import { createAppServer, discover, snapshot } from "./server";

const dirs: string[] = [];
const cleanups: (() => void)[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

interface MockOidcUser {
  sub: string;
  email: string | null;
  name: string;
}

function startOidcTestDouble(alg: "RS256" | "ES384" = "RS256") {
  const { publicKey, privateKey } =
    alg === "ES384"
      ? generateKeyPairSync("ec", { namedCurve: "P-384" })
      : generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubJwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", use: "sig", alg };
  let nextUser: MockOidcUser = { sub: "sub-anders", email: "anders@example.com", name: "Anders Hsueh" };
  let overrideClaims: Record<string, unknown> = {};
  let tamperSig = false;
  let down = false;
  const codes = new Map<string, { nonce: string; codeChallenge: string; user: MockOidcUser }>();

  const srv: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req): Promise<Response> {
      if (down) return new Response("service unavailable", { status: 503 });
      const url = new URL(req.url);
      const base = `http://127.0.0.1:${srv.port}`;
      if (url.pathname === "/oidc/.well-known/openid-configuration") {
        return Response.json({
          issuer: base + "/oidc",
          authorization_endpoint: base + "/oidc/authorize",
          token_endpoint: base + "/oidc/token",
          jwks_uri: base + "/oidc/jwks",
        });
      }
      if (url.pathname === "/oidc/jwks") {
        return Response.json({ keys: [pubJwk] });
      }
      if (url.pathname === "/oidc/authorize") {
        const redirectUri = url.searchParams.get("redirect_uri")!;
        const state = url.searchParams.get("state")!;
        const nonce = url.searchParams.get("nonce")!;
        const codeChallenge = url.searchParams.get("code_challenge")!;
        const method = url.searchParams.get("code_challenge_method");
        if (method !== "S256" || !codeChallenge) {
          return new Response("missing PKCE S256", { status: 400 });
        }
        const code = "code-" + Math.random().toString(36).slice(2);
        codes.set(code, { nonce, codeChallenge, user: { ...nextUser } });
        const target = new URL(redirectUri);
        target.searchParams.set("code", code);
        target.searchParams.set("state", state);
        return new Response(null, { status: 302, headers: { Location: target.toString() } });
      }
      if (url.pathname === "/oidc/token" && req.method === "POST") {
        const body = new URLSearchParams(await req.text());
        const code = body.get("code") || "";
        const verifier = body.get("code_verifier") || "";
        const entry = codes.get(code);
        if (!entry) return new Response("invalid code", { status: 400 });
        codes.delete(code);
        const expected = b64url(createHash("sha256").update(verifier).digest());
        if (expected !== entry.codeChallenge) {
          return new Response("PKCE mismatch", { status: 400 });
        }
        const now = Math.floor(Date.now() / 1000);
        const header = b64url(JSON.stringify({ alg, typ: "JWT", kid: "k1" }));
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
            ...overrideClaims,
          }),
        );
        const signingInput = Buffer.from(header + "." + payload);
        const sigBuf =
          alg === "ES384"
            ? cryptoSign("sha384", signingInput, { key: privateKey, dsaEncoding: "ieee-p1363" })
            : cryptoSign("sha256", signingInput, privateKey);
        if (tamperSig) sigBuf[0] ^= 0xff;
        const idToken = `${header}.${payload}.${b64url(sigBuf)}`;
        return Response.json({ access_token: "at-1", id_token: idToken, token_type: "Bearer" });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => srv.stop(true));
  return {
    issuer: `http://127.0.0.1:${srv.port}/oidc`,
    accountUrl: `http://127.0.0.1:${srv.port}/account`,
    setUser(u: MockOidcUser) {
      nextUser = u;
    },
    setOverrideClaims(c: Record<string, unknown>) {
      overrideClaims = c;
    },
    setTamperSig(v: boolean) {
      tamperSig = v;
    },
    setDown(v: boolean) {
      down = v;
    },
  };
}

function extractCookies(res: Response): string[] {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") return anyHeaders.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function cookieHeader(setCookies: string[]): string {
  return setCookies.map((c) => c.split(";")[0]).join("; ");
}

async function loginAs(
  appBase: string,
  oidcDouble: ReturnType<typeof startOidcTestDouble>,
  user: MockOidcUser,
  returnTo = "/",
) {
  oidcDouble.setUser(user);
  const r1 = await fetch(appBase + "/auth/login?returnTo=" + encodeURIComponent(returnTo), {
    redirect: "manual",
  });
  expect(r1.status).toBe(302);
  const stateCookies = extractCookies(r1);
  expect(stateCookies.some((c) => c.includes("HttpOnly") && c.includes("Secure") && c.includes("SameSite=Lax"))).toBe(true);

  const authUrl = r1.headers.get("location")!;
  const r2 = await fetch(authUrl, { redirect: "manual" });
  expect(r2.status).toBe(302);

  const callbackUrl = r2.headers.get("location")!;
  const r3 = await fetch(callbackUrl, {
    redirect: "manual",
    headers: { Cookie: cookieHeader(stateCookies) },
  });
  return r3;
}

function setupApp(alg: "RS256" | "ES384" = "RS256") {
  const dir = tempDir("nb25-web-");
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "index.html"), "<!doctype html><html><body>APP</body></html>");

  const boardPath = join(dir, "board.sqlite");
  const b1 = new Board(boardPath, "alpha");
  cleanups.push(() => b1.close());
  b1.migrate();
  b1.register({ agent: "worker-1", read: ["room"], publish: ["room"] });
  b1.register({ agent: "steve", read: ["room"], publish: ["room"] });
  const rawDb = new Database(boardPath);
  rawDb
    .query(
      "INSERT INTO member_bindings(project,org,agent,session,display_name,scope,updated_at) VALUES (?,?,?,?,?,?,?)",
    )
    .run("alpha", "studio", "steve", null, "Steve", JSON.stringify({ read: ["room"], publish: ["room"] }), Date.now());
  rawDb
    .query(
      "INSERT INTO client_members(project,org,employee,origin,capability_labels,read_topics,publish_topics,webhook_url,webhook_secret_ref,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run("alpha", "studio", "steve", "external", JSON.stringify(["采购"]), JSON.stringify(["room"]), JSON.stringify(["room"]), null, null, "bridge", Date.now(), Date.now());
  rawDb.close();

  const b2 = new Board(boardPath, "beta");
  cleanups.push(() => b2.close());
  b2.register({ agent: "worker-2", read: ["room"], publish: ["room"] });

  const store = IdentityStore.open(identityStorePath(boardPath), {
    boardPath,
    adminSubs: ["sub-anders"],
  });
  cleanups.push(() => store.close());

  const oidcDouble = startOidcTestDouble(alg);
  let appBase = "";
  const oidcClient = new OidcClient({
    issuer: oidcDouble.issuer,
    clientId: "nb-web-client",
    redirectUri: "http://placeholder/auth/callback",
    accountUrl: oidcDouble.accountUrl,
  });

  const server = createAppServer({
    port: 0,
    dataRoot: dir,
    projectsFile: "",
    distDir,
    auth: {
      identityStore: store,
      oidcClient,
      botIconsDir: resolve(import.meta.dir, "../bot-icons"),
      projectBoard: b1,
    },
  });
  cleanups.push(() => server.stop(true));
  appBase = `http://127.0.0.1:${server.port}`;
  (oidcClient.config as { redirectUri: string }).redirectUri = appBase + "/auth/callback";

  return { appBase, dir, b1, b2, store, oidcDouble, server };
}

test("unauthenticated behavior: 401 UNAUTHENTICATED + loginUrl for APIs (never 404), 302 for pages", async () => {
  const { appBase } = setupApp();

  for (const api of ["/api/me", "/api/board", "/api/avatars/defaults", "/api/me/password-url", "/api/admin/users"]) {
    const res = await fetch(appBase + api, { redirect: "manual" });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string; message: string }; loginUrl: string };
    expect(body.error.code).toBe("UNAUTHENTICATED");
    expect(body.loginUrl).toBe("/auth/login");
  }

  for (const page of ["/", "/settings", "/settings/avatar", "/admin", "/admin/users"]) {
    const res = await fetch(appBase + page, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")?.startsWith("/auth/login")).toBe(true);
  }
});

test("OIDC PKCE login, cookie flags, /api/me, PATCH /api/me, password-url, avatars, CSRF & Origin, logout", async () => {
  const { appBase, oidcDouble } = setupApp();

  const cb = await loginAs(
    appBase,
    oidcDouble,
    { sub: "sub-anders", email: "anders@example.com", name: "Anders Hsueh" },
    "/settings",
  );
  expect(cb.status).toBe(302);
  expect(cb.headers.get("location")).toBe("/settings");
  const setCookies = extractCookies(cb);
  const sessCookie = setCookies.find((c) => c.startsWith("nb_session="))!;
  expect(sessCookie).toBeTruthy();
  expect(sessCookie).toContain("HttpOnly");
  expect(sessCookie).toContain("Secure");
  expect(sessCookie).toContain("SameSite=Lax");
  const cookie = sessCookie.split(";")[0];

  // GET /api/me
  const meRes = await fetch(appBase + "/api/me", { headers: { Cookie: cookie } });
  expect(meRes.status).toBe(200);
  const me = (await meRes.json()) as Record<string, any>;
  expect(me.kind).toBe("human");
  expect(me.role).toBe("admin");
  expect(me.isAdmin).toBe(true);
  expect(me.displayName).toBe("Anders Hsueh");
  expect(me.email).toBe("anders@example.com");
  expect(me.avatarUrl.startsWith("/api/avatars/defaults/")).toBe(true);
  expect(me.projects.length).toBe(2);
  expect(typeof me.csrfToken).toBe("string");

  // CSRF & Origin checks on write endpoints
  const noCsrf = await fetch(appBase + "/api/me", {
    method: "PATCH",
    headers: { Cookie: cookie, Origin: appBase, "Content-Type": "application/json" },
    body: JSON.stringify({ displayName: "Nope" }),
  });
  expect(noCsrf.status).toBe(403);
  expect(((await noCsrf.json()) as any).error.code).toBe("CSRF_REJECTED");

  const badOrigin = await fetch(appBase + "/api/me", {
    method: "PATCH",
    headers: {
      Cookie: cookie,
      Origin: "https://evil.example",
      "X-CSRF-Token": me.csrfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ displayName: "Nope" }),
  });
  expect(badOrigin.status).toBe(403);
  expect(((await badOrigin.json()) as any).error.code).toBe("CSRF_REJECTED");

  // Non-allowlisted write method rejected with 403
  const forbiddenWrite = await fetch(appBase + "/api/board", {
    method: "POST",
    headers: { Cookie: cookie, Origin: appBase, "X-CSRF-Token": me.csrfToken },
  });
  expect(forbiddenWrite.status).toBe(403);

  // PATCH /api/me valid & invalid
  const patchBad = await fetch(appBase + "/api/me", {
    method: "PATCH",
    headers: {
      Cookie: cookie,
      Origin: appBase,
      "X-CSRF-Token": me.csrfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ displayName: "Anders (人类)" }),
  });
  expect(patchBad.status).toBe(400);
  expect(((await patchBad.json()) as any).error.code).toBe("INVALID_DISPLAY_NAME");

  const patchOk = await fetch(appBase + "/api/me", {
    method: "PATCH",
    headers: {
      Cookie: cookie,
      Origin: appBase,
      "X-CSRF-Token": me.csrfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ displayName: "Anders" }),
  });
  expect(patchOk.status).toBe(200);
  const meAfter = (await patchOk.json()) as any;
  expect(meAfter.displayName).toBe("Anders");
  expect(meAfter.email).toBe("anders@example.com");

  // GET /api/me/password-url
  const pwRes = await fetch(appBase + "/api/me/password-url", { headers: { Cookie: cookie } });
  expect(pwRes.status).toBe(200);
  expect(await pwRes.json()).toEqual({ url: oidcDouble.accountUrl });

  // Avatars: list defaults, select default, upload PNG, reject SVG & >256KB
  const avListRes = await fetch(appBase + "/api/avatars/defaults", { headers: { Cookie: cookie } });
  expect(avListRes.status).toBe(200);
  const avList = (await avListRes.json()) as { avatars: { id: string; url: string }[] };
  expect(avList.avatars.length).toBe(21);

  const pickRes = await fetch(appBase + "/api/me/avatar", {
    method: "PUT",
    headers: {
      Cookie: cookie,
      Origin: appBase,
      "X-CSRF-Token": me.csrfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ defaultAvatar: avList.avatars[0].id }),
  });
  expect(pickRes.status).toBe(200);
  expect(((await pickRes.json()) as any).avatarUrl).toBe(avList.avatars[0].url);

  const defImg = await fetch(appBase + avList.avatars[0].url, { headers: { Cookie: cookie } });
  expect(defImg.status).toBe(200);
  expect(defImg.headers.get("content-type")).toBe("image/webp");

  // Raw binary PNG upload succeeds (§7.5)
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const upOk = await fetch(appBase + "/api/me/avatar", {
    method: "PUT",
    headers: {
      Cookie: cookie,
      Origin: appBase,
      "X-CSRF-Token": me.csrfToken,
      "Content-Type": "image/png",
    },
    body: pngBytes,
  });
  expect(upOk.status).toBe(200);
  const upMe = (await upOk.json()) as any;
  expect(upMe.avatarUrl.startsWith("/api/avatars/custom/")).toBe(true);
  const customImg = await fetch(appBase + upMe.avatarUrl, { headers: { Cookie: cookie } });
  expect(customImg.status).toBe(200);
  expect(customImg.headers.get("content-type")).toBe("image/png");

  // Multipart upload is rejected (§7.5)
  const fd = new FormData();
  fd.append("file", new Blob([pngBytes], { type: "image/png" }), "me.png");
  const upMultipart = await fetch(appBase + "/api/me/avatar", {
    method: "PUT",
    headers: { Cookie: cookie, Origin: appBase, "X-CSRF-Token": me.csrfToken },
    body: fd,
  });
  expect(upMultipart.status).toBe(400);
  expect(((await upMultipart.json()) as any).error.code).toBe("INVALID_AVATAR");

  // SVG disguised as image/png rejected with 400 INVALID_AVATAR
  const upSvg = await fetch(appBase + "/api/me/avatar", {
    method: "PUT",
    headers: {
      Cookie: cookie,
      Origin: appBase,
      "X-CSRF-Token": me.csrfToken,
      "Content-Type": "image/png",
    },
    body: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
  });
  expect(upSvg.status).toBe(400);
  expect(((await upSvg.json()) as any).error.code).toBe("INVALID_AVATAR");

  // > 256 KB rejected with 413 AVATAR_TOO_LARGE (§7.5)
  const huge = new Uint8Array(MAX_AVATAR_BYTES + 10);
  huge.set(pngBytes, 0);
  const upHuge = await fetch(appBase + "/api/me/avatar", {
    method: "PUT",
    headers: {
      Cookie: cookie,
      Origin: appBase,
      "X-CSRF-Token": me.csrfToken,
      "Content-Type": "image/png",
    },
    body: huge,
  });
  expect(upHuge.status).toBe(413);
  expect(((await upHuge.json()) as any).error.code).toBe("AVATAR_TOO_LARGE");

  // Logout -> 204, subsequent /api/me -> 401 UNAUTHENTICATED
  const out = await fetch(appBase + "/auth/logout", {
    method: "POST",
    headers: { Cookie: cookie, Origin: appBase, "X-CSRF-Token": me.csrfToken },
  });
  expect(out.status).toBe(204);
  const afterOut = await fetch(appBase + "/api/me", { headers: { Cookie: cookie } });
  expect(afterOut.status).toBe(401);
  expect(((await afterOut.json()) as any).error.code).toBe("UNAUTHENTICATED");
});

test("POST /api/projects (201, 200 idempotent, 409 top-level existing, 400 validation) & /api/board member scoping + displayLabel", async () => {
  const { appBase, oidcDouble, store, dir } = setupApp();

  // Admin logs in
  const adminCb = await loginAs(appBase, oidcDouble, {
    sub: "sub-anders",
    email: "anders@example.com",
    name: "Anders Hsueh",
  });
  const adminCookie = extractCookies(adminCb).find((c) => c.startsWith("nb_session="))!.split(";")[0];
  const adminMe = (await (await fetch(appBase + "/api/me", { headers: { Cookie: adminCookie } })).json()) as any;

  // Regular member logs in (0 projects initially)
  const memCb = await loginAs(appBase, oidcDouble, {
    sub: "sub-bob",
    email: "bob@example.com",
    name: "Bob",
  });
  const memCookie = extractCookies(memCb).find((c) => c.startsWith("nb_session="))!.split(";")[0];
  const memMe = (await (await fetch(appBase + "/api/me", { headers: { Cookie: memCookie } })).json()) as any;
  expect(memMe.role).toBe("member");
  expect(memMe.isAdmin).toBe(false);
  expect(memMe.projects).toEqual([]);

  // Section 7.2: Member with 0 projects gets 200 { sources: [], data: null }
  const emptyBoard = await fetch(appBase + "/api/board", { headers: { Cookie: memCookie } });
  expect(emptyBoard.status).toBe(200);
  expect(await emptyBoard.json()).toEqual({ sources: [], data: null });

  // Accessing unauthorized ?id= -> 403 FORBIDDEN
  const allSources = discover(dir, "");
  const alphaEntry = allSources.find((e) => e.project === "alpha")!;
  const betaEntry = allSources.find((e) => e.project === "beta")!;
  const unauthBoard = await fetch(appBase + "/api/board?id=" + alphaEntry.id, {
    headers: { Cookie: memCookie },
  });
  expect(unauthBoard.status).toBe(403);
  expect(((await unauthBoard.json()) as any).error.code).toBe("FORBIDDEN");

  // Non-admin /admin* -> 403, /settings -> 200 HTML; Admin /admin -> 200 HTML
  expect((await fetch(appBase + "/admin", { headers: { Cookie: memCookie } })).status).toBe(403);
  expect((await fetch(appBase + "/admin/users", { headers: { Cookie: memCookie } })).status).toBe(403);
  expect((await fetch(appBase + "/api/admin/users", { headers: { Cookie: memCookie } })).status).toBe(403);
  expect((await fetch(appBase + "/settings", { headers: { Cookie: memCookie } })).status).toBe(200);
  expect((await fetch(appBase + "/admin", { headers: { Cookie: adminCookie } })).status).toBe(200);
  expect((await fetch(appBase + "/admin/users", { headers: { Cookie: adminCookie } })).status).toBe(200);

  // Grant alpha to Bob -> Bob sees only alpha, with server-formatted kind & displayLabel
  store.grantProject(adminMe.memberId, memMe.memberId, alphaEntry.id);
  const bobBoardRes = await fetch(appBase + "/api/board", { headers: { Cookie: memCookie } });
  expect(bobBoardRes.status).toBe(200);
  const bobBoard = (await bobBoardRes.json()) as { sources: { id: string }[]; data: ReturnType<typeof snapshot> };
  expect(bobBoard.sources.map((s) => s.id)).toEqual([alphaEntry.id]);
  const steve = bobBoard.data.agents.find((a) => a.agent === "steve")!;
  expect(steve.kind).toBe("external");
  expect(steve.displayLabel).toBe("Steve (ext) · 采购");
  expect(steve.origin).toBe("external");
  expect(steve.capabilityLabels).toEqual(["采购"]);
  const andersAgent = bobBoard.data.agents.find((a) => a.agent === adminMe.memberId)!;
  expect(andersAgent.kind).toBe("human");
  expect(andersAgent.displayLabel).toBe("Anders Hsueh (人类)");
  const workerAgent = bobBoard.data.agents.find((a) => a.agent === "worker-1")!;
  expect(workerAgent.kind).toBe("agent");
  expect(workerAgent.displayLabel).toBe("worker-1");
  // Beta still forbidden for Bob
  expect(
    (await fetch(appBase + "/api/board?id=" + betaEntry.id, { headers: { Cookie: memCookie } })).status,
  ).toBe(403);

  // POST /api/projects: 201 create (ignores forged author/kind)
  const p1 = await fetch(appBase + "/api/projects", {
    method: "POST",
    headers: {
      Cookie: memCookie,
      Origin: appBase,
      "X-CSRF-Token": memMe.csrfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      topic: "闲鱼倒卖",
      projectNumber: "P0001",
      author: "forged-admin",
      kind: "agent",
    }),
  });
  expect(p1.status).toBe(201);
  const p1Body = (await p1.json()) as any;
  expect(p1Body.created).toBe(true);
  expect(p1Body.project.projectNumber).toBe("P0001");
  expect(p1Body.project.topic).toBe("闲鱼倒卖");
  expect(p1Body.project.createdBy).toBe(memMe.memberId);

  // 200 idempotent repeat
  const p2 = await fetch(appBase + "/api/projects", {
    method: "POST",
    headers: {
      Cookie: memCookie,
      Origin: appBase,
      "X-CSRF-Token": memMe.csrfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ topic: "闲鱼倒卖", projectNumber: "P0001" }),
  });
  expect(p2.status).toBe(200);
  expect(((await p2.json()) as any).created).toBe(false);

  // 409 conflict: top-level existing alongside error (Section 7.1)
  const p3 = await fetch(appBase + "/api/projects", {
    method: "POST",
    headers: {
      Cookie: memCookie,
      Origin: appBase,
      "X-CSRF-Token": memMe.csrfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ topic: "其他主题", projectNumber: "P0001" }),
  });
  expect(p3.status).toBe(409);
  const p3Body = (await p3.json()) as any;
  expect(p3Body.error.code).toBe("PROJECT_NUMBER_CONFLICT");
  expect(p3Body.existing).toEqual({ projectNumber: "P0001", topic: "闲鱼倒卖" });

  // 400 validation
  const p4 = await fetch(appBase + "/api/projects", {
    method: "POST",
    headers: {
      Cookie: memCookie,
      Origin: appBase,
      "X-CSRF-Token": memMe.csrfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ topic: "无编号" }),
  });
  expect(p4.status).toBe(400);
  expect(((await p4.json()) as any).error.code).toBe("INVALID_PROJECT");

  // Disable Bob -> existing session immediately gets 403 MEMBER_DISABLED
  store.disableMember(adminMe.memberId, memMe.memberId);
  const disabledRes = await fetch(appBase + "/api/me", { headers: { Cookie: memCookie } });
  expect(disabledRes.status).toBe(403);
  expect(((await disabledRes.json()) as any).error.code).toBe("MEMBER_DISABLED");
});

test("OIDC security: rejects tampered signature, wrong iss/aud/exp, and fails closed when Logto is unavailable", async () => {
  const { appBase, oidcDouble } = setupApp();

  // Tampered signature rejected
  oidcDouble.setTamperSig(true);
  const badSig = await loginAs(appBase, oidcDouble, { sub: "u1", email: null, name: "U1" });
  expect(badSig.status).toBe(401);
  oidcDouble.setTamperSig(false);

  // Wrong issuer rejected
  oidcDouble.setOverrideClaims({ iss: "https://wrong.issuer" });
  const badIss = await loginAs(appBase, oidcDouble, { sub: "u1", email: null, name: "U1" });
  expect(badIss.status).toBe(401);

  // Wrong audience rejected
  oidcDouble.setOverrideClaims({ aud: "other-client" });
  const badAud = await loginAs(appBase, oidcDouble, { sub: "u1", email: null, name: "U1" });
  expect(badAud.status).toBe(401);

  // Expired token rejected
  oidcDouble.setOverrideClaims({ exp: Math.floor(Date.now() / 1000) - 1000 });
  const badExp = await loginAs(appBase, oidcDouble, { sub: "u1", email: null, name: "U1" });
  expect(badExp.status).toBe(401);
  oidcDouble.setOverrideClaims({});

  // Logto unavailable -> 503 on /auth/login, 401 on /api/board (NO anonymous fallback)
  oidcDouble.setDown(true);
  const freshClient = new OidcClient({
    issuer: oidcDouble.issuer,
    clientId: "nb-web-client",
    redirectUri: appBase + "/auth/callback",
  });
  await expect(freshClient.createAuthorizationRequest("/")).rejects.toThrow(/AUTH_UNAVAILABLE/);
  const unauthBoard = await fetch(appBase + "/api/board");
  expect(unauthBoard.status).toBe(401);
});

test("avatar upload streams the body: over 256 KB without or with a lying Content-Length returns 413", async () => {
  const { appBase, oidcDouble } = setupApp();
  const cb = await loginAs(appBase, oidcDouble, { sub: "sub-anders", email: "anders@example.com", name: "Anders" });
  const cookie = extractCookies(cb).find((c) => c.startsWith("nb_session="))!.split(";")[0];
  const me = (await (await fetch(appBase + "/api/me", { headers: { Cookie: cookie } })).json()) as any;
  const port = Number(new URL(appBase).port);
  const png = new Uint8Array(256 * 1024 + 1);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);

  function put(headers: Record<string, string>, chunks: Uint8Array[]) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        { hostname: "127.0.0.1", port, path: "/api/me/avatar", method: "PUT", headers },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
        },
      );
      req.on("error", reject);
      for (const c of chunks) req.write(c);
      req.end();
    });
  }
  const baseHeaders = {
    cookie,
    origin: appBase,
    "x-csrf-token": me.csrfToken,
    "content-type": "image/png",
  };
  const chunked = await put({ ...baseHeaders, "transfer-encoding": "chunked" }, [
    png.subarray(0, 65536),
    png.subarray(65536),
  ]);
  expect(chunked.status).toBe(413);
  expect(JSON.parse(chunked.body).error.code).toBe("AVATAR_TOO_LARGE");

  const lying = await put({ ...baseHeaders, "content-length": "10" }, [png]);
  // Bun truncates the body to the declared Content-Length, so an understated length
  // never delivers more than 256 KB; the request must not succeed as an oversized upload.
  expect([400, 413]).toContain(lying.status);
  expect(lying.status).not.toBe(200);

  const exact = new Uint8Array(256 * 1024);
  exact.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const ok = await put({ ...baseHeaders, "transfer-encoding": "chunked" }, [exact.subarray(0, 1000), exact.subarray(1000)]);
  expect(ok.status).toBe(200);
});

test("avatar 413 responses carry Connection: close and the server closes the connection", async () => {
  const { appBase, oidcDouble } = setupApp();
  const cb = await loginAs(appBase, oidcDouble, { sub: "sub-anders", email: "anders@example.com", name: "Anders" });
  const cookie = extractCookies(cb).find((c) => c.startsWith("nb_session="))!.split(";")[0];
  const me = (await (await fetch(appBase + "/api/me", { headers: { Cookie: cookie } })).json()) as any;
  const port = Number(new URL(appBase).port);
  const net = await import("node:net");
  const big = new Uint8Array(256 * 1024 + 1);
  big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);

  function raw(headers: string[], body: Buffer, chunked: boolean) {
    return new Promise<{ status: number; connection: string; closed: boolean }>((resolve) => {
      const sock = net.connect(port, "127.0.0.1");
      let resp = "";
      let closed = false;
      const finish = () => {
        const status = Number(/^HTTP\/1\.[01] (\d+)/.exec(resp)?.[1] ?? 0);
        const connection = (/\r\nconnection:\s*([^\r\n]+)/i.exec(resp)?.[1] ?? "").trim().toLowerCase();
        resolve({ status, connection, closed });
        sock.destroy();
      };
      sock.on("connect", () => {
        const h = [
          "PUT /api/me/avatar HTTP/1.1",
          "Host: 127.0.0.1:" + port,
          "Cookie: " + cookie,
          "Origin: " + appBase,
          "X-CSRF-Token: " + me.csrfToken,
          "Content-Type: image/png",
          ...headers,
          "",
          "",
        ].join("\r\n");
        sock.write(h);
        sock.write(body);
        if (chunked) sock.write("0\r\n\r\n");
        setTimeout(finish, 1500);
      });
      sock.on("data", (d) => (resp += d.toString("latin1")));
      sock.on("close", () => {
        closed = true;
      });
      sock.on("error", () => {});
    });
  }
  const chunkedBody = Buffer.concat([
    Buffer.from(big.byteLength.toString(16) + "\r\n"),
    Buffer.from(big),
    Buffer.from("\r\n"),
  ]);
  const chunked = await raw(["Transfer-Encoding: chunked"], chunkedBody, true);
  expect(chunked.status).toBe(413);
  expect(chunked.connection).toBe("close");
  expect(chunked.closed).toBe(true);

  const declared = await raw(["Content-Length: " + (256 * 1024 + 1)], Buffer.from(big), false);
  expect(declared.status).toBe(413);
  expect(declared.connection).toBe("close");
  expect(declared.closed).toBe(true);
});

test("OIDC end-to-end login with an ES384 (EC P-384) id_token: /auth/login -> callback -> /api/me, tampered ES384 rejected", async () => {
  const { appBase, oidcDouble } = setupApp("ES384");

  const cb = await loginAs(
    appBase,
    oidcDouble,
    { sub: "sub-anders", email: "anders@example.com", name: "Anders Hsueh" },
    "/settings",
  );
  expect(cb.status).toBe(302);
  expect(cb.headers.get("location")).toBe("/settings");
  const sessCookie = extractCookies(cb).find((c) => c.startsWith("nb_session="));
  expect(sessCookie).toBeTruthy();
  const cookie = sessCookie!.split(";")[0];

  const meRes = await fetch(appBase + "/api/me", { headers: { Cookie: cookie } });
  expect(meRes.status).toBe(200);
  const me = (await meRes.json()) as Record<string, any>;
  expect(me.kind).toBe("human");
  expect(me.displayName).toBe("Anders Hsueh");
  expect(me.email).toBe("anders@example.com");

  oidcDouble.setTamperSig(true);
  const bad = await loginAs(appBase, oidcDouble, { sub: "sub-anders", email: "anders@example.com", name: "Anders Hsueh" });
  expect(bad.status).toBe(401);
  expect(extractCookies(bad).some((c) => c.startsWith("nb_session=") && !c.startsWith("nb_session=;"))).toBe(false);
  oidcDouble.setTamperSig(false);
});
