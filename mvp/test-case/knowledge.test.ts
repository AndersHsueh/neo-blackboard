import { afterEach, test, expect } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { changes, review, proposals, decide } from "../src/knowledge";
import { projectById } from "../src/project";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length)
    rmSync(cleanup.pop()!, { recursive: true, force: true });
});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "neo-kb-")));
  cleanup.push(root);
  const file = join(root, "registry.json");
  writeFileSync(
    file,
    JSON.stringify({
      projects: [
        {
          id: "team",
          directories: [join(root, "desk")],
          knowledge: { provider: "karpathy-wiki", root },
        },
      ],
    }),
  );
  const p = projectById("team", file);
  const dir = join(p.stateDir, "proposals");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, "raw"));
  mkdirSync(join(root, "wiki"));
  const path = join(root, "raw", "source.md");
  const original = "# 需求\n需要计时器\n有提醒功能\n";
  writeFileSync(path, original);
  const propose = (extras = {}) => {
    const id = crypto.randomUUID();
    const rec = {
      id,
      at: new Date().toISOString(),
      project: p.id,
      session: "author",
      page: "需求",
      text: "计时结束后提醒",
      source: "raw/source.md#L2-L3",
      ...extras,
    };
    writeFileSync(join(dir, id + ".json"), JSON.stringify(rec));
    return id;
  };
  const page = (name: string) =>
    readFileSync(join(root, "wiki", name + ".md"), "utf8");
  return { root, p, propose, page, path, original };
}

test("review binds original bytes and proposal; outbox is idempotent and raw is read only", () => {
  const { p, propose, page, path, original } = fixture();
  const id = propose();
  expect(proposals(p)).toEqual([{ id, status: "pending" }]);
  expect(changes(p)).toEqual([]);
  const { quote, digest } = review(p, id);
  expect(quote).toEqual(["需要计时器", "有提醒功能"]);
  writeFileSync(path, "new\nnew\nnew\n");
  expect(() => decide(p, id, digest, true)).toThrow("changed");
  writeFileSync(path, original);
  const r = decide(p, id, digest, true);
  expect(decide(p, id, digest, true)).toEqual(r);
  expect(() => decide(p, id, digest, false)).toThrow("conflict");
  expect(page("需求")).toContain("raw/source.md#L3 | quote: 有提醒功能");
  expect(page("INDEX")).toContain("[[需求]]");
  expect(page("log").split("## [")).toHaveLength(2);
  const next = propose({ text: "更新的内容" });
  decide(p, next, review(p, next).digest, true);
  expect(page("需求")).toContain("计时结束后提醒");
  expect(page("需求")).toContain("更新的内容");
  const denied = propose();
  decide(p, denied, review(p, denied).digest, false);
  expect(changes(p).map((c) => c.id)).toEqual([id, next]);
  expect(readFileSync(path, "utf8")).toBe(original);
});

test("reject cross-project input, invalid paths, symlink escapes and missing quotations", () => {
  const { p, propose, path, root } = fixture();
  for (const invalid of [
    { project: "other" },
    { page: "INDEX" },
    { page: "../x" },
    { source: "raw/../registry.json#L1" },
    { source: "raw/source.md#L100" },
    { source: "raw/source.md#L3-L1" },
  ]) {
    expect(() => review(p, propose(invalid))).toThrow();
  }
  symlinkSync(path, join(root, "raw", "alias"));
  expect(() => review(p, propose({ source: "raw/alias#L1" }))).toThrow();
  symlinkSync(path, join(root, "wiki", "需求.md"));
  const id = propose();
  expect(() => decide(p, id, review(p, id).digest, true)).toThrow();
  expect(changes(p)).toEqual([]);
});

test("separate approval processes serialize same-page updates and resume a failed publication", async () => {
  const { root, p, page, propose } = fixture();
  const first = propose({ text: "甲方要求" }),
    second = propose({ text: "乙方要求" });
  const digest = review(p, first).digest;
  const blocker = join(root, "wiki", "INDEX.md");
  mkdirSync(blocker);
  expect(() => decide(p, first, digest, true)).toThrow(
    "invalid knowledge file",
  );
  expect(changes(p)).toEqual([]);
  expect(proposals(p).find((x) => x.id === first)?.status).toBe("publishing");
  expect(() => decide(p, first, digest, false)).toThrow(
    "publication in progress",
  );
  rmSync(blocker, { recursive: true });
  const approve = async (id: string) => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "..", "knowledge.ts"),
        p.id,
        "approve",
        id,
        review(p, id).digest,
      ],
      {
        env: {
          NEO_PROJECTS_FILE: p.file,
          NEO_SOURCE_DIR: process.env.NEO_SOURCE_DIR,
          PATH: process.env.PATH,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, err, out] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
    ]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out).status).toBe("approved");
  };
  await Promise.all([approve(first), approve(second), approve(first)]);
  expect(
    changes(p)
      .map((c) => c.id)
      .sort(),
  ).toEqual([first, second].sort());
  expect(page("需求").split("甲方要求")).toHaveLength(2);
  expect(page("需求").split("乙方要求")).toHaveLength(2);
  expect(page("INDEX").split("[[需求]]")).toHaveLength(2);
  expect(page("log").split("## [")).toHaveLength(3);
}, 15000);
