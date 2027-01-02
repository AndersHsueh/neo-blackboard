import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { postFixture, type PostFixture, type UserName } from "./posts-fixture";

let f: PostFixture;
let cookies: Partial<Record<UserName, string>>;

beforeEach(() => {
  f = postFixture();
  cookies = {};
  // Carol can read P2 (beta), but not P1 (alpha).
  f.store.grantProject(
    f.users.admin.memberId,
    f.users.outsider.memberId,
    f.ids.beta,
  );
  for (const u of ["alice", "outsider"] as const)
    cookies[u] =
      "nb_session=" + f.store.createSession(f.users[u].memberId).rawToken;
});
afterEach(() => {
  f?.close();
});

function dump(file = f.boardPath) {
  return f.db((db) => {
    const schema = db
      .query(
        "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name",
      )
      .all();
    const tables = db
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[];
    const data: Record<string, unknown> = {};
    for (const { name } of tables)
      data[name] = db
        .query('SELECT * FROM "' + name + '" ORDER BY rowid')
        .all();
    const version = db.query("PRAGMA user_version").get();
    return { schema, data, version };
  }, file);
}

function rows(project: string, file = f.boardPath) {
  return f.db(
    (db) =>
      db
        .query(
          "SELECT seq,id,fact,routed FROM events WHERE project=? AND id=json_extract(fact,'$.id') ORDER BY seq",
        )
        .all(project) as {
        seq: number;
        id: string;
        fact: string;
        routed: number;
      }[],
    file,
  );
}

function projectData(project: string) {
  const d = dump();
  const result: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(d.data))
    if (Array.isArray(value))
      result[name] = value.filter(
        (r: any) => r && typeof r === "object" && r.project === project,
      );
  return result;
}

describe("#42 AC-PR-31 snapshot sequence", () => {
  for (const mode of ["observer", "login"] as const) {
    test(
      mode +
        ": returns database seq for historical, revised and new posts with isolated ETags",
      async () => {
        let n = 0;
        const publish = (
          project: "alpha" | "beta",
          summary: string,
          previousId?: string,
        ) =>
          f.board(
            (b) =>
              b.publish(
                project === "alpha" ? "worker-1" : "worker-beta",
                { topic: "room", type: "note", summary },
                "seq-test-" + ++n,
                previousId,
              ),
            project,
          );

        publish("beta", "P2 opening post");
        const historical = publish("alpha", "P1 historical private post");
        // Historical v1 facts may omit the version field.
        f.db((db) => {
          db.query(
            "UPDATE events SET fact=json_remove(fact,'$.version') WHERE project='alpha' AND id=?",
          ).run(historical.id);
        });
        publish("beta", "P2 second post");
        const revised = publish(
          "alpha",
          "P1 revised private post",
          historical.id,
        );
        const revisedAgain = publish(
          "alpha",
          "P1 second revision private post",
          revised.id,
        );
        publish("beta", "P2 third post");

        const legacy = f.board(
          (b) =>
            b.publish(
              "worker-legacy",
              { topic: "room", type: "note", summary: "legacy schema post" },
              "legacy-seq",
            ),
          "legacy",
        );

        let webId: string | undefined;
        let webPost: any;
        if (mode === "login") {
          const r = await f.post("alice", {
            content: "P1 human private post <b>original</b>",
            mentions: [],
          });
          expect(r.status).toBe(201);
          webId = r.data.post.id;
          webPost = r.data.post.webPost;
          publish("beta", "P2 fourth post");
        } else {
          publish("alpha", "P1 later private post");
          publish("beta", "P2 fourth post");
        }
        expect(revisedAgain.version).toBe(3);

        const base = mode === "observer" ? f.observer() : f.base;
        const get = (
          id?: string,
          etag?: string | null,
          user: UserName = "alice",
        ) => {
          const headers: Record<string, string> = {};
          if (mode === "login") headers.Cookie = cookies[user]!;
          if (etag) headers["If-None-Match"] = etag;
          return fetch(base + "/api/board" + (id ? "?id=" + id : ""), {
            headers,
          });
        };

        const verify = (data: any, project: string, file = f.boardPath) => {
          const stored = rows(project, file);
          expect(stored.length).toBeGreaterThan(0);
          expect(data.facts.map((x: any) => x.id)).toEqual(
            stored.map((x) => x.id),
          );
          const expected = stored.map((r) => {
            const original = JSON.parse(r.fact);
            const out: any = { version: 1, ...original, routed: r.routed };
            if (original.id === webId) {
              out.webPost = webPost;
              out.summary = "P1 human private post <b>original</b>";
            }
            return out;
          });
          const withoutSeq = data.facts.map((fact: any, i: number) => {
            expect(Number.isSafeInteger(fact.seq)).toBe(true);
            expect(fact.seq).toBe(stored[i].seq);
            const { seq, ...rest } = fact;
            return rest;
          });
          expect(withoutSeq).toEqual(expected);
          expect(data.facts.some((x: any) => x.seq !== x.version)).toBe(true);
          const seqs = data.facts.map((x: any) => x.seq);
          expect(
            seqs.some((s: number, i: number) => i > 0 && s > seqs[i - 1] + 1),
          ).toBe(true);
        };

        const before = [dump(), dump(f.otherPath), dump(f.oldPath)];
        const first = await get(f.ids.alpha);
        expect(first.status).toBe(200);
        const etag = first.headers.get("etag");
        expect(etag).toBeTruthy();
        const initial: any = await first.json();
        verify(initial.data, "alpha");

        const secondProject = await get(f.ids.beta);
        expect(secondProject.status).toBe(200);
        const p2Etag = secondProject.headers.get("etag");
        const p2: any = await secondProject.json();
        // P2 also has interleaved writes and therefore non-consecutive sequences.
        verify(p2.data, "beta");

        const legacyResponse = await get(f.ids.legacy);
        expect(legacyResponse.status).toBe(200);
        const legacyBody: any = await legacyResponse.json();
        const legacyRows = rows("legacy", f.oldPath);
        expect(legacyBody.data.facts).toEqual([
          {
            ...JSON.parse(legacyRows[0].fact),
            routed: legacyRows[0].routed,
            seq: legacyRows[0].seq,
          },
        ]);
        expect(legacyBody.data.facts[0].id).toBe(legacy.id);

        // The default snapshot (no id) uses the same representation.
        const fallback = await get();
        expect(fallback.status).toBe(200);
        const fallbackBody: any = await fallback.json();
        const defaultSource = fallbackBody.sources[0];
        expect(fallbackBody.data.project).toBe(defaultSource.project);
        const explicit: any = await (await get(defaultSource.id)).json();
        expect(fallbackBody.data.facts).toEqual(explicit.data.facts);
        for (const fact of fallbackBody.data.facts)
          expect(Number.isSafeInteger(fact.seq)).toBe(true);

        const unchanged = await get(f.ids.alpha, etag);
        expect(unchanged.status).toBe(304);
        expect(await unchanged.text()).toBe("");

        if (mode === "login") {
          for (const conditional of [undefined, etag]) {
            const denied = await get(f.ids.alpha, conditional, "outsider");
            expect(denied.status).toBe(403);
            expect(denied.headers.get("etag")).toBeNull();
            const text = await denied.text();
            expect(JSON.parse(text)).toEqual({
              error: { code: "FORBIDDEN", message: "无权访问该项目" },
            });
            expect(text).not.toContain("seq");
            for (const fact of initial.data.facts) {
              expect(text).not.toContain(fact.id);
              expect(text).not.toContain(fact.summary);
            }
          }
          const allowed = await get(f.ids.beta, undefined, "outsider");
          expect(allowed.status).toBe(200);
          const allowedBody: any = await allowed.json();
          verify(allowedBody.data, "beta");
          expect(allowedBody.sources.map((s: any) => s.project)).toEqual([
            "beta",
          ]);
          for (const fact of initial.data.facts)
            expect(JSON.stringify(allowedBody)).not.toContain(fact.id);

          const anonymous = await fetch(base + "/api/board?id=" + f.ids.alpha, {
            headers: { "If-None-Match": etag! },
          });
          expect(anonymous.status).toBe(401);
          const text = await anonymous.text();
          expect(text).not.toContain('"seq"');
          expect(text).not.toContain(historical.id);
        }

        // Reading snapshots must not write to any database or change its schema.
        expect([dump(), dump(f.otherPath), dump(f.oldPath)]).toEqual(before);

        const p2Before = projectData("beta");
        let addedId: string;
        if (mode === "login") {
          const added = await f.post("alice", {
            content: "P1 newly added human post",
            mentions: [],
          });
          expect(added.status).toBe(201);
          addedId = added.data.post.id;
        } else {
          addedId = publish("alpha", "P1 newly added agent post").id;
        }

        const afterWrite = [dump(), dump(f.otherPath), dump(f.oldPath)];
        const changed = await get(f.ids.alpha, etag);
        expect(changed.status).toBe(200);
        const newEtag = changed.headers.get("etag");
        expect(newEtag).toBeTruthy();
        expect(newEtag).not.toBe(etag);
        const current: any = await changed.json();
        const addedRow = rows("alpha").find((r) => r.id === addedId)!;
        const addedFact = current.data.facts.find((x: any) => x.id === addedId);
        expect(Number.isSafeInteger(addedFact.seq)).toBe(true);
        expect(addedFact.seq).toBe(addedRow.seq);
        expect(current.data.facts.slice(0, -1)).toEqual(initial.data.facts);
        expect(current.data.facts).toHaveLength(initial.data.facts.length + 1);

        const currentNotModified = await get(f.ids.alpha, newEtag);
        expect(currentNotModified.status).toBe(304);
        expect(await currentNotModified.text()).toBe("");

        const p2After: any = await (await get(f.ids.beta)).json();
        expect(p2After).toEqual(p2);
        expect((await get(f.ids.beta, p2Etag)).status).toBe(304);
        expect(projectData("beta")).toEqual(p2Before);
        expect([dump(), dump(f.otherPath), dump(f.oldPath)]).toEqual(
          afterWrite,
        );
        expect(afterWrite.map((d) => [d.schema, d.version])).toEqual(
          before.map((d) => [d.schema, d.version]),
        );

        const stripFacts = (data: any) =>
          Object.fromEntries(
            Object.entries(data).filter(([key]) => key !== "facts"),
          );
        const initialRest = stripFacts(initial.data);
        const currentRest = stripFacts(current.data);
        const currentFacts = current.data.facts;
        // Publishing may add routing jobs and audit entries; other snapshot
        // metadata remains unchanged.
        for (const key of Object.keys(initialRest))
          if (!["jobs", "audit", "arrivals"].includes(key))
            expect(currentRest[key]).toEqual(initialRest[key]);
        expect(Object.keys(currentRest)).toEqual(Object.keys(initialRest));

        // Both entry points serialize the same facts with the same shape.
        const observer = mode === "observer" ? base : f.observer();
        const other: any = await (
          await fetch(observer + "/api/board?id=" + f.ids.alpha)
        ).json();
        expect(other.data.facts).toEqual(currentFacts);
      },
    );
  }
});
