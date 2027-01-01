import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { BOARD_SCHEDULE_SCHEMA_VERSION, migrationCommand, type Store } from "./storage";
import { append, name, normalizeResult, principal } from "./contracts";
import type { ContractsV2 } from "./contracts-v2";
import type { Fact } from "./types";
import { isNewProjectPayload } from "./identity";

export interface ExternalContractBinding {
  org: string;
  /** Target role that will execute the dispatched contract task (must have "submit" capability). */
  role: string;
  /** Optional prefix for deterministic task/action keys. Defaults to "external". */
  prefix?: string;
}

export interface ExternalSourceInput {
  source: string;
  project: string;
  /**
   * Secret reference resolved at runtime by the host:
   * - "env:VAR_NAME" or bare "VAR_NAME" (environment variable name)
   * - "file:/path/to/secret" (host-side secret file path)
   * Plaintext HMAC secrets are never stored in SQLite.
   */
  secretRef: string;
  /** Board agent identity used to publish accepted external events. */
  agent: string;
  /** The only topic this source may publish to. */
  topic: string;
  /** Allowed event types for this source. */
  types: string[];
  /** Optional #2 contract binding for dispatch authorization and task creation. */
  contract?: ExternalContractBinding;
}

export interface ExternalSource {
  source: string;
  project: string;
  secretRef: string;
  agent: string;
  topic: string;
  types: string[];
  enabled: boolean;
  contract?: ExternalContractBinding;
}

interface StoredSource {
  source: string;
  project: string;
  secretRef: string;
  agent: string;
  topic: string;
  types: string[];
  contract?: ExternalContractBinding;
}

export interface ExternalEventInput {
  source: string;
  project: string;
  /** Source-scoped event ID; replays with the same ID are idempotent. */
  id: string;
  type: string;
  payload: unknown;
  sentAt: number;
}

export interface SignedExternalEvent extends ExternalEventInput {
  signature: string;
}

const MAX_PAYLOAD_CHARS = 8192;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function requireExternalSchema(s: Store) {
  const version = s.schemaVersion;
  if (version < BOARD_SCHEDULE_SCHEMA_VERSION) {
    throw Error(
      "SCHEMA_UPGRADE_REQUIRED: external event operations require board schema v" +
        BOARD_SCHEDULE_SCHEMA_VERSION +
        " (current schema v" +
        version +
        "); run `" +
        migrationCommand(s.path) +
        "` before enabling external events",
    );
  }
}

function fields(obj: unknown, allowed: string[]) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw Error("invalid fields");
  if (Object.keys(obj as object).some((k) => !allowed.includes(k))) throw Error("invalid fields");
}

function secretOk(secret: unknown): secret is string {
  return typeof secret === "string" && secret.length >= 16 && secret.length <= 256 && !secret.includes("\0");
}

export function validateSecretRef(ref: unknown): string {
  if (
    typeof ref !== "string" ||
    !ref.length ||
    ref.length > 512 ||
    ref.includes("\0") ||
    ref.includes("\r") ||
    ref.includes("\n")
  )
    throw Error("invalid secretRef");
  if (ref.startsWith("env:")) {
    const envName = ref.slice(4);
    if (!ENV_NAME_RE.test(envName)) throw Error("invalid secretRef");
    return ref;
  }
  if (ref.startsWith("file:")) {
    const filePath = ref.slice(5);
    if (!filePath.trim()) throw Error("invalid secretRef");
    return ref;
  }
  if (ENV_NAME_RE.test(ref)) return ref;
  throw Error("invalid secretRef");
}

export function resolveSecretRef(
  ref: string,
  env: Record<string, string | undefined> = process.env,
): string {
  validateSecretRef(ref);
  let value: string | undefined;
  if (ref.startsWith("file:")) {
    const filePath = ref.slice(5);
    if (!existsSync(filePath)) throw Error("unresolved secretRef");
    try {
      value = readFileSync(filePath, "utf8").replace(/\r?\n$/, "");
    } catch {
      throw Error("unresolved secretRef");
    }
  } else {
    const envName = ref.startsWith("env:") ? ref.slice(4) : ref;
    value = env[envName];
  }
  if (!secretOk(value)) throw Error("unresolved secretRef");
  return value;
}

function normalizeContract(input: unknown): ExternalContractBinding | undefined {
  if (input === undefined) return undefined;
  fields(input, ["org", "role", "prefix"]);
  const c = input as ExternalContractBinding;
  const out: ExternalContractBinding = {
    org: name(c.org),
    role: name(c.role),
  };
  if (c.prefix !== undefined) out.prefix = name(c.prefix);
  return out;
}

function contractKey(prefix: string, source: string, eventId: string) {
  const raw = prefix + ":" + source + ":" + eventId;
  if (raw.length <= 160) return name(raw);
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 24);
  return name(prefix.slice(0, 32) + ":" + hash);
}

/** Stable JSON coverage for signing and storage. Rejects non-JSON values. */
export function canonicalize(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): string => {
    if (depth > 16) throw Error("payload too deep");
    if (v === null) return "null";
    const kind = typeof v;
    if (kind === "string" || kind === "boolean") return JSON.stringify(v);
    if (kind === "number") {
      if (!Number.isFinite(v)) throw Error("invalid payload");
      return JSON.stringify(v);
    }
    if (Array.isArray(v)) return "[" + v.map((x) => walk(x, depth + 1)).join(",") + "]";
    if (kind === "object") {
      const obj = v as Record<string, unknown>;
      if (seen.has(obj)) throw Error("cyclic payload");
      seen.add(obj);
      const keys = Object.keys(obj).sort();
      const out =
        "{" +
        keys.map((k) => JSON.stringify(k) + ":" + walk(obj[k], depth + 1)).join(",") +
        "}";
      seen.delete(obj);
      return out;
    }
    throw Error("invalid payload");
  };
  const text = walk(value, 0);
  if (text.length > MAX_PAYLOAD_CHARS) throw Error("payload too large");
  return text;
}

function signingBytes(event: ExternalEventInput, canonicalPayload: string) {
  if (!Number.isSafeInteger(event.sentAt) || event.sentAt < 0) throw Error("invalid sentAt");
  return [
    "v1",
    event.source,
    event.project,
    event.id,
    event.type,
    String(event.sentAt),
    canonicalPayload,
  ].join("\n");
}

export function signExternalEvent(secret: string, event: ExternalEventInput): SignedExternalEvent {
  if (!secretOk(secret)) throw Error("invalid secret");
  fields(event, ["source", "project", "id", "type", "payload", "sentAt"]);
  const payload = canonicalize(event.payload);
  const signature = createHmac("sha256", secret).update(signingBytes(event, payload)).digest("hex");
  return { ...event, payload: JSON.parse(payload), signature };
}

function publicSource(row: { config: string; enabled: number }): ExternalSource {
  const c = JSON.parse(row.config) as StoredSource;
  const out: ExternalSource = {
    source: c.source,
    project: c.project,
    secretRef: c.secretRef,
    agent: c.agent,
    topic: c.topic,
    types: c.types,
    enabled: row.enabled === 1,
  };
  if (c.contract) out.contract = c.contract;
  return out;
}

export function registerSource(s: Store, input: ExternalSourceInput): ExternalSource {
  requireExternalSchema(s);
  fields(input, ["source", "project", "secretRef", "agent", "topic", "types", "contract"]);
  const source = name(input.source);
  const project = name(input.project);
  const secretRef = validateSecretRef(input.secretRef);
  const agent = name(input.agent);
  const topic = name(input.topic);
  if (project !== s.project) throw Error("project mismatch");
  if (!Array.isArray(input.types) || !input.types.length || input.types.length > 16)
    throw Error("invalid event types");
  const types = [...new Set(input.types.map(name))].sort();
  const { grant } = principal(s, agent);
  if (!grant.publish.includes(topic)) throw Error("publish denied");
  const contract = normalizeContract(input.contract);
  const stored: StoredSource = { source, project, secretRef, agent, topic, types };
  if (contract) stored.contract = contract;
  const config = JSON.stringify(stored);
  const old = s.one<{ config: string; enabled: number }>(
    "SELECT config,enabled FROM external_sources WHERE project=? AND source=?",
    s.project,
    source,
  );
  if (old) {
    if (old.config !== config) throw Error("source conflict");
    return publicSource(old);
  }
  s.run(
    "INSERT INTO external_sources(project,source,config,enabled) VALUES (?,?,?,1)",
    s.project,
    source,
    config,
  );
  s.record("source_register", agent, source, topic);
  return publicSource({ config, enabled: 1 });
}

export function setSourceEnabled(s: Store, source: string, enabled: boolean): ExternalSource {
  requireExternalSchema(s);
  if (typeof enabled !== "boolean") throw Error("invalid source state");
  const row = s.one<{ config: string; enabled: number }>(
    "SELECT config,enabled FROM external_sources WHERE project=? AND source=?",
    s.project,
    name(source),
  );
  if (!row) throw Error("unknown source");
  if ((row.enabled === 1) !== enabled) {
    s.run(
      "UPDATE external_sources SET enabled=? WHERE project=? AND source=?",
      enabled ? 1 : 0,
      s.project,
      source,
    );
    s.record("source_control", null, source, enabled ? "enabled" : "disabled");
    row.enabled = enabled ? 1 : 0;
  }
  return publicSource(row);
}

export function listSources(s: Store): ExternalSource[] {
  requireExternalSchema(s);
  return s
    .all<{ config: string; enabled: number }>(
      "SELECT config,enabled FROM external_sources WHERE project=? ORDER BY source",
      s.project,
    )
    .map(publicSource);
}

function digestOf(type: string, canonicalPayload: string) {
  return createHash("sha256").update(type + "\n" + canonicalPayload).digest("hex");
}

/**
 * Restricted, authenticated external event entry. Resolves secretRef at runtime,
 * verifies project, registered source, HMAC signature and allowed event type before
 * publishing through the normal board outbox (and optional ContractsV2 dispatch).
 * The event ID is idempotent per project and source.
 */
/** Check every string inside the payload as written (JSON canonical form escapes backslashes). */
function payloadDeclaresNewProject(value: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (typeof value === "string") return isNewProjectPayload(undefined, undefined, value);
  if (Array.isArray(value)) return value.some((v) => payloadDeclaresNewProject(v, depth + 1));
  if (value && typeof value === "object")
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) => isNewProjectPayload(undefined, undefined, k) || payloadDeclaresNewProject(v, depth + 1),
    );
  return false;
}

export function ingest(
  s: Store,
  signed: SignedExternalEvent,
  now = Date.now(),
  getContracts?: () => ContractsV2,
  secretResolver: (ref: string) => string = resolveSecretRef,
): Fact {
  requireExternalSchema(s);
  if (!Number.isSafeInteger(now) || now < 0) throw Error("invalid clock");
  fields(signed, ["source", "project", "id", "type", "payload", "sentAt", "signature"]);
  const source = name(signed.source);
  const project = name(signed.project);
  const id = name(signed.id);
  const type = name(signed.type);
  if (typeof signed.signature !== "string" || !/^[0-9a-f]{64}$/i.test(signed.signature))
    throw Error("invalid signature");
  if (!Number.isSafeInteger(signed.sentAt) || signed.sentAt < 0) throw Error("invalid sentAt");
  if (project !== s.project) throw Error("project mismatch");
  const row = s.one<{ config: string; enabled: number }>(
    "SELECT config,enabled FROM external_sources WHERE project=? AND source=?",
    s.project,
    source,
  );
  if (!row) throw Error("unknown source");
  if (row.enabled !== 1) throw Error("source disabled");
  const config = JSON.parse(row.config) as StoredSource;
  if (config.project !== s.project || config.source !== source) throw Error("source mismatch");

  const secret = secretResolver(config.secretRef);
  if (!secretOk(secret)) throw Error("unresolved secretRef");

  const payload = canonicalize(signed.payload);
  const expected = createHmac("sha256", secret)
    .update(signingBytes({ ...signed, source, project, id, type }, payload))
    .digest("hex");
  const provided = Buffer.from(signed.signature, "hex");
  const wanted = Buffer.from(expected, "hex");
  if (provided.length !== wanted.length || !timingSafeEqual(provided, wanted))
    throw Error("invalid signature");
  if (!config.types.includes(type)) throw Error("event type denied");

  // Signed external events are agent-side input: same #新项目# guard as publish/reply.
  if (isNewProjectPayload(config.topic, type, payload) || payloadDeclaresNewProject(signed.payload))
    throw Error("FORBIDDEN: 只有已认证的人类成员可以发布 #新项目#");

  const digest = digestOf(type, payload);
  const existing = s.one<{ digest: string; fact: string }>(
    "SELECT digest,fact FROM external_events WHERE project=? AND source=? AND event=?",
    s.project,
    source,
    id,
  );
  if (existing) {
    if (existing.digest !== digest) throw Error("external event conflict");
    const stored = s.one<{ fact: string }>(
      "SELECT fact FROM events WHERE project=? AND id=?",
      s.project,
      existing.fact,
    );
    if (!stored) throw Error("external receipt corrupt");
    const fact = JSON.parse(stored.fact) as Fact;
    s.record("external_replay", config.agent, fact.id, source + ":" + id);
    return fact;
  }

  const contracts = config.contract ? getContracts?.() : undefined;
  if (config.contract && !contracts) throw Error("contracts unavailable");
  const appt = config.contract
    ? contracts!.requireAgentCapability(s.project, config.contract.org, config.agent, "dispatch")
    : null;

  const { grant } = principal(s, config.agent);
  const result = normalizeResult(grant, { topic: config.topic, type, summary: payload });
  const fact = append(s, config.agent, result, "external:event:" + source + ":" + id);

  if (config.contract && contracts && appt) {
    const key = contractKey(config.contract.prefix ?? "external", source, id);
    contracts.dispatch({
      v: 2,
      project: s.project,
      org: config.contract.org,
      actor: { agent: config.agent, role: appt.role, generation: appt.generation },
      action: key,
      task: key,
      title: (type + " (" + source + ":" + id + ")").slice(0, 512),
      role: config.contract.role,
      workflow: fact.workflow,
      event: fact.id,
    });
  }

  s.run(
    "INSERT INTO external_events(project,source,event,digest,fact,received_at) VALUES (?,?,?,?,?,?)",
    s.project,
    source,
    id,
    digest,
    fact.id,
    now,
  );
  s.record("external_event", config.agent, fact.id, source + ":" + id + ":" + type);
  return fact;
}
