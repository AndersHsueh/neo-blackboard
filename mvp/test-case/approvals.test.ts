import { test, expect } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pendingApprovals } from "../approvals";
import { projectById } from "../src/project";
import { hostCheck } from "../src/host";
import { Workspaces } from "../src/workspaces";

test("one operator queue filters policy, project, deadline and decisions without approving", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-queue-")));
  try {
    const repo = join(dir, "repo"),
      file = join(dir, "projects.json"),
      config = join(dir, "policy.json");
    const git = (...args: string[]) => {
      const run = Bun.spawnSync({
        cmd: [
          "git",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "user.name=Tester",
          "-c",
          "user.email=t@example.invalid",
          ...args,
        ],
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      });
      if (!run.success) throw Error(run.stderr.toString());
    };
    git("init", "-b", "main", repo);
    git("-C", repo, "commit", "--allow-empty", "-m", "initial");
    git("-C", repo, "branch", "integration");
    writeFileSync(
      file,
      JSON.stringify({
        projects: [
          {
            id: "timer",
            directories: [repo],
            knowledge: { provider: "karpathy-wiki", root: join(dir, "kb") },
          },
        ],
      }),
    );
    const p = projectById("timer", file);
    const proposal = crypto.randomUUID(),
      folder = join(p.stateDir, "proposals");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, proposal + ".json"),
      JSON.stringify({ id: proposal, project: p.id }),
    );
    const policy = {
      project: p.id,
      root: join(dir, "trees"),
      repo,
      branch: "integration",
      suites: { unit: ["true"] },
    };
    writeFileSync(config, JSON.stringify(policy));
    expect(() => hostCheck(undefined, config, "unit", "other")).toThrow(
      "match project",
    );
    expect(() => hostCheck(undefined, config, "unit")).toThrow("match project");
    expect(hostCheck(undefined, config, "unit", p.id).verify).toBeFunction();
    const ws = new Workspaces(config);
    try {
      ws.create("author");
      const { sha } = ws.snapshot("author");
      const request = ws.request("first", "author", "unit", sha);
      const queue = pendingApprovals(p, [config]);
      expect(queue.knowledge).toEqual([{ id: proposal, status: "pending" }]);
      expect(queue.integration.map((r) => r.key)).toEqual(["first"]);
      expect(ws.list()).toEqual([request]);
      expect(ws.pending(p.id, request.expires)).toEqual([]);
      expect(() => pendingApprovals({ ...p, id: "other" }, [config])).toThrow(
        "match project",
      );
      writeFileSync(config, JSON.stringify({ ...policy, approvalMs: 5000 }));
      expect(pendingApprovals(p, [config]).integration).toEqual([]);
      ws.decide("first", false);
      expect(ws.pending(p.id)).toEqual([]);
    } finally {
      ws.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
