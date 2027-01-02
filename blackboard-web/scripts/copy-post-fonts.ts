// Copies the committed #42 D4 font assets into dist/assets/fonts after `bun build`.
// bun build does not empty dist, so stale hashed files from earlier builds are moved to a
// trash directory (never deleted) before copying.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { join, resolve } from "node:path";

const webDir = resolve(import.meta.dir, "..");
const src = join(webDir, "assets", "fonts");
const dest = join(webDir, "dist", "assets", "fonts");

if (!existsSync(src)) {
  console.error("copy-post-fonts: missing " + src);
  process.exit(1);
}
const wanted = new Set(readdirSync(src));
if (existsSync(dest)) {
  const stale = readdirSync(dest).filter((n) => !wanted.has(n));
  if (stale.length) {
    const trash = join(webDir, ".font-trash", String(Date.now()));
    mkdirSync(trash, { recursive: true });
    for (const n of stale) renameSync(join(dest, n), join(trash, n));
  }
}
mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true });
console.log("copy-post-fonts: " + [...wanted].sort().join(", "));
