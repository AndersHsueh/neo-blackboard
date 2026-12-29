// Re-run the current fixture checks against the three local experiment reports.
// Only run on trusted local evidence. Two fixtures execute code from the reports.
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const root = join(import.meta.dir, "../../outputs/Neo自主协作-20261229");
for (const goal of ["pomodoro", "media", "timer"]) {
  const report = JSON.parse(readFileSync(join(root, goal + ".json"), "utf8"));
  assert.equal(report.project, goal);
  assert.equal(report.goal, "SUCCEEDED");
  assert.equal(report.tasks.length, 1);
  const [task] = report.tasks;
  assert.equal(task.state, "ACCEPTED");
  assert.notEqual(task.author, task.reviewer);
  assert.notEqual(task.author, report.finalVerifier);
  assert.ok(task.version && report.finalEvidence.includes(task.version));
  if (goal === "timer") assert.equal(readFileSync(join(root, "timer.py"), "utf8"), task.artifact);
  const script = goal === "timer" ? "check-timer.ts" : "check-delivery.ts";
  const run = spawnSync(process.execPath, [join(import.meta.dir, script)], {
    input: JSON.stringify({ goal, submissions: report.tasks }),
    timeout: 15000,
    encoding: "utf8",
    env: { PATH: process.env.PATH, LANG: "en_US.UTF-8" },
  });
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  assert.ok(run.stdout.includes(task.version + " PASS"));
  console.log(goal, run.stdout.trim());
}
