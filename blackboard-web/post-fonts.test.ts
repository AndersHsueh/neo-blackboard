// #42 D4: PDF-export CJK font subset served by both static entries (PRD r3.1 AC-PR-12/14/21/32/34).
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  cpSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect } from "node:net";
import { Board } from "../mvp/src/board";
import { IdentityStore, identityStorePath } from "../mvp/src/identity";
import { OidcClient } from "../mvp/src/oidc";
import { createAppServer } from "./server";

const webDir = import.meta.dir;
const assetsDir = join(webDir, "assets", "fonts");
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const manifest = JSON.parse(
  readFileSync(join(assetsDir, "post-cjk-manifest.json"), "utf8"),
) as {
  version: number;
  font: string;
  charset: string;
};
const FONT = manifest.font;
const CHARSET = manifest.charset;
const MANIFEST = "/assets/fonts/post-cjk-manifest.json";

function sha(b: Uint8Array | Buffer) {
  return createHash("sha256").update(b).digest("hex");
}

/** Legacy read-only entry (no auth) or login-mode entry (auth configured). */
function setup(mode: "legacy" | "auth") {
  const dir = mkdtempSync(join(tmpdir(), "nb42-fonts-"));
  cleanups.push(() =>
    Bun.spawnSync([
      "mv",
      dir,
      join(
        tmpdir(),
        "nb42-fonts-trash-" +
          Date.now() +
          "-" +
          Math.random().toString(36).slice(2),
      ),
    ]),
  );
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  // Use the real build output so bytes and first-screen files are the shipped ones.
  cpSync(join(webDir, "dist"), distDir, { recursive: true });
  writeFileSync(
    join(distDir, "probe.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  );
  writeFileSync(join(distDir, "probe.webp"), Buffer.from("RIFF"));
  mkdirSync(join(distDir, "assets", "fonts"), { recursive: true });
  writeFileSync(join(distDir, "assets", "fonts", "secret.txt"), "SECRET");
  writeFileSync(join(dir, "outside.ttf"), "OUTSIDE");
  symlinkSync(
    join(dir, "outside.ttf"),
    join(distDir, "assets", "fonts", "post-cjk-subset.0123456789.ttf"),
  );

  const boardPath = join(dir, "board.sqlite");
  const b = new Board(boardPath, "alpha");
  cleanups.push(() => b.close());
  b.migrate();
  b.register({ agent: "worker-1", read: ["room"], publish: ["room"] });

  let auth;
  if (mode === "auth") {
    const store = IdentityStore.open(identityStorePath(boardPath), {
      boardPath,
      adminSubs: [],
    });
    cleanups.push(() => store.close());
    const oidcClient = new OidcClient({
      issuer: "http://127.0.0.1:9/oidc",
      clientId: "nb-web-client",
      redirectUri: "http://127.0.0.1/auth/callback",
    });
    auth = {
      identityStore: store,
      oidcClient,
      botIconsDir: resolve(webDir, "../bot-icons"),
      projectBoard: b,
    };
  }
  const server = createAppServer({
    port: 0,
    dataRoot: dir,
    projectsFile: "",
    distDir,
    auth,
  });
  cleanups.push(() => server.stop(true));
  return {
    base: "http://127.0.0.1:" + server.port,
    port: server.port!,
    distDir,
  };
}

function setupPort(base: string) {
  return Number(new URL(base).port);
}

/** Raw request so the path is sent exactly as written (no client-side normalization). */
function rawGet(
  port: number,
  path: string,
): Promise<{ status: number; body: Buffer }> {
  return new Promise((res, rej) => {
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(
        "GET " +
          path +
          " HTTP/1.1\r\nHost: 127.0.0.1:" +
          port +
          "\r\nConnection: close\r\n\r\n",
      );
    });
    const chunks: Buffer[] = [];
    sock.on("data", (c) => chunks.push(Buffer.from(c)));
    sock.on("error", rej);
    sock.on("end", () => {
      const all = Buffer.concat(chunks);
      const status = Number(all.subarray(0, 20).toString().split(" ")[1]);
      const idx = all.indexOf("\r\n\r\n");
      res({ status, body: all.subarray(idx + 4) });
    });
  });
}

for (const mode of ["legacy", "auth"] as const) {
  test(
    "(" +
      mode +
      ") font, charset and manifest: 200, bytes equal build output, types and caching (#42)",
    async () => {
      const { base, distDir } = setup(mode);
      for (const [path, type, cache] of [
        [FONT, "font/ttf", "public, max-age=31536000, immutable"],
        [CHARSET, "application/json", "public, max-age=31536000, immutable"],
        [MANIFEST, "application/json", "no-cache"],
      ] as const) {
        const r = await fetch(base + path);
        expect(r.status).toBe(200);
        expect(r.headers.get("content-type")).toBe(type);
        expect(r.headers.get("cache-control")).toBe(cache);
        const got = Buffer.from(await r.arrayBuffer());
        const disk = readFileSync(join(distDir, "." + path));
        const committed = readFileSync(join(assetsDir, path.split("/").pop()!));
        expect(got.equals(disk)).toBe(true);
        expect(got.equals(committed)).toBe(true);
      }
      // Hashed names match content.
      expect(
        sha(readFileSync(join(assetsDir, FONT.split("/").pop()!))).slice(0, 10),
      ).toBe(FONT.match(/\.([0-9a-f]{10})\.ttf$/)![1]);
      expect(
        sha(readFileSync(join(assetsDir, CHARSET.split("/").pop()!))).slice(
          0,
          10,
        ),
      ).toBe(CHARSET.match(/\.([0-9a-f]{10})\.json$/)![1]);
    },
  );

  test(
    "(" +
      mode +
      ") missing font files and files outside the allowlist are 404 (#42)",
    async () => {
      const { base, port } = setup(mode);
      for (const p of [
        "/assets/fonts/post-cjk-subset.0000000000.ttf",
        "/assets/fonts/post-cjk-charset.0000000000.json",
        "/assets/fonts/post-cjk-subset.0123456789.ttf", // symlink to a file outside dist
        "/assets/fonts/post-cjk-subset.ttf",
        "/assets/fonts/secret.txt",
        "/assets/fonts/OFL-NotoSansSC.txt",
        "/assets/fonts/build-record.json",
        "/assets/fonts/",
        "/assets/",
        "/assets/fonts/post-cjk-subset.668899d158.ttf.bak",
      ]) {
        const r = await rawGet(port, p);
        expect(r.status, p).toBe(404);
        expect(r.body.toString()).not.toContain("SECRET");
        expect(r.body.toString()).not.toContain("OUTSIDE");
      }
      for (const p of [
        "/assets/fonts/../../../blackboard-web/server.ts",
        "/assets/fonts/..%2f..%2fserver.ts",
        "/assets/fonts/%2e%2e/%2e%2e/server.ts",
        "/assets/fonts/..%2F..%2F..%2Fetc%2Fpasswd",
        "/assets/fonts/%2e%2e%2fsecret.txt",
        "/assets//fonts/post-cjk-manifest.json",
      ]) {
        const r = await rawGet(port, p);
        expect(r.status, p).not.toBe(200);
        expect(r.body.toString(), p).not.toContain("createAppServer");
        expect(r.body.toString(), p).not.toContain("root:");
      }
      void base;
    },
  );

  test(
    "(" +
      mode +
      ") CSP of font, charset and manifest responses equals the page CSP, character for character (#42)",
    async () => {
      const { base } = setup(mode);
      // Login mode redirects "/" to /auth/login when unauthenticated; index.html is the page in both modes.
      const page = await fetch(
        base + (mode === "legacy" ? "/" : "/index.html"),
        { redirect: "manual" },
      );
      expect(page.status).toBe(200);
      const pageCsp = page.headers.get("content-security-policy");
      expect(pageCsp).toBe(
        "default-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
      );
      for (const p of [FONT, CHARSET, MANIFEST]) {
        const r = await fetch(base + p);
        expect(r.status).toBe(200);
        expect(r.headers.get("content-security-policy")).toBe(pageCsp);
      }
    },
  );

  test(
    "(" + mode + ") existing static files are unaffected (#42)",
    async () => {
      const { base, distDir } = setup(mode);
      const names = readdirSync(distDir);
      const js = names.find((n) => n.endsWith(".js"))!;
      const css = names.find((n) => n.endsWith(".css"))!;
      for (const n of ["index.html", js, css]) {
        const r = await fetch(base + "/" + n, { redirect: "manual" });
        expect(r.status, n).toBe(200);
        expect(
          Buffer.from(await r.arrayBuffer()).equals(
            readFileSync(join(distDir, n)),
          ),
          n,
        ).toBe(true);
      }
      if (mode === "auth") {
        for (const n of ["probe.png", "probe.webp"]) {
          const r = await fetch(base + "/" + n);
          expect(r.status, n).toBe(200);
        }
      }
      // Unknown extension stays rejected as before.
      const other = await rawGet(setupPort(base), "/nope-" + mode + ".txt");
      expect(other.status).toBe(mode === "legacy" ? 404 : 302);
    },
  );
}

test("first-screen HTML and CSS neither preload nor reference the font assets (#42)", async () => {
  const dist = join(webDir, "dist");
  const html = readFileSync(join(dist, "index.html"), "utf8");
  expect(html).not.toMatch(/preload/i);
  for (const n of readdirSync(dist).filter((n) => /\.(html|css)$/.test(n))) {
    const text = readFileSync(join(dist, n), "utf8");
    expect(text, n).not.toContain("post-cjk");
    expect(text, n).not.toContain("/assets/fonts");
    expect(text, n).not.toMatch(/@font-face/i);
  }
  // The shipped JS bundle does not reference the font either, so nothing loads it before export code asks.
  for (const n of readdirSync(dist).filter((n) => n.endsWith(".js"))) {
    expect(readFileSync(join(dist, n), "utf8"), n).not.toContain("post-cjk");
  }
  const { base } = setup("legacy");
  const served = await (await fetch(base + "/")).text();
  expect(served).toBe(html);
});

test("charset JSON lists exactly the code points in the subset cmap, including U+25A1 and excluding the missing-glyph emoji (#42)", async () => {
  const charset = JSON.parse(
    readFileSync(join(assetsDir, CHARSET.split("/").pop()!), "utf8"),
  ) as {
    version: number;
    font: string;
    codepoints: number[];
  };
  expect(charset.version).toBe(1);
  expect(charset.font).toBe(FONT.split("/").pop()!);
  const sorted = [...charset.codepoints].sort((a, b) => a - b);
  expect(charset.codepoints).toEqual(sorted);
  expect(new Set(charset.codepoints).size).toBe(charset.codepoints.length);

  const script =
    "import json,sys\nfrom fontTools.ttLib import TTFont\nf=TTFont(sys.argv[1])\nprint(json.dumps({'cmap':sorted(f.getBestCmap().keys()),'glyf':'glyf' in f,'cff':'CFF ' in f,'glyphs':len(f.getGlyphOrder())}))\n";
  const py = Bun.spawnSync([
    "python3",
    "-c",
    script,
    join(assetsDir, FONT.split("/").pop()!),
  ]);
  expect(py.exitCode, py.stderr.toString()).toBe(0);
  const info = JSON.parse(py.stdout.toString()) as {
    cmap: number[];
    glyf: boolean;
    cff: boolean;
  };
  expect(info.glyf).toBe(true);
  expect(info.cff).toBe(false);
  expect(charset.codepoints).toEqual(info.cmap);

  const set = new Set(charset.codepoints);
  const need = (a: number, b: number) => {
    for (let c = a; c <= b; c++)
      expect(set.has(c), "U+" + c.toString(16)).toBe(true);
  };
  need(0x20, 0x7e); // ASCII
  for (const ch of "，。！？；：“”‘’（）《》〈〉【】…—～、")
    expect(set.has(ch.codePointAt(0)!), ch).toBe(true);
  need(0x3000, 0x303f); // CJK symbols and punctuation
  need(0xff01, 0xff5e); // full-width ASCII and punctuation (F-03)
  for (const ch of "ASCII abc 123，中文标点！（全角）中文汉字：啊、座。日本語：ひらがな、カタカナ。")
    if (ch !== " ") expect(set.has(ch.codePointAt(0)!), ch).toBe(true);
  need(0x3041, 0x3096); // hiragana
  need(0x30a1, 0x30fa); // katakana
  // GB2312 level 1 and 2 hanzi: 6763
  let han = 0;
  for (let hi = 0xb0; hi <= 0xf7; hi++)
    for (let lo = 0xa1; lo <= 0xfe; lo++) {
      try {
        const ch = new TextDecoder("gb2312" as never, { fatal: true }).decode(
          new Uint8Array([hi, lo]),
        );
        const cp = ch.codePointAt(0)!;
        if (cp >= 0x4e00 && cp <= 0x9fff) {
          han++;
          expect(set.has(cp)).toBe(true);
        }
      } catch {}
    }
  expect(han).toBe(6763);
  // Three UI languages' PDF field labels.
  for (const ch of "项目作者发帖时间序号（seq）ProjectAuthorPostedatPostnumberプロジェクト投稿者投稿日時投稿番号")
    expect(set.has(ch.codePointAt(0)!), ch).toBe(true);
  // Placeholder used by the frontend for missing glyphs.
  expect(set.has(0x25a1)).toBe(true);
  // Missing-glyph sample emoji must not be covered.
  expect(set.has(0x1f600)).toBe(false);
  expect(set.has(0x1f44d)).toBe(false);
});

test("regenerated font and charset contain the complete kana ranges, punctuation and F-03 samples (#42)", () => {
  const charset = JSON.parse(
    readFileSync(join(assetsDir, CHARSET.split("/").pop()!), "utf8"),
  ) as { codepoints: number[] };
  const script =
    "import json,sys\n" +
    "from fontTools.ttLib import TTFont\n" +
    "f=TTFont(sys.argv[1])\n" +
    "g=f['glyf']\n" +
    "m=f.getBestCmap()\n" +
    "print(json.dumps({'cmap':sorted(m.keys()),'glyph':sorted(c for c,n in m.items() if n!='.notdef' and n in g.glyphs)}))\n";
  const py = Bun.spawnSync([
    "python3",
    "-c",
    script,
    join(assetsDir, FONT.split("/").pop()!),
  ]);
  expect(py.exitCode, py.stderr.toString()).toBe(0);
  const info = JSON.parse(py.stdout.toString()) as {
    cmap: number[];
    glyph: number[];
  };

  const noMissing =
    "ASCII abc 123，中文标点！（全角）中文汉字：啊、座。日本語：ひらがな、カタカナ。語時ー。コーヒー";
  const missingSample = "开始😀語時ー中间👍结束😀";
  const required = [
    0x30fc, // prolonged sound mark
    0x30fb, // katakana middle dot
    0x8a9e, // 語
    0x6642, // 時
    0x25a1, // placeholder
    ...[...noMissing].map((ch) => ch.codePointAt(0)!),
    ...[...missingSample]
      .map((ch) => ch.codePointAt(0)!)
      .filter((cp) => cp !== 0x1f600 && cp !== 0x1f44d),
  ];
  for (let cp = 0x3041; cp <= 0x3096; cp++) required.push(cp);
  for (let cp = 0x30a1; cp <= 0x30fa; cp++) required.push(cp);

  const definition = JSON.parse(
    readFileSync(join(webDir, "scripts", "post-font", "codepoints.json"), "utf8"),
  ) as {
    ranges: { start: string; end: string }[];
    characters: { name: string; text: string }[];
  };
  const record = JSON.parse(readFileSync(join(assetsDir, "build-record.json"), "utf8")) as {
    source: { sha256: string };
    inputs: Record<string, string>;
    coverage: { requestedButNotInSource: string[]; cmapCodepoints: number };
  };
  const absentFromSource = new Set(
    record.coverage.requestedButNotInSource.map((v) => parseInt(v.slice(2), 16)),
  );
  const rangePoints: number[] = [];
  for (const r of definition.ranges)
    for (let cp = parseInt(r.start.slice(2), 16); cp <= parseInt(r.end.slice(2), 16); cp++)
      if (!absentFromSource.has(cp)) rangePoints.push(cp);
  const definedCharacters = definition.characters.flatMap((e) =>
    [...e.text].map((ch) => ch.codePointAt(0)!),
  );

  for (const [label, values] of [
    ["charset", charset.codepoints],
    ["ttf cmap", info.cmap],
    ["ttf glyphs", info.glyph],
  ] as const) {
    const have = new Set<number>(values);
    const missing = [...new Set(required)].filter((cp) => !have.has(cp));
    expect(missing.map((cp) => cp.toString(16)), label).toEqual([]);
    expect(rangePoints.filter((cp) => !have.has(cp)), label + " ranges").toEqual([]);
    expect(definedCharacters.filter((cp) => !have.has(cp)), label + " input characters").toEqual([]);
    expect(have.has(0x1f600), label).toBe(false);
    expect(have.has(0x1f44d), label).toBe(false);
  }

  for (const [name, hash] of Object.entries(record.inputs))
    expect(sha(readFileSync(join(webDir, "scripts", "post-font", name))), name).toBe(hash);
  expect(record.coverage.cmapCodepoints).toBe(charset.codepoints.length);

  // When the full source font is supplied, independently verify the recorded omissions.
  const source = process.env.POST_FONT_SOURCE;
  if (source) {
    expect(sha(readFileSync(source))).toBe(record.source.sha256);
    const sp = Bun.spawnSync(["python3", "-c", script, source]);
    expect(sp.exitCode, sp.stderr.toString()).toBe(0);
    const sourceSet = new Set<number>((JSON.parse(sp.stdout.toString()) as { cmap: number[] }).cmap);
    for (const r of definition.ranges)
      for (let cp = parseInt(r.start.slice(2), 16); cp <= parseInt(r.end.slice(2), 16); cp++)
        expect(absentFromSource.has(cp), "U+" + cp.toString(16)).toBe(!sourceSet.has(cp));
  }
});
