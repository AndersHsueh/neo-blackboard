import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, createHmac, hkdfSync } from "node:crypto";
import {
  postFixture,
  TEST_FINGERPRINT_KEY_A as A,
  TEST_FINGERPRINT_KEY_B as B,
  type PostFixture,
} from "./posts-fixture";
import { Board } from "../mvp/src/board";
import { ClientRegistry } from "../mvp/src/client-auth";
import { ClientGateway } from "../mvp/src/client-gateway";
import { CLIENT_PROTOCOL_VERSION } from "../mvp/src/client-protocol";
import { Membership } from "../mvp/src/neo/membership";
import { deriveWebPostFingerprintKey } from "../mvp/src/web-post";

let f: PostFixture;
beforeEach(() => {
  f = postFixture();
});
afterEach(() => {
  f?.close();
});

function stored(): string[] {
  return f.audits("web_post").map((a) => JSON.parse(a.detail).fingerprint);
}

describe("#32 HMAC fingerprints", () => {
  test("different keys produce different fingerprints; same key preserves replay and deduplication after restart", async () => {
    const content = "fingerprint content for both keys";
    const body = { content };
    expect((await f.post("alice", body, { key: "hmac-key-0001" })).status).toBe(
      201,
    );
    expect((await f.post("bob", body, { key: "hmac-key-0002" })).status).toBe(
      201,
    );
    const [first, second] = stored();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);

    const payload = JSON.stringify(["discussion", content, []]);
    const derived = Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(A, "hex"),
        Buffer.alloc(0),
        "neo-blackboard/web-post/fingerprint/v1",
        32,
      ),
    );
    expect(first).toBe(
      createHmac("sha256", derived).update(payload).digest("hex"),
    );
    expect(first).not.toBe(createHash("sha256").update(payload).digest("hex"));
    expect(first).not.toBe(
      createHmac("sha256", Buffer.from(A, "hex")).update(payload).digest("hex"),
    );

    f.restart();
    const replay = await f.post("alice", body, { key: "hmac-key-0001" });
    expect(replay.status).toBe(200);
    expect(replay.data.created).toBe(false);
    const duplicate = await f.post("alice", body);
    expect([duplicate.status, duplicate.data.error.code]).toEqual([
      409,
      "DUPLICATE_POST",
    ]);

    f.state.fingerprintKey = B;
    f.restart();
    expect((await f.post("carol", body)).status).toBe(201);
    const third = stored()[2];
    expect(third).toMatch(/^[0-9a-f]{64}$/);
    expect(third).not.toBe(first);

    const oldReplay = await f.post("alice", body, { key: "hmac-key-0001" });
    expect([oldReplay.status, oldReplay.data.error.code]).toEqual([
      409,
      "IDEMPOTENCY_CONFLICT",
    ]);
    expect(f.events()).toHaveLength(3);
  });

  test("configured environment variable is read and missing or invalid keys fail closed", async () => {
    const name = "BLACKBOARD_WEB_POST_HMAC_KEY";
    const previous = process.env[name];
    f.state.useEnvironmentFingerprintKey = true;
    try {
      process.env[name] = A;
      const initial = await f.post(
        "alice",
        { content: "existing post" },
        { key: "hmac-env-0001" },
      );
      expect(initial.status).toBe(201);
      const eventsBefore = JSON.stringify(f.events());
      const auditsBefore = JSON.stringify(f.audits());

      for (const value of [undefined, "", "short", "z".repeat(64), A + "00"]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
        f.restart();

        const c = await f.context("alice");
        expect(c.status).toBe(503);
        expect(c.headers.get("cache-control")).toBe("no-store");
        expect(((await c.json()) as any).error.code).toBe("BOARD_UNAVAILABLE");

        for (const [body, opts] of [
          [{ content: "new post by bob" }, {}],
          [{ content: "existing post" }, { key: "hmac-env-0001" }],
        ] as const) {
          const r = await f.post("alice", body, opts);
          expect([r.status, r.data.error.code]).toEqual([
            503,
            "BOARD_UNAVAILABLE",
          ]);
        }
        const bob = await f.post("bob", { content: "first bob post" });
        expect([bob.status, bob.data.error.code]).toEqual([
          503,
          "BOARD_UNAVAILABLE",
        ]);

        // Authorization is still checked first, and existing posts remain readable.
        expect((await f.context("outsider")).status).toBe(403);
        expect((await f.post("outsider", { content: "x" })).status).toBe(403);
        const board = await f.boardData("alice");
        expect(
          board.facts.some((x: any) => x.summary === "existing post"),
        ).toBe(true);
      }
      expect(JSON.stringify(f.events()) === eventsBefore).toBe(true);
      expect(JSON.stringify(f.audits()) === auditsBefore).toBe(true);
      const registered = f.db((db) =>
        db
          .query("SELECT agent FROM agents WHERE project='alpha' AND agent=?")
          .all(f.users.bob.memberId),
      );
      expect(registered).toHaveLength(0);

      process.env[name] = A;
      f.restart();
      expect((await f.context("alice")).status).toBe(200);
      const replay = await f.post(
        "alice",
        { content: "existing post" },
        { key: "hmac-env-0001" },
      );
      expect(replay.status).toBe(200);

      process.env[name] = B;
      const other = await f.post("bob", { content: "existing post" });
      expect(other.status).toBe(201);
      expect(stored()[1]).not.toBe(stored()[0]);
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  test("audit records and snapshots contain neither the key nor the original content of a neutralized post", async () => {
    const original = "#新项目# private original phrase";
    const r = await f.post("alice", {
      kind: "approval",
      content: original,
      mentions: ["worker-1"],
    });
    expect(r.status).toBe(201);
    await f.post("bob", { content: "another plain post" });
    // Exhaust the per-minute allowance to include rate-limit security logs.
    for (let i = 0; i < 6; i++)
      await f.post("alice", { content: "additional " + i });

    const audits = JSON.stringify(
      f.audits().filter((a) => a.action !== "web_post_original"),
    );
    expect(audits.includes(original)).toBe(false);
    expect(audits.includes("private original phrase")).toBe(false);
    expect(JSON.stringify(f.events()).includes(original)).toBe(false);

    const login = await f.boardData("alice");
    const obs = (await (
      await fetch(f.observer() + "/api/board?id=" + f.ids.alpha)
    ).json()) as any;

    // People may read the original content in displayed facts, but never in audit.
    for (const data of [login, obs.data]) {
      expect(JSON.stringify(data.audit).includes(original)).toBe(false);
      expect(
        JSON.stringify(data.audit).includes("private original phrase"),
      ).toBe(false);
      expect(
        data.audit.some((a: any) => a.action === "web_post_original"),
      ).toBe(false);
    }

    const derived = deriveWebPostFingerprintKey(A);
    const exposed = JSON.stringify({
      audits: f.audits(),
      login,
      obs,
      response: r.data,
      logs: f.state.logs,
    });
    for (const secret of [
      A,
      B,
      Buffer.from(A, "hex").toString("base64"),
      derived.toString("hex"),
      derived.toString("base64"),
    ])
      expect(exposed.includes(secret)).toBe(false);
    expect(f.state.logs.length).toBeGreaterThan(0);
  });
});

describe("#32 existing agent Bearer access", () => {
  test("a valid external agent token still reads through the client gateway", async () => {
    const board = new Board(f.otherPath, "gamma");
    let gateway: ClientGateway | null = null;
    try {
      board.contracts.createOrganization({
        v: 2,
        project: "gamma",
        org: "studio",
        by: "bridge",
        roles: {
          lead: ["dispatch", "submit"],
          pub: ["submit"],
        },
      });
      const membership = new Membership(board, "studio", "bridge");
      membership.join("bridge", {
        employee: "alice",
        role: "pub",
        session: "s-alice",
        name: "Alice",
        read: ["room"],
        publish: ["room"],
      });
      const registry = new ClientRegistry(board, membership);
      gateway = new ClientGateway({
        board,
        membership,
        registry,
        port: 0,
        manualWebhook: true,
      });
      const addr = await gateway.start();
      const call = async (body: Record<string, unknown>, token?: string) => {
        const res = await fetch(
          "http://127.0.0.1:" + addr.port + "/v1/client",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token ? { authorization: "Bearer " + token } : {}),
            },
            body: JSON.stringify({
              v: CLIENT_PROTOCOL_VERSION,
              id: crypto.randomUUID(),
              ...body,
            }),
          },
        );
        return { status: res.status, json: (await res.json()) as any };
      };

      await registry.registerExternalMember("bridge", {
        employee: "external-reader",
        labels: ["决策"],
        read: ["room"],
        publish: ["room"],
      });
      const { token: invite } = registry.createInvite("bridge", {
        employee: "external-reader",
        role: "lead",
        name: "External Reader",
        read: ["room"],
        publish: ["room"],
      });
      const joined = await call({ op: "join", invite });
      expect(joined.status).toBe(200);
      const token = joined.json.data.token as string;

      board.publish(
        "alice",
        { topic: "room", type: "note", summary: "visible to external agent" },
        "gateway-note",
      );

      const login = await call({ op: "login" }, token);
      expect(login.status).toBe(200);
      expect(login.json.ok).toBe(true);
      expect(login.json.data.employee).toBe("external-reader");

      const read = await call({ op: "read", topic: "room" }, token);
      expect(read.status).toBe(200);
      expect(read.json.ok).toBe(true);
      expect(JSON.stringify(read.json.data)).toContain(
        "visible to external agent",
      );

      const headers = { Authorization: "Bearer " + token };
      const context = await f.context(null, f.ids.alpha, headers);
      expect(context.status).toBe(403);
      expect(((await context.json()) as any).error.code).toBe("FORBIDDEN");
      const post = await f.post(
        "alice",
        { content: "not allowed" },
        { headers },
      );
      expect([post.status, post.data.error.code]).toEqual([403, "FORBIDDEN"]);

      const again = await call({ op: "read", topic: "room" }, token);
      expect(again.status).toBe(200);
      expect(again.json.data).toEqual(read.json.data);

      const anonymous = await call({ op: "read", topic: "room" });
      expect(anonymous.status).toBe(403);
      const invalid = await call(
        { op: "read", topic: "room" },
        "invalid-agent-token",
      );
      expect(invalid.status).toBe(403);
    } finally {
      if (gateway) await gateway.close();
      board.close();
    }
  });
});
