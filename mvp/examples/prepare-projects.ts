// Only prepare fresh directories and input data. No session, prompt, role or workflow is created.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const data = join(import.meta.dir, "../.data");
mkdirSync(data, { recursive: true, mode: 0o700 });
const root = mkdtempSync(join(data, "live-"));
const projects = Object.entries({
  pomodoro: ["ClockA", "ClockB"],
  media: ["MediaA", "MediaB"],
  timer: ["Pine", "Reed", "Lake", "Mint"],
}).map(([id, members]) => {
  const directories = members.map((name) => join(root, id, name));
  const kb = join(root, id, "kb");
  for (const path of [...directories, join(kb, "wiki"), join(kb, "raw")])
    mkdirSync(path, { recursive: true });
  const spec = readFileSync(join(import.meta.dir, "specs", id + ".txt"), "utf8").trimEnd();
  const title = id === "timer" ? "需求" : "交付要求";
  writeFileSync(join(kb, "raw/spec.txt"), spec + "\n");
  writeFileSync(
    join(kb, "wiki", title + ".md"),
    spec + "\n来源 raw/spec.txt#L1" + (spec.includes("\n") ? "-L2" : "") + "\n",
  );
  return { id, directories, knowledge: { provider: "karpathy-wiki", root: kb } };
});
const file = join(root, "projects.json");
writeFileSync(file, JSON.stringify({ projects }, null, 2) + "\n");
console.log(file);
