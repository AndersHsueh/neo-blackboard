import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostCheck, usageCap } from "../src/host";
import { Goals } from "../src/goals";
import { projectById } from "../src/project";
import { mkdirSync } from "node:fs";
test("operator checker is pinned, re-checks all versions, export requires success and cannot overwrite", () => {
  const d = mkdtempSync(join(tmpdir(), "check-"));
  const file = join(d, "projects.json");
  const script = join(d, "verify.ts");
  const output = join(d, "result");
  try {
    writeFileSync(file, JSON.stringify({ projects: [{ id: "example", directories: [d] }] }));
    const room = join(projectById("example", file).stateDir, "rooms", "Board");
    mkdirSync(room, { recursive: true });
    const checker =
      'const {submissions}=await Bun.stdin.json();console.log("verified",submissions[0].version);if(submissions[0].artifact!=="correct")process.exit(1);';
    writeFileSync(script, checker);
    const policy = hostCheck(script);
    const goals = new Goals(join(room, "goals.sqlite"), policy);
    const cli = (command: string) =>
      Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "../terminal.ts"),
          command,
          "--project",
          "example",
          "--goal",
          "g",
          "--task",
          "t",
          "--out",
          output,
        ],
        { env: { ...process.env, NEO_PROJECTS_FILE: file } },
      );
    try {
      const send = (line: string, actor = "dev") => goals.command(actor, line, crypto.randomUUID());
      send("GOPEN g quality");
      send("TASK g t job");
      function submit(body: string) {
        const key = send("CLAIM g t").split("=")[1];
        send("START g t " + key);
        return send("SUBMIT g t " + key + " " + body).split("=")[1];
      }
      const first = submit("bad");
      expect(send("ACCEPT g t " + first + " looks-good", "qa")).toContain("REJECTED");
      const second = submit("correct");
      writeFileSync(script, checker + " ");
      const review = () => send("ACCEPT g t " + second + " checked", "qa");
      expect(review).toThrow("changed");
      writeFileSync(script, checker);
      expect(review()).toContain("ACCEPTED");
      expect(cli("export").success).toBeFalse();
      send("FINISH g confirmed", "qa");
      const state = JSON.parse(cli("status").stdout.toString());
      expect(state.result.verification).toContain(second);
      expect(cli("export").success).toBeTrue();
      expect(readFileSync(output, "utf8")).toBe("correct");
      expect(cli("export").success).toBeFalse();
    } finally {
      goals.close();
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
test("project token and estimated cost caps include the boundary and reject unknown prices", () => {
  const row = { calls: 0, prompt: 0, completion: 0, estimatedUSD: null as number | null };
  const check = usageCap(() => row, "100", "0.5")!;
  expect(check()).toBeFalse();
  row.calls = 1;
  expect(check()).toBeTrue();
  row.estimatedUSD = 0.49;
  expect(check()).toBeFalse();
  row.estimatedUSD = 0.5;
  expect(check()).toBeTrue();
  row.estimatedUSD = 0;
  row.prompt = 91;
  row.completion = 9;
  expect(check()).toBeTrue();
  expect(() => usageCap(() => row, undefined, "NaN")).toThrow();
});
