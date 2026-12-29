// Host-owned acceptance fixture for two independent rooms. No workflows or model calls.
import { spawnSync } from "node:child_process";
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
  const run = spawnSync(
    "/usr/bin/sandbox-exec",
    [
      "-p",
      "(version 1)(allow default)(deny network*)(deny file-write*)(deny process-fork)",
      node,
      "-e",
      `const vm=require('node:vm');const f=vm.runInNewContext("("+require('node:fs').readFileSync(0,'utf8')+")",Object.create(null),{timeout:200,contextCodeGeneration:{strings:false,wasm:false}});for(let t=0;t<=7200;t++){if(f(t)!==(t%1800<1500?"focus":"rest"))throw Error("wrong phase at "+t)}`,
    ],
    { input: artifact, timeout: 3000, env: {}, encoding: "utf8" },
  );
  if (run.status !== 0) throw Error("phase verification failed " + run.stderr?.slice(-500));
  console.log(version, "PASS 7201 integer seconds, 4 cycles including boundaries");
} else throw Error("unknown goal");
export {};
