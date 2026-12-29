import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProject } from "../src/project";
import { neoMailbox, online } from "../src/neo/room";
import { decide, review } from "../src/knowledge";
import { Board } from "../src/board";
test("real bridge restart retains subscriptions, quota and private task ownership; knowledge notification replays once", async () => {
  const m = await neoMailbox();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "bridge-")));
  const file = join(base, "registry.json"),
    dir = join(base, "work"),
    kb = join(base, "kb");
  for (const d of [dir, join(kb, "raw"), join(kb, "wiki")]) mkdirSync(d, { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      projects: [
        { id: "example", directories: [dir], knowledge: { root: kb, provider: "karpathy-wiki" } },
      ],
    }),
  );
  const p = resolveProject(dir, file)!;
  const root = p.mailbox;
  m.identity.createIdentity({ root, sessionId: "session1", name: "Desk1", mode: "ask", cwd: dir });
  const mailbox = new m.Mailbox({ root, sessionId: "session1" });
  const send = (s: string) => mailbox.send("Board", s, { expect_reply: false });
  const start = () =>
    Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../terminal.ts"),
        "serve",
        "Desk1",
        "--project",
        "example",
        "--goal",
        "job",
        "--objective",
        "build",
        "--limit",
        "5",
        "--bind",
        "session1=author",
      ],
      { env: { ...process.env, NEO_PROJECTS_FILE: file }, stdout: "ignore", stderr: "inherit" },
    );
  let child = start();
  async function wait(predicate: () => boolean) {
    for (let i = 0; i < 200; i++) {
      if (child.exitCode !== null) throw Error("bridge exited " + child.exitCode);
      if (predicate()) return;
      await Bun.sleep(30);
    }
    throw Error("bridge timeout");
  }
  const ready = () =>
    wait(() =>
      online(m, root).some((row) => row.session === "board-Board" && row.pid === child.pid),
    );
  const receive = async (want: string) => {
    let text = "";
    await wait(() => {
      for (const msg of mailbox.poll()) text += msg.body + "\n";
      return text.includes(want);
    });
    return text;
  };
  try {
    await ready();
    send("SUB knowledge.updated");
    await Bun.sleep(330);
    send("TASK job t produce");
    await receive("OPEN");
    send("CLAIM job t");
    const token = (await receive("token=")).match(/token=([\w-]+)/)![1];
    child.kill("SIGKILL");
    await child.exited;
    const id = crypto.randomUUID();
    mkdirSync(join(p.stateDir, "proposals"));
    writeFileSync(join(kb, "raw", "spec.txt"), "source fact");
    writeFileSync(
      join(p.stateDir, "proposals", id + ".json"),
      JSON.stringify({
        project: p.id,
        id,
        page: "topic",
        text: "source fact",
        source: "raw/spec.txt#L1",
        session: "session1",
        at: new Date().toISOString(),
      }),
    );
    decide(p, id, review(p, id).digest, true);
    child = start();
    await ready();
    expect(await receive("knowledge.updated")).toContain("topic");
    send("START job t " + token);
    await receive("WORKING");
    send("STATUS job t");
    expect(await receive("author")).not.toContain(token);
    send("PUB team over");
    await receive("预算耗尽");
    child.kill("SIGTERM");
    await child.exited;
    child = start();
    await ready();
    await Bun.sleep(400);
    const b = new Board(join(p.stateDir, "rooms", "Board", "board.sqlite"), p.id);
    try {
      expect(
        b
          .history()
          .map((x) => x.type)
          .filter((t) => t === "knowledge.updated"),
      ).toHaveLength(1);
      expect(b.history().some((x) => x.type === "team")).toBeFalse();
    } finally {
      b.close();
    }
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
    rmSync(base, { recursive: true, force: true });
  }
}, 20000);
