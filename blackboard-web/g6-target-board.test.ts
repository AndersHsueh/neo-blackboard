import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { Board } from "../mvp/src/board";
import { IdentityStore } from "../mvp/src/identity";
import { Membership } from "../mvp/src/neo/membership";
import { OidcClient } from "../mvp/src/oidc";
import { createAppServer, discover } from "./server";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { NewProjectDialog } from "./src/NewProjectDialog";

const dirs: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {}
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "nb33-g6-"));
  dirs.push(dir);
  return dir;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function startOidc() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubJwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", use: "sig", alg: "RS256" };
  let user = { sub: "sub-anders", email: "anders@example.com", name: "Anders" };
  const codes = new Map<string, { nonce: string; challenge: string; user: typeof user }>();
  const srv: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const base = "http://127.0.0.1:" + srv.port;
      if (url.pathname === "/oidc/.well-known/openid-configuration") {
        return Response.json({
          issuer: base + "/oidc",
          authorization_endpoint: base + "/oidc/authorize",
          token_endpoint: base + "/oidc/token",
          jwks_uri: base + "/oidc/jwks",
        });
      }
      if (url.pathname === "/oidc/jwks") return Response.json({ keys: [pubJwk] });
      if (url.pathname === "/oidc/authorize") {
        const redirectUri = url.searchParams.get("redirect_uri")!;
        const target = new URL(redirectUri);
        const code = "code-" + Math.random().toString(36).slice(2);
        codes.set(code, {
          nonce: url.searchParams.get("nonce")!,
          challenge: url.searchParams.get("code_challenge")!,
          user: { ...user },
        });
        target.searchParams.set("code", code);
        target.searchParams.set("state", url.searchParams.get("state")!);
        return new Response(null, { status: 302, headers: { Location: target.toString() } });
      }
      if (url.pathname === "/oidc/token" && req.method === "POST") {
        const body = new URLSearchParams(await req.text());
        const entry = codes.get(body.get("code") || "");
        if (!entry) return new Response("bad", { status: 400 });
        const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" }));
        const payload = b64url(
          JSON.stringify({
            iss: base + "/oidc",
            aud: "nb-web-client",
            sub: entry.user.sub,
            email: entry.user.email,
            name: entry.user.name,
            nonce: entry.nonce,
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 300,
          }),
        );
        const sig = cryptoSign("sha256", Buffer.from(header + "." + payload), privateKey);
        return Response.json({
          access_token: "at",
          id_token: header + "." + payload + "." + b64url(sig),
          token_type: "Bearer",
        });
      }
      return new Response("no", { status: 404 });
    },
  });
  cleanups.push(() => srv.stop(true));
  return {
    issuer: "http://127.0.0.1:" + srv.port + "/oidc",
    accountUrl: "http://127.0.0.1:" + srv.port + "/account",
    setUser(next: typeof user) {
      user = next;
    },
  };
}

function cookies(res: Response): string[] {
  const h = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  const one = res.headers.get("set-cookie");
  return one ? [one] : [];
}

async function login(appBase: string, oidc: ReturnType<typeof startOidc>, sub: string, name: string) {
  oidc.setUser({ sub, email: sub + "@example.com", name });
  const r1 = await fetch(appBase + "/auth/login?returnTo=/", { redirect: "manual" });
  const state = cookies(r1);
  const r2 = await fetch(r1.headers.get("location")!, { redirect: "manual" });
  const r3 = await fetch(r2.headers.get("location")!, {
    redirect: "manual",
    headers: { Cookie: state.map((c) => c.split(";")[0]).join("; ") },
  });
  const session = cookies(r3).find((c) => c.startsWith("nb_session="))!.split(";")[0];
  const me = (await (await fetch(appBase + "/api/me", { headers: { Cookie: session } })).json()) as any;
  return { cookie: session, me };
}

function makeBoard(dir: string, name: string) {
  const folder = join(dir, name);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "board.sqlite");
  const init = new Board(path, name);
  init.close();
  Board.migrate(path, { to: 11 });
  const board = new Board(path, name);
  cleanups.push(() => board.close());
  board.register({ agent: "host", read: ["room"], publish: ["room"] });
  return { board, path };
}

function facts(board: Board) {
  return board.history().filter((f) => f.type === "project.new");
}

async function setup(names: string[]) {
  const dir = tempDir();
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "index.html"), "<!doctype html><html><body>APP</body></html>");
  const boards = Object.fromEntries(names.map((n) => [n, makeBoard(dir, n)]));
  const store = IdentityStore.open(join(dir, "identity.sqlite"), {
    boardPaths: names.map((n) => boards[n]!.path),
    adminSubs: ["sub-anders"],
  });
  cleanups.push(() => store.close());
  const oidc = startOidc();
  let appBase = "";
  const oidcClient = new OidcClient({
    issuer: oidc.issuer,
    clientId: "nb-web-client",
    redirectUri: "http://placeholder/auth/callback",
    accountUrl: oidc.accountUrl,
  });
  const server = createAppServer({
    port: 0,
    dataRoot: dir,
    projectsFile: "",
    distDir,
    auth: { identityStore: store, oidcClient, botIconsDir: resolve(import.meta.dir, "../bot-icons") },
  });
  cleanups.push(() => server.stop(true));
  appBase = "http://127.0.0.1:" + server.port;
  (oidcClient.config as { redirectUri: string }).redirectUri = appBase + "/auth/callback";
  const admin = await login(appBase, oidc, "sub-anders", "Anders");
  const member = await login(appBase, oidc, "sub-bob", "Bob");
  return { dir, boards, store, appBase, admin, member };
}

async function post(appBase: string, session: { cookie: string; me: any }, body: Record<string, unknown>) {
  const res = await fetch(appBase + "/api/projects", {
    method: "POST",
    headers: {
      Cookie: session.cookie,
      Origin: appBase,
      "X-CSRF-Token": session.me.csrfToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

test("G6: specified authorized board receives the new project", async () => {
  const { boards, appBase, admin } = await setup(["alpha", "beta"]);
  const res = await post(appBase, admin, { topic: "指定白板", projectNumber: "P0001", board: "beta" });
  expect(res.status).toBe(201);
  expect(facts(boards.beta!.board)).toHaveLength(1);
  expect(facts(boards.alpha!.board)).toHaveLength(0);
  const entries = discover((boards.beta!.path).replace(/\/beta\/board\.sqlite$/, ""), "");
  const beta = entries.find((e) => e.project === "beta")!;
  const byId = await post(appBase, admin, { topic: "按 id 指定", projectNumber: "P0002", board: beta.id });
  expect(byId.status).toBe(201);
  expect(facts(boards.beta!.board)).toHaveLength(2);
});

test("G6: missing board is 400 and unauthorized board is 403", async () => {
  const { dir, boards, store, appBase, admin, member } = await setup(["alpha", "beta"]);
  const missing = await post(appBase, admin, { topic: "不存在", projectNumber: "P0010", board: "no-such-board" });
  expect(missing.status).toBe(400);
  expect(missing.json.error.code).toBe("BOARD_NOT_FOUND");

  const entries = discover(dir, "");
  const alpha = entries.find((e) => e.project === "alpha")!;
  store.grantProject(admin.me.memberId, member.me.memberId, alpha.id);
  const denied = await post(appBase, member, { topic: "无权", projectNumber: "P0011", board: "beta" });
  expect(denied.status).toBe(403);
  expect(denied.json.error.code).toBe("FORBIDDEN");
  expect(facts(boards.beta!.board)).toHaveLength(0);
  expect(facts(boards.alpha!.board)).toHaveLength(0);

  const allowed = await post(appBase, member, { topic: "有权", projectNumber: "P0012", board: "alpha" });
  expect(allowed.status).toBe(201);
  expect(facts(boards.alpha!.board)).toHaveLength(1);
});

test("G6: multiple boards without a target are rejected and a single visible board is used", async () => {
  const multi = await setup(["alpha", "beta"]);
  const rejected = await post(multi.appBase, multi.admin, { topic: "未指定", projectNumber: "P0020" });
  expect(rejected.status).toBe(400);
  expect(rejected.json.error.code).toBe("TARGET_BOARD_REQUIRED");
  expect(rejected.json.boards.map((b: { project: string }) => b.project).sort()).toEqual(["alpha", "beta"]);
  expect(facts(multi.boards.alpha!.board)).toHaveLength(0);
  expect(facts(multi.boards.beta!.board)).toHaveLength(0);

  const entries = discover(multi.dir, "");
  const alpha = entries.find((e) => e.project === "alpha")!;
  multi.store.grantProject(multi.admin.me.memberId, multi.member.me.memberId, alpha.id);
  const onlyOne = await post(multi.appBase, multi.member, { topic: "只看见一个", projectNumber: "P0021" });
  expect(onlyOne.status).toBe(201);
  expect(facts(multi.boards.alpha!.board)).toHaveLength(1);
  expect(facts(multi.boards.beta!.board)).toHaveLength(0);

  const single = await setup(["solo"]);
  const created = await post(single.appBase, single.admin, { topic: "单白板", projectNumber: "P0022" });
  expect(created.status).toBe(201);
  expect(facts(single.boards.solo!.board)).toHaveLength(1);
});

test("G6: concurrent publishes to the specified board notify subscribed managers once", async () => {
  const { boards, appBase, admin } = await setup(["alpha", "beta"]);
  const beta = boards.beta!.board;
  beta.contracts.createOrganization({
    v: 2,
    project: "beta",
    org: "studio",
    by: "bridge",
    roles: { manager: ["dispatch", "submit"] },
  });
  const membership = new Membership(beta, "studio", "bridge");
  membership.join("bridge", {
    employee: "mgr-int",
    role: "manager",
    session: "s1",
    read: ["room"],
    publish: ["room"],
  });
  beta.subscribe({ agent: "mgr-int", name: "np", all: [{ topic: "room", type: "project.new" }] });

  const body = { topic: "并发", projectNumber: "P0030", board: "beta" };
  const results = await Promise.all([post(appBase, admin, body), post(appBase, admin, body), post(appBase, admin, body)]);
  expect(results.some((r) => r.status === 201)).toBe(true);
  for (const r of results) expect([200, 201]).toContain(r.status);
  expect(facts(beta)).toHaveLength(1);
  expect(facts(boards.alpha!.board)).toHaveLength(0);
  const jobs = beta
    .storeHandle()
    .all<{ dedup: string }>(
      "SELECT dedup FROM jobs WHERE project=? AND agent=? AND dedup LIKE 'new-project:%'",
      "beta",
      "mgr-int",
    );
  expect(jobs).toHaveLength(1);
});

test("G6: dialog asks for a target board only when several boards are visible", () => {
  const many = renderToStaticMarkup(
    createElement(NewProjectDialog, {
      csrfToken: "csrf",
      boards: [
        { id: "a", label: "alpha" },
        { id: "b", label: "beta" },
      ],
      onClose: () => {},
      onAuthFailure: () => {},
    }),
  );
  expect(many).toContain('id="new-project-board"');
  expect(many).toContain("请选择目标白板");
  expect(many).toContain("alpha");
  expect(many).toContain("beta");
  expect(many).toMatch(/<button[^>]*type="submit"[^>]*disabled/);

  const one = renderToStaticMarkup(
    createElement(NewProjectDialog, {
      csrfToken: "csrf",
      boards: [{ id: "a", label: "alpha" }],
      onClose: () => {},
      onAuthFailure: () => {},
    }),
  );
  expect(one).not.toContain('id="new-project-board"');
});
