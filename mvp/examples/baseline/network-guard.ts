// Preload guard for online baseline Neo children. No network except the per-round local budget proxy.
// Installed with: bun --preload <this file> <neo-entry> ...
const proxyOrigin = process.env["BASELINE_PROXY_ORIGIN"];
const participant = process.env["BASELINE_PARTICIPANT"];
if (!proxyOrigin || !participant) {
  throw new Error("baseline network guard: BASELINE_PROXY_ORIGIN and BASELINE_PARTICIPANT are required");
}
const allowedOrigin = new URL(proxyOrigin).origin;
const prefix = "/p/" + encodeURIComponent(participant) + "/";
const originalFetch = globalThis.fetch.bind(globalThis);

function allowed(input: RequestInfo | URL): string {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("baseline network guard: invalid URL blocked");
  }
  if (url.origin !== allowedOrigin || !url.pathname.startsWith(prefix)) {
    throw new Error("baseline network guard: outbound request blocked (not the local budget proxy)");
  }
  return url.href;
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  allowed(input);
  return originalFetch(input, init);
}) as typeof fetch;

if (globalThis.WebSocket) {
  const blocked = function BlockedWebSocket(): never {
    throw new Error("baseline network guard: WebSocket blocked");
  } as unknown as typeof WebSocket;
  globalThis.WebSocket = blocked;
}
export {};
