// Host-owned acceptance fixture for two independent rooms. No workflows or model calls.
// The pomodoro check runs the submitted function in a sandbox: sandbox-exec on
// darwin, bubblewrap on Linux, or a timeout-only plain child (labelled 未沙箱).
import { spawnSync } from "node:child_process";
import { bwrapArgv, chooseSandbox, runInProcessGroup, sandboxNote, SANDBOX_EXEC } from "./sandbox";
const { goal, submissions } = await Bun.stdin.json();
if (submissions.length !== 1) throw Error("one deliverable required");
const { artifact, version } = submissions[0];
if (goal === "media") {
  const quote = JSON.parse(artifact);
  if (quote.posts !== Math.floor(3500 / 480) || quote.balance !== 3500 % 480)
    throw Error("incorrect budget");
  console.log(version, "PASS 7 posts, balance 140");
} else if (goal === "pomodoro") {
  // Permit only the vocabulary of a pure arithmetic phase function in this fixture.
  if (
    !/^function\s+phase\s*\(\s*t\s*\)\s*\{[^{}]+\}$/.test(artifact) ||
    /[^\s\d.+%*(){};:=!?><\/-]/u.test(
      artifact.replace(
        /\b(function|phase|t|return|if|else|const|let|var|cycle|[a-z]|sec|offset|time|rem|pos|elapsed|seconds|mod)\b|["'](?:focus|rest)["']/g,
        "",
      ),
    )
  )
    throw Error("expected plain function phase(t) with arithmetic and literal focus/rest");
  const node = Bun.which("node");
  if (!node) throw Error("node unavailable");
  const script = `const vm=require('node:vm');const f=vm.runInNewContext("("+require('node:fs').readFileSync(0,'utf8')+")",Object.create(null),{timeout:200,contextCodeGeneration:{strings:false,wasm:false}});for(let t=0;t<=7200;t++){if(f(t)!==(t%1800<1500?"focus":"rest"))throw Error("wrong phase at "+t)}`;
  const choice = chooseSandbox();
  let command: string;
  let args: string[];
  if (choice.kind === "sandbox-exec") {
    command = SANDBOX_EXEC;
    args = ["-p", "(version 1)(allow default)(deny network*)(deny file-write*)(deny process-fork)", node, "-e", script];
  } else if (choice.kind === "bwrap") {
    const wrapped = bwrapArgv(Bun.which("bwrap")!, [node, "-e", script], {
      unshareNet: true,
      cwd: "/",
      env: { LANG: "en_US.UTF-8" },
    });
    command = wrapped[0]!;
    args = wrapped.slice(1);
  } else {
    command = node;
    args = ["-e", script];
  }
  let run: { status: number | null; stderr: string; error?: string };
  if (choice.kind === "none") {
    // Unsandboxed fallback: own process group, killed as a whole on exit/timeout.
    const grouped = await runInProcessGroup(command, args, {
      input: artifact,
      timeoutMs: 3000,
      env: { LANG: "en_US.UTF-8" },
    });
    run = {
      status: grouped.timedOut ? null : grouped.status,
      stderr: grouped.stderr,
      error: grouped.timedOut ? "timeout" : grouped.error,
    };
  } else {
    const sync = spawnSync(command, args, {
      input: artifact,
      timeout: 3000,
      killSignal: "SIGKILL",
      env: {},
      encoding: "utf8",
    });
    run = { status: sync.status, stderr: sync.stderr ?? "", error: sync.error?.message };
  }
  if (run.status !== 0)
    throw Error("phase verification failed " + (run.stderr || run.error || "").slice(-500));
  console.log(version, "PASS 7201 integer seconds, 4 cycles including boundaries" + sandboxNote(choice));
} else throw Error("unknown goal");
export {};
