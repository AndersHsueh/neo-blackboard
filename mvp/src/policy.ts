// Host-owned fixed model policy. Never accept provider/model choices from a model or job input.
export type ModelCallKind = "primary" | "retry" | "advisor" | "subtask";

export interface ModelPrice {
  provider: string;
  model: string;
  /** USD per million tokens. One token costs this many micro-USD. */
  input: number;
  output: number;
}

export interface ModelPolicy {
  provider: string;
  model: string;
  tier?: string;
  reasoningEffort?: string;
  autoModel: false;
  fallback: false;
  advisor: "off" | "explicit";
  advisorProvider?: string;
  advisorModel?: string;
  advisorReasoningEffort?: string;
  /** Conservative upper bound for one advisor call, separate from the main model. */
  advisorMaxCallMicroUSD?: number;
  maxCalls: number;
  maxCallMicroUSD: number;
  feeLimitMicroUSD: number;
  principalCents: number;
  pricing: ModelPrice[];
}

export interface NeoConfigLike {
  model: string;
  providerName?: string;
  modelTier?: string;
  reasoningEffort?: string;
  modelFallback?: unknown[];
  modelRoutes?: Record<
    string,
    { provider?: string; model?: string; fallbackAllowed?: boolean } | undefined
  >;
  routes?: Record<
    string,
    { provider?: string; model?: string; fallbackAllowed?: boolean } | undefined
  >;
  classifierProvider?: string;
  classifierModel?: string;
  advisor?: { enabled: boolean; provider?: string; model?: string; reasoningEffort?: string };
  [key: string]: unknown;
}

const idPattern = /^[\p{L}\p{N}_.:@/-]{1,160}$/u;
const allowed = new Set([
  "provider",
  "model",
  "tier",
  "reasoningEffort",
  "autoModel",
  "fallback",
  "advisor",
  "advisorProvider",
  "advisorModel",
  "advisorReasoningEffort",
  "advisorMaxCallMicroUSD",
  "maxCalls",
  "maxCallMicroUSD",
  "feeLimitMicroUSD",
  "principalCents",
  "pricing",
]);

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !idPattern.test(value))
    throw Error("invalid model policy " + field);
  return value;
}

function positiveInt(value: unknown, field: string, min = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    throw Error("invalid model policy " + field);
  return value;
}

function price(value: unknown): ModelPrice {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("invalid model price");
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((k) => !["provider", "model", "input", "output"].includes(k)))
    throw Error("invalid model price fields");
  const provider = text(raw.provider, "price.provider");
  const model = text(raw.model, "price.model");
  if (
    typeof raw.input !== "number" ||
    typeof raw.output !== "number" ||
    !Number.isFinite(raw.input) ||
    !Number.isFinite(raw.output) ||
    raw.input < 0 ||
    raw.output < 0
  )
    throw Error("invalid model price");
  return { provider, model, input: raw.input, output: raw.output };
}

/** Strict host parser. Auto model selection and model failover are rejected, not silently ignored. */
export function normalizeModelPolicy(input: unknown): ModelPolicy {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw Error("invalid model policy");
  const raw = input as Record<string, unknown>;
  if (Object.keys(raw).some((k) => !allowed.has(k))) throw Error("invalid model policy fields");
  const provider = text(raw.provider, "provider");
  const model = text(raw.model, "model");
  const tier = raw.tier === undefined ? undefined : text(raw.tier, "tier");
  const reasoningEffort =
    raw.reasoningEffort === undefined ? undefined : text(raw.reasoningEffort, "reasoningEffort");
  if (raw.autoModel !== undefined && raw.autoModel !== false)
    throw Error("auto model selection is not allowed by host policy");
  if (raw.fallback !== undefined && raw.fallback !== false)
    throw Error("model failover is not allowed by host policy");
  const advisor = raw.advisor ?? "off";
  if (advisor !== "off" && advisor !== "explicit") throw Error("advisor must be off or explicit");
  let advisorProvider: string | undefined;
  let advisorModel: string | undefined;
  let advisorReasoningEffort: string | undefined;
  if (advisor === "explicit") {
    advisorProvider = text(raw.advisorProvider, "advisorProvider");
    advisorModel = text(raw.advisorModel, "advisorModel");
    advisorReasoningEffort =
      raw.advisorReasoningEffort === undefined
        ? undefined
        : text(raw.advisorReasoningEffort, "advisorReasoningEffort");
  } else if (
    raw.advisorProvider !== undefined ||
    raw.advisorModel !== undefined ||
    raw.advisorReasoningEffort !== undefined
  ) {
    throw Error("advisor binding requires explicit advisor policy");
  }
  if (advisor !== "explicit" && raw.advisorMaxCallMicroUSD !== undefined)
    throw Error("advisor reservation requires explicit advisor policy");
  const maxCalls = positiveInt(raw.maxCalls, "maxCalls");
  const maxCallMicroUSD = positiveInt(raw.maxCallMicroUSD, "maxCallMicroUSD");
  const feeLimitMicroUSD = positiveInt(raw.feeLimitMicroUSD, "feeLimitMicroUSD");
  if (feeLimitMicroUSD < maxCallMicroUSD)
    throw Error("fee limit must cover one conservative call reservation");
  const principalCents = positiveInt(raw.principalCents, "principalCents", 0);
  if (raw.pricing !== undefined && !Array.isArray(raw.pricing))
    throw Error("invalid model pricing");
  const seen = new Set<string>();
  const pricing = (raw.pricing === undefined ? [] : raw.pricing)
    .map(price)
    .map((p) => ({ p, key: JSON.stringify([p.provider, p.model]) }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(({ p, key }) => {
      if (seen.has(key)) throw Error("duplicate model price");
      seen.add(key);
      return p;
    });
  return {
    provider,
    model,
    ...(tier ? { tier } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    autoModel: false,
    fallback: false,
    advisor,
    ...(advisorProvider ? { advisorProvider, advisorModel } : {}),
    ...(advisorReasoningEffort ? { advisorReasoningEffort } : {}),
    ...(raw.advisorMaxCallMicroUSD !== undefined
      ? { advisorMaxCallMicroUSD: positiveInt(raw.advisorMaxCallMicroUSD, "advisorMaxCallMicroUSD") }
      : {}),
    maxCalls,
    maxCallMicroUSD,
    feeLimitMicroUSD,
    principalCents,
    pricing,
  };
}

/**
 * Arguments for ordinary Neo CLI entry points. The same policy feeds the resident worker.
 * Compatible with fixed online flags: -P <provider> -m <model> --auto off --no-fallback --advisor <spec>.
 */
export function cliArgs(policy: ModelPolicy, kind: ModelCallKind = "primary"): string[] {
  if (kind === "advisor" && policy.advisor !== "explicit")
    throw Error("advisor requires explicit call and host policy");
  const args = ["-P", policy.provider];
  if (policy.tier) args.push("-t", policy.tier);
  args.push("-m", policy.model, "--auto", "off", "--no-fallback");
  if (kind === "advisor")
    args.push("--advisor", policy.advisorProvider + "/" + policy.advisorModel);
  else args.push("--advisor", "off");
  return args;
}

const secretKey =
  /(api[-_]?key|authorization|proxy-authorization|cookie|set-cookie|secret|password|passwd|credential|(?:access|refresh|session|id|auth)[-_]?token$|^token$)/i;
const secretValue =
  /\b(?:sk|ghp|gho|ghs|xoxb|xoxp)[-_][A-Za-z0-9_-]{6,}\b|\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;

/** Redact credentials in request parameters before recording them. Token counts are preserved. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[TRUNCATED]";
  if (typeof value === "string") return value.replace(secretValue, "[REDACTED]");
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = secretKey.test(key) ? "[REDACTED]" : redact(item, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** Canonical actual request parameters recorded with every model call entry point. */
export function requestRecord(
  policy: ModelPolicy,
  kind: ModelCallKind,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  if (kind === "advisor" && policy.advisor !== "explicit")
    throw Error("advisor requires explicit call and host policy");
  const advisor =
    kind === "advisor"
      ? {
          enabled: true,
          provider: policy.advisorProvider,
          model: policy.advisorModel,
          reasoningEffort: policy.advisorReasoningEffort ?? null,
          explicit: true,
        }
      : { enabled: false };
  const base = {
    kind,
    provider: policy.provider,
    model: policy.model,
    tier: policy.tier ?? null,
    reasoningEffort: policy.reasoningEffort ?? null,
    autoModel: false,
    fallback: false,
    advisor,
  };
  // Extra client details are recorded but can never override host-fixed fields.
  return redact({ ...extra, ...base }) as Record<string, unknown>;
}

/** Enforce a fixed policy on a loaded Neo config, shared by the resident worker and tests. */
export function applyPolicyToConfig(
  cfg: NeoConfigLike,
  policy: ModelPolicy,
  kind: ModelCallKind = "primary",
  switchProvider?: (
    cfg: NeoConfigLike,
    provider: string,
    opts: { manual: boolean },
  ) => { ok: boolean },
): NeoConfigLike {
  if (kind === "advisor" && policy.advisor !== "explicit")
    throw Error("advisor requires explicit call and host policy");
  if (switchProvider) {
    if (!switchProvider(cfg, policy.provider, { manual: true }).ok)
      throw Error("policy provider unavailable");
  } else if (cfg.providerName === undefined) {
    cfg.providerName = policy.provider;
  } else if (cfg.providerName !== policy.provider) {
    throw Error("policy provider unavailable");
  }
  cfg.model = policy.model;
  if (policy.tier !== undefined) cfg.modelTier = policy.tier;
  if (policy.reasoningEffort !== undefined) cfg.reasoningEffort = policy.reasoningEffort;
  cfg.modelFallback = [];
  for (const table of [cfg.modelRoutes, cfg.routes])
    if (table)
      for (const route of Object.values(table)) {
        if (!route) continue;
        route.provider = policy.provider;
        route.model = policy.model;
        route.fallbackAllowed = false;
      }
  if (cfg.classifierProvider !== undefined) cfg.classifierProvider = policy.provider;
  if (cfg.classifierModel !== undefined) cfg.classifierModel = policy.model;
  cfg.advisor =
    kind === "advisor"
      ? {
          enabled: true,
          provider: policy.advisorProvider,
          model: policy.advisorModel,
          ...(policy.advisorReasoningEffort ? { reasoningEffort: policy.advisorReasoningEffort } : {}),
        }
      : { enabled: false };
  return cfg;
}
