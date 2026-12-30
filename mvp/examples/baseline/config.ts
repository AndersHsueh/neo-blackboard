// Safe selection of the locally configured MiniMax provider. This loads Neo's own
// configuration (which contains API keys) but extracts only non-secret fields:
// provider name, protocol, endpoint URL, model names and tier. It never reads,
// returns, logs or serializes apiKey/api-key fields.
import { join } from "node:path";

export interface MiniMaxSelection {
  provider: string;
  protocol: "anthropic" | "openai";
  apiTypes: string[];
  upstreamBaseUrl: URL;
  models: Record<string, string>;
  tier: string;
  model: string;
  providerCount: number;
  candidateNames: string[];
}

const MINIMAX_HOST_SUFFIXES = [".minimaxi.com", ".minimax.io", ".minimax.com", ".minimax.chat", ".minimax.cn"];

export function isMiniMaxHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "minimaxi.com" ||
    host === "minimax.io" ||
    host === "minimax.com" ||
    host === "minimax.chat" ||
    host === "minimax.cn" ||
    MINIMAX_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  );
}

interface SanitizedProvider {
  name: string;
  protocol: "anthropic" | "openai";
  apiTypes: string[];
  baseUrl: URL;
  models: Record<string, string>;
}

export async function selectMiniMaxProvider(
  neoSourceDir: string,
  settingsDir: string,
  providerOverride?: string,
): Promise<MiniMaxSelection> {
  const configModule = (await import(join(neoSourceDir, "src/config.ts"))) as {
    loadConfig: (overrides?: Record<string, unknown>, options?: Record<string, unknown>) => any;
    providerBaseUrl: (provider: any, type: string) => string;
  };
  let cfg: any;
  try {
    cfg = configModule.loadConfig({}, { settingsDir, skipSpawnDir: true });
  } catch (err) {
    throw Error("无法读取本地 Neo 配置，拒绝启动：" + (err instanceof Error ? err.message : String(err)));
  }
  const providers: SanitizedProvider[] = [];
  for (const raw of Array.isArray(cfg.providers) ? cfg.providers : []) {
    const name = typeof raw?.name === "string" ? raw.name : "";
    const protocol = raw?.type === "anthropic" ? "anthropic" : raw?.type === "openai" ? "openai" : null;
    if (!name || !protocol) continue;
    let url: URL;
    try {
      url = new URL(String(configModule.providerBaseUrl(raw, protocol)));
    } catch {
      continue;
    }
    const models: Record<string, string> = {};
    for (const tier of ["default", "fast", "balanced", "deep_reasoning"]) {
      if (typeof raw?.models?.[tier] === "string") models[tier] = raw.models[tier];
    }
    // Intentionally do not copy raw.apiKey / raw["api-key"].
    providers.push({
      name,
      protocol,
      apiTypes: Array.isArray(raw?.apiTypes) ? raw.apiTypes.filter((x: unknown) => typeof x === "string") : [protocol],
      baseUrl: url,
      models,
    });
  }
  if (providers.length === 0) throw Error("本地配置没有可用 provider；拒绝启动。");

  const isMiniMaxProvider = (p: SanitizedProvider) => isMiniMaxHostname(p.baseUrl.hostname);
  let selected: SanitizedProvider | undefined;
  if (providerOverride) {
    selected = providers.find((p) => p.name === providerOverride);
    if (!selected) throw Error("指定的 provider 不在本地配置中：" + providerOverride);
    if (!isMiniMaxProvider(selected))
      throw Error("指定的 provider 端点不是 MiniMax 官方主机，失败关闭：" + selected.baseUrl.hostname);
  } else {
    const candidates = providers.filter(isMiniMaxProvider);
    const named = candidates.filter((p) => /minimax/i.test(p.name));
    const pool = named.length > 0 ? named : candidates;
    if (pool.length === 0) {
      throw Error(
        "本地未配置指向 MiniMax 官方主机的 provider，失败关闭。已见 provider：" +
          providers.map((p) => p.name).join("、"),
      );
    }
    // Prefer the currently configured default if it is in the MiniMax pool.
    selected = pool.find((p) => p.name === cfg.providerName) ?? pool[0];
  }
  if (selected.baseUrl.protocol !== "https:")
    throw Error("MiniMax provider 端点必须使用 https，失败关闭：" + selected.baseUrl.hostname);
  if (selected.baseUrl.username || selected.baseUrl.password || selected.baseUrl.search || selected.baseUrl.hash)
    throw Error("MiniMax provider 端点不得包含凭据、查询或片段，失败关闭。");
  const tier = typeof cfg.modelTier === "string" ? cfg.modelTier : "default";
  const model = selected.models[tier] || selected.models.default || Object.values(selected.models)[0] || "";
  if (!model) throw Error("所选 MiniMax provider 没有可用的模型名，拒绝启动。");
  return {
    provider: selected.name,
    protocol: selected.protocol,
    apiTypes: selected.apiTypes,
    upstreamBaseUrl: selected.baseUrl,
    models: selected.models,
    tier,
    model,
    providerCount: providers.length,
    candidateNames: providers.map((p) => p.name),
  };
}
