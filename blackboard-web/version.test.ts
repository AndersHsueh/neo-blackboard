import { test, expect, afterEach } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  chmodSync,
  cpSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDeployedVersion } from "./server";

const dirs: string[] = [];
function temp() {
  const path = mkdtempSync(join(tmpdir(), "board-version-"));
  dirs.push(path);
  return path;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("version file with a release tag is shown as written", () => {
  const dir = temp();
  for (const [content, want] of [
    ["v1.0.14", "v1.0.14"],
    ["v1.0.14\n", "v1.0.14"],
    ["v1.0.14\r\n", "v1.0.14"],
    ["v2.10.3\n", "v2.10.3"],
  ] as const) {
    writeFileSync(join(dir, "VERSION"), content);
    expect(readDeployedVersion(dir)).toBe(want);
  }
});
test("missing version file shows no version", () => {
  expect(readDeployedVersion(temp())).toBeNull();
});
test("invalid version file content shows no version", () => {
  const dir = temp();
  for (const content of [
    "",
    "\n",
    "1.0.14",
    "V1.0.14",
    "v1.0",
    "v1.0.14-rc1",
    "v1.0.14 extra",
    " v1.0.14",
    "v1.0.14\n\n",
    "v1.0.14\nv1.0.13",
    "<html>not found</html>",
    "v1.0.14" + " ".repeat(80),
  ]) {
    writeFileSync(join(dir, "VERSION"), content);
    expect(readDeployedVersion(dir)).toBeNull();
  }
  writeFileSync(join(dir, "VERSION"), Buffer.from([0xff, 0xfe, 0x76, 0x31]));
  expect(readDeployedVersion(dir)).toBeNull();
});
test("unreadable version file shows no version", () => {
  const dir = temp();
  mkdirSync(join(dir, "VERSION"));
  expect(readDeployedVersion(dir)).toBeNull();
  const link = temp();
  writeFileSync(join(link, "real"), "v1.0.14\n");
  symlinkSync(join(link, "real"), join(link, "VERSION"));
  expect(readDeployedVersion(link)).toBeNull();
  if (process.getuid?.() !== 0) {
    const locked = temp();
    writeFileSync(join(locked, "VERSION"), "v1.0.14\n");
    chmodSync(join(locked, "VERSION"), 0);
    expect(readDeployedVersion(locked)).toBeNull();
    chmodSync(join(locked, "VERSION"), 0o644);
  }
});

// The running server reads VERSION from its own directory (import.meta.dir), like a release
// directory's board/blackboard-web. Run a copy so the checkout is never written to.
async function serve(version?: string | "dir") {
  const root = temp();
  const web = join(root, "board", "blackboard-web");
  mkdirSync(web, { recursive: true });
  cpSync(join(import.meta.dir, "server.ts"), join(web, "server.ts"));
  mkdirSync(join(root, "board", "mvp", "src"), { recursive: true });
  cpSync(
    join(import.meta.dir, "../mvp/src/sqlite-readonly.ts"),
    join(root, "board", "mvp", "src", "sqlite-readonly.ts"),
  );
  if (version === "dir") mkdirSync(join(web, "VERSION"));
  else if (version !== undefined) writeFileSync(join(web, "VERSION"), version);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = Bun.spawn(["bun", "server.ts"], {
    cwd: web,
    env: { ...process.env, PORT: String(port), BLACKBOARD_DATA: join(root, "data") },
    stdout: "ignore",
    stderr: "pipe",
  });
  const base = "http://127.0.0.1:" + port;
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(base + "/api/version");
      break;
    } catch {
      await Bun.sleep(50);
    }
  }
  return { base, stop: () => proc.kill() };
}
test("server returns the deployed version, or null when missing or invalid", async () => {
  for (const [content, want] of [
    ["v1.0.14\n", "v1.0.14"],
    [undefined, null],
    ["garbage", null],
    ["dir", null],
  ] as const) {
    const s = await serve(content);
    try {
      const r = await fetch(s.base + "/api/version");
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(await r.json()).toEqual({ version: want });
      // Other endpoints keep working regardless of the version file.
      expect((await fetch(s.base + "/api/board")).status).toBe(200);
    } finally {
      s.stop();
    }
  }
});
test("rollback: a server started from a release directory without VERSION shows no version", async () => {
  const newer = await serve("v1.0.15\n");
  try {
    expect(await (await fetch(newer.base + "/api/version")).json()).toEqual({ version: "v1.0.15" });
  } finally {
    newer.stop();
  }
  const older = await serve(undefined);
  try {
    expect(await (await fetch(older.base + "/api/version")).json()).toEqual({ version: null });
  } finally {
    older.stop();
  }
});
