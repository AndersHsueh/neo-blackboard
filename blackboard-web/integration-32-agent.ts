// Local integration helper: issue a test agent token and optionally run the client gateway.
import { existsSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const root = resolve(process.env.NB32_WORKTREE ?? import.meta.dir + "/..");
const dir = resolve(
  process.env.BLACKBOARD_DATA ?? "/tmp/nb32-integration/data",
);
const file = dir + "/other/board.sqlite";
const tokenFile = resolve(
  process.env.NB32_AGENT_TOKEN_FILE ?? dir + "/../agent-token",
);
if (!existsSync(file))
  throw new Error(
    "Start the integration server once to seed the local database.",
  );

const { Board } = await import(root + "/mvp/src/board.ts");
const { ClientRegistry } = await import(root + "/mvp/src/client-auth.ts");
const { ClientGateway } = await import(root + "/mvp/src/client-gateway.ts");
const { Membership } = await import(root + "/mvp/src/neo/membership.ts");

const board = new Board(file, "gamma");
try {
  const s = board.storeHandle();
  const membership = new Membership(board, "studio", "bridge");
  const registry = new ClientRegistry(board, membership);
  const mode = process.argv[2] ?? "issue";

  if (mode === "issue") {
    if (existsSync(tokenFile))
      throw new Error(
        "Token file already exists. Reuse it, or move it to trash before issuing another.",
      );
    board.contracts.createOrganization({
      v: 2,
      project: "gamma",
      org: "studio",
      by: "bridge",
      roles: { lead: ["dispatch", "submit"], pub: ["submit"] },
    });
    if (
      !s.one(
        "SELECT agent FROM agents WHERE project='gamma' AND agent='bridge-publisher'",
      )
    ) {
      membership.join("bridge", {
        employee: "bridge-publisher",
        role: "pub",
        session: "nb32-integration-publisher",
        name: "Integration Publisher",
        read: ["room"],
        publish: ["room"],
      });
    }
    const employee = "integration-agent";
    if (
      !s.one(
        "SELECT employee FROM client_members WHERE project='gamma' AND employee=?",
        employee,
      )
    ) {
      await registry.registerExternalMember("bridge", {
        employee,
        labels: ["测试"],
        read: ["room"],
        publish: ["room"],
      });
    }
    const { token: invite } = registry.createInvite("bridge", {
      employee,
      role: "lead",
      name: "Integration Agent",
      read: ["room"],
      publish: ["room"],
    });
    const joined = registry.redeemInvite(invite, { channel: "network" });
    mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile, joined.token + "\n", { mode: 0o600, flag: "wx" });
    registry.authenticate(readFileSync(tokenFile, "utf8").trim());
    console.log(
      "Test agent " +
        employee +
        " created in gamma. Token saved to " +
        tokenFile,
    );
  } else if (mode === "gateway") {
    const gateway = new ClientGateway({
      board,
      membership,
      registry,
      port: Number(process.env.NB32_GATEWAY_PORT ?? 4334),
      manualWebhook: true,
    });
    const addr = await gateway.start();
    console.log("Client gateway: http://127.0.0.1:" + addr.port + "/v1/client");
    await new Promise<void>((done) => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
    await gateway.close();
  } else {
    throw new Error("Usage: integration-32-agent.ts [issue|gateway]");
  }
} finally {
  board.close();
}
