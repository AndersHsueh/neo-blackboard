import { test, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { review } from "../src/knowledge";
import { resolveProject, projectById, usageSummary } from "../src/project";

const source =
  process.env.NEO_SOURCE_DIR ?? join(import.meta.dir, "../../../neo");
const { checkProjectPath, recordProjectUsage, isSharedKnowledge } =
  await import(join(source, "src/project.ts"));
const { projectKnowledge } = await import(
  join(source, "src/tools/projectKnowledge.ts")
);
let root: string, file: string;
const path = (name: string) => join(root, name);
const write = (name: string, content: string) =>
  writeFileSync(path(name), content);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "neo-projects-")));
  for (const dir of [
    "desk/a",
    "desk/xhs",
    "pomodoro",
    "knowledge/wiki",
    "knowledge/raw",
  ])
    mkdirSync(path(dir), { recursive: true });
  file = path("projects.json");
  write(
    "projects.json",
    JSON.stringify({
      projects: [
        { id: "timer", directories: [path("desk"), path("pomodoro")] },
        {
          id: "xhs",
          directories: [path("desk/xhs")],
          knowledge: { provider: "karpathy-wiki", root: path("knowledge") },
        },
      ],
    }),
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("canonical directories, most specific ancestor, fail closed and forbid project switch", () => {
  const timer = projectById("timer", file);
  symlinkSync(path("desk/xhs"), path("alias"));
  expect(resolveProject(path("desk/a"), file)).toEqual(timer);
  expect(resolveProject(path("pomodoro"), file)).toEqual(timer);
  expect(resolveProject(path("alias"), file)?.mailbox).not.toBe(timer.mailbox);
  expect(() => checkProjectPath(timer, path("alias"))).toThrow();
  expect(() => resolveProject(path("knowledge"), file)).toThrow();
  expect(() => projectById("missing", file)).toThrow();
  const registry = JSON.parse(readFileSync(file, "utf8"));
  registry.projects[0].knowledge = registry.projects[1].knowledge;
  write("projects.json", JSON.stringify(registry));
  expect(() => resolveProject(path("desk"), file)).toThrow("共享");
  registry.projects[0].directories.push(path("alias"));
  write("projects.json", JSON.stringify(registry));
  expect(() => resolveProject(path("desk"), file)).toThrow("重复绑定");
});

test("project_knowledge supports search, read, reviewable proposals and refuses escapes", () => {
  const p = projectById("xhs", file);
  const tool = (args: object) => projectKnowledge(p, "desk1", args);
  write("knowledge/wiki/报价.md", "成本 120 元");
  write("knowledge/raw/data.txt", "成本 120 元");
  write("private.md", "hidden");
  expect(isSharedKnowledge(p, path("knowledge/raw/new.txt"))).toBe(true);
  expect(isSharedKnowledge(p, path("knowledge/wiki/new.md"))).toBe(true);
  expect(isSharedKnowledge(p, path("private.md"))).toBe(false);
  symlinkSync(path("private.md"), path("knowledge/wiki/leak.md"));
  expect(tool({ action: "search", query: "120" })).toContain("报价.md");
  expect(tool({ action: "search" })).not.toContain("hidden");
  expect(tool({ action: "read", page: "报价" })).toContain("成本");
  expect(tool({ action: "read", page: "leak" })).not.toContain("hidden");
  expect(() => tool({ action: "read", page: "../../private" })).toThrow();
  const proposal = {
    action: "propose",
    source: "raw/data.txt#L1",
    page: "报价",
    text: "成本 120 元",
  };
  expect(() =>
    tool({ ...proposal, source: "raw/../../private.md#L1" }),
  ).toThrow();
  expect(() => tool({ ...proposal, source: "raw/data.txt#L2" })).toThrow();
  expect(
    JSON.parse(tool({ action: "source", source: proposal.source })).quote,
  ).toEqual(["成本 120 元"]);
  expect(tool(proposal)).toContain("待审核");
  const dir = join(p.stateDir, "proposals");
  const entry = JSON.parse(
    readFileSync(join(dir, readdirSync(dir)[0]), "utf8"),
  );
  expect(review(p, entry.id).quote).toEqual(["成本 120 元"]);
  expect(entry).toMatchObject({
    session: "desk1",
    project: "xhs",
    source: proposal.source,
  });
  expect(readFileSync(path("knowledge/wiki/报价.md"), "utf8")).toBe(
    "成本 120 元",
  );
  expect(() =>
    projectKnowledge(projectById("timer", file), "desk2", { action: "search" }),
  ).toThrow();
});

test("session totals preserve estimates across rate changes; unknown rates stay unknown", () => {
  const registry = JSON.parse(readFileSync(file, "utf8"));
  registry.projects[0].pricingUSDPerMillion = [
    { provider: "local", model: "stub", input: 2, output: 5 },
  ];
  write("projects.json", JSON.stringify(registry));
  const p = projectById("timer", file);
  mkdirSync(p.stateDir, { recursive: true });
  const usage = {
    prompt: 1000,
    completion: 200,
    reasoning: 20,
    cacheRead: 100,
    cacheWrite: 0,
  };
  recordProjectUsage(p, "first", "local", "stub", usage);
  recordProjectUsage(p, "second", "local", "other", usage);
  expect(usageSummary(p, "first").estimatedUSD).toBeCloseTo(0.003, 10);
  expect(usageSummary(p, "second").estimatedUSD).toBeNull();
  expect(usageSummary(p)).toMatchObject({
    calls: 2,
    prompt: 2000,
    unpricedCalls: 1,
    estimatedUSD: null,
  });
  registry.projects[0].pricingUSDPerMillion[0].input = 1;
  write("projects.json", JSON.stringify(registry));
  expect(
    usageSummary(projectById("timer", file), "first").estimatedUSD,
  ).toBeCloseTo(0.003, 10);
  registry.projects[0].pricingUSDPerMillion[0].input = -1;
  write("projects.json", JSON.stringify(registry));
  expect(() => projectById("timer", file)).toThrow();
});

test("real Neo CLI scopes sessions and tools, persists reported usage, refuses unbound cwd", async () => {
  const bodies: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!req.url.endsWith("/chat/completions"))
        return Response.json({ data: [] });
      bodies.push(await req.text());
      return new Response(
        [
          'data: {"choices":[{"delta":{"content":"OK"}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":19,"completion_tokens":3,"total_tokens":22}}',
          "data: [DONE]",
          "",
        ].join("\n\n"),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const cli = async (dir: string, flags = ["-p", "reply OK"]) => {
    const cwd = path(dir);
    writeFileSync(
      join(cwd, "settings.json"),
      JSON.stringify({
        OpenAI: server.url.href + "v1",
        model_name: dir === "pomodoro" ? "timer-stub" : "stub",
        "api-key": "local",
        tools: true,
        context_window: 128000,
        max_tokens: 64,
        memory: { enabled: false },
        retry: { max_attempts: 1 },
      }),
    );
    const child = Bun.spawn(
      [
        process.execPath,
        join(source, "src/index.ts"),
        "--safe-mode",
        "--auto",
        "off",
        ...flags,
      ],
      {
        cwd,
        env: {
          HOME: root,
          PATH: process.env.PATH,
          NEO_PROJECTS_FILE: file,
          NEO_MEMORY_DISABLE: "1",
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
    return { code, text: err + out };
  };
  try {
    const xhs = projectById("xhs", file),
      timer = projectById("timer", file);
    const a = await cli("desk/xhs");
    expect(a.code, a.text).toBe(0);
    expect(bodies.at(-1)).toContain("project_knowledge");
    expect(usageSummary(xhs)).toMatchObject({
      calls: 1,
      prompt: 19,
      completion: 3,
      costUSD: null,
    });
    expect(usageSummary(timer).calls).toBe(0);
    const b = await cli("pomodoro");
    expect(b.code, b.text).toBe(0);
    expect(bodies.at(-1)).not.toContain("project_knowledge");
    expect(usageSummary(timer).calls).toBe(1);
    const row = JSON.parse(
      readFileSync(join(xhs.stateDir, "usage.jsonl"), "utf8").trim(),
    );
    expect(row.project).toBe("xhs");
    expect(
      (await cli("pomodoro", ["--resume", row.session, "-p", "no"])).code,
    ).not.toBe(0);
    expect((await cli("knowledge")).code).not.toBe(0);
    const cross = await cli("pomodoro", [
      "-C",
      "../desk/xhs",
      "--resume",
      row.session,
      "-p",
      "reply OK",
    ]);
    expect(cross.code, cross.text).toBe(0);
    expect(JSON.parse(bodies.at(-1)!).model).toBe("stub");
    expect(bodies.at(-1)).toContain("project_knowledge");
    expect(usageSummary(xhs, row.session).calls).toBe(2);
    expect(usageSummary(timer).calls).toBe(1);
    expect(bodies.length).toBe(3);
  } finally {
    server.stop(true);
  }
}, 20000);
