import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import type { GoalOptions } from "./goals";
import { verify } from "./workspaces";

export function positive(raw: string | undefined, fallback: number) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw Error("expected positive integer");
  return value;
}

export function usageCap(
  read: () => { calls: number; prompt: number; completion: number; estimatedUSD: number | null },
  tokens?: string,
  usd?: string,
) {
  if (tokens === undefined && usd === undefined) return undefined;
  const tokenLimit = tokens === undefined ? Infinity : positive(tokens, 1);
  const dollars = usd === undefined ? Infinity : Number(usd);
  if (usd !== undefined && (!Number.isFinite(dollars) || dollars <= 0))
    throw Error("invalid --usd");
  return () => {
    const usage = read();
    if (usage.prompt + usage.completion >= tokenLimit) return true;
    if (usd === undefined || !usage.calls) return false;
    // Do not silently treat an unpriced request as zero dollars.
    return usage.estimatedUSD === null || usage.estimatedUSD >= dollars;
  };
}

// Operator-selected file. No executable name, shell fragment, or argv from a model.
export function hostCheck(
  script?: string,
  workspace?: string,
  suite?: string,
  project?: string,
): Pick<GoalOptions, "verify"> & { fingerprint?: string } {
  if (script && workspace) throw Error("choose one verifier");
  if (!script && !workspace) return {};
  const path = realpathSync(script ?? workspace!);
  const digest = () => new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
  const hash = digest();
  if (workspace && JSON.parse(readFileSync(path, "utf8")).project !== project)
    throw Error("workspace policy must match project");
  return {
    fingerprint: JSON.stringify([path, hash, suite]),
    verify(input) {
      if (digest() !== hash) throw Error("verification policy changed");
      if (workspace)
        return verify(
          path,
          suite ?? "tests",
          input.artifact,
          input.task === null,
          input.submissions,
        );
      const run = spawnSync(process.execPath, [path], {
        input: JSON.stringify(input),
        timeout: 15000,
        maxBuffer: 65536,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          LANG: "en_US.UTF-8",
          // Lets an operator force the unsandboxed checker fallback (tests).
          ...(process.env.NEO_CHECK_SANDBOX ? { NEO_CHECK_SANDBOX: process.env.NEO_CHECK_SANDBOX } : {}),
        },
      });
      const evidence = (run.stdout || run.stderr || run.error?.message || "").trim().slice(0, 1500);
      return { ok: run.status === 0 && !!evidence, evidence: evidence || "missing evidence" };
    },
  };
}
