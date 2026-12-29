import { Workspaces } from "./src/workspaces";

const [policy, op, ...args] = Bun.argv.slice(2);
if (!policy || !op)
  throw Error(
    "usage: bun workspace.ts POLICY.json create|snapshot|verify|request|list|approve|reject|integrate ...",
  );
const ws = new Workspaces(policy);
function run() {
  const [key, agent, suite, sha] = args;
  switch (op) {
    case "create":
      return ws.create(key);
    case "snapshot":
      return ws.snapshot(key);
    case "verify": {
      const result = ws.verify(key, agent);
      if (!result.ok) process.exitCode = 1;
      return result;
    }
    case "request":
      return ws.request(key, agent, suite, sha);
    case "list":
      return ws.list();
    case "approve":
    case "reject":
      return ws.decide(key, op === "approve");
    case "integrate":
      return ws.integrate(key);
    default:
      throw Error("unknown host operation");
  }
}
try {
  console.log(JSON.stringify(run()));
} finally {
  ws.close();
}
