// Local reverse proxy with an atomic, per-round request budget. Every request that is
// forwarded upstream consumes one slot before any await; retries are new requests and
// therefore consume new slots. It only ever forwards to the one configured upstream origin.

export interface ProxyRecord {
  seq: number | null;
  at: string;
  round: string;
  participant: string | null;
  method: string;
  path: string;
  status: number | null;
  durationMs: number;
  requestBytes: number;
  outcome: "forwarded" | "denied_budget" | "rejected_participant" | "rejected_path" | "upstream_error";
}

export interface ProxyState {
  limit: number;
  forwarded: number;
  denied: number;
  rejected: number;
  active: number;
  exhausted: boolean;
}

export interface RoundProxy {
  port: number;
  origin: string;
  upstreamOrigin: string;
  upstreamBasePath: string;
  state: ProxyState;
  baseUrlFor(participant: string): string;
  stop(): void;
}

export interface BudgetProxyOptions {
  round: string;
  limit: number;
  participants: Iterable<string>;
  upstreamBaseUrl: string;
  onRecord?: (record: ProxyRecord) => void;
  onExhausted?: () => void;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
]);

export function startBudgetProxy(opts: BudgetProxyOptions): RoundProxy {
  if (!Number.isSafeInteger(opts.limit) || opts.limit < 1) throw Error("invalid request limit");
  const participants = new Set(Array.from(opts.participants));
  if (participants.size === 0) throw Error("no participants for proxy");
  const upstream = new URL(opts.upstreamBaseUrl);
  if (!/^https?:$/.test(upstream.protocol)) throw Error("invalid upstream protocol");
  if (upstream.username || upstream.password || upstream.search || upstream.hash)
    throw Error("upstream base URL must not contain credentials, query or hash");
  const upstreamOrigin = upstream.origin;
  const upstreamBasePath = upstream.pathname.replace(/\/+$/, "");

  const state: ProxyState = { limit: opts.limit, forwarded: 0, denied: 0, rejected: 0, active: 0, exhausted: false };
  let exhaustedNotified = false;
  const emit = (record: ProxyRecord) => {
    try {
      opts.onRecord?.(record);
    } catch {
      /* evidence sink must never break the gate */
    }
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    async fetch(req: Request): Promise<Response> {
      const started = Date.now();
      const url = new URL(req.url);
      const match = /^\/p\/([^/]+)(\/.*)?$/.exec(url.pathname);
      const method = req.method.toUpperCase();
      const baseRecord = {
        seq: null as number | null,
        at: new Date(started).toISOString(),
        round: opts.round,
        participant: null as string | null,
        method,
        path: match?.[2] ?? url.pathname,
        status: null as number | null,
        durationMs: 0,
        requestBytes: 0,
        outcome: "rejected_path" as ProxyRecord["outcome"],
      };
      if (!match) {
        state.rejected += 1;
        emit({ ...baseRecord, status: 404, durationMs: Date.now() - started });
        return Response.json({ error: { message: "baseline proxy: invalid path" } }, { status: 404 });
      }
      let participant: string;
      try {
        participant = decodeURIComponent(match[1]!);
      } catch {
        state.rejected += 1;
        emit({ ...baseRecord, status: 404, durationMs: Date.now() - started });
        return Response.json({ error: { message: "baseline proxy: invalid participant" } }, { status: 404 });
      }
      baseRecord.participant = participant;
      if (!participants.has(participant)) {
        state.rejected += 1;
        emit({ ...baseRecord, status: 403, durationMs: Date.now() - started });
        return Response.json({ error: { message: "baseline proxy: unknown participant" } }, { status: 403 });
      }
      if (method !== "POST" && method !== "GET") {
        state.rejected += 1;
        emit({ ...baseRecord, status: 405, durationMs: Date.now() - started });
        return Response.json({ error: { message: "baseline proxy: method not allowed" } }, { status: 405 });
      }
      const restPath = match[2] || "/";
      if (
        restPath.includes("//") ||
        /%2e|%2f|%5c/i.test(restPath) ||
        restPath.split("/").some((seg) => seg === "." || seg === "..") ||
        (upstreamBasePath !== "" &&
          restPath !== upstreamBasePath &&
          !restPath.startsWith(upstreamBasePath + "/"))
      ) {
        state.rejected += 1;
        emit({ ...baseRecord, status: 403, durationMs: Date.now() - started });
        return Response.json({ error: { message: "baseline proxy: path not allowed" } }, { status: 403 });
      }
      let target: URL;
      try {
        target = new URL(upstreamOrigin + restPath + url.search);
      } catch {
        state.rejected += 1;
        emit({ ...baseRecord, status: 403, durationMs: Date.now() - started });
        return Response.json({ error: { message: "baseline proxy: invalid target" } }, { status: 403 });
      }
      if (target.origin !== upstreamOrigin) {
        state.rejected += 1;
        emit({ ...baseRecord, status: 403, durationMs: Date.now() - started });
        return Response.json({ error: { message: "baseline proxy: target escape blocked" } }, { status: 403 });
      }

      // Atomic budget decision: no await between the check and increment. Bun runs this
      // handler on one event loop, so concurrent participants cannot oversubscribe.
      if (state.forwarded >= state.limit) {
        state.denied += 1;
        state.exhausted = true;
        emit({ ...baseRecord, participant, status: 429, durationMs: Date.now() - started, outcome: "denied_budget" });
        if (!exhaustedNotified) {
          exhaustedNotified = true;
          try {
            opts.onExhausted?.();
          } catch {
            /* ignore */
          }
        }
        return Response.json(
          { error: { type: "rate_limit_error", message: "baseline round request budget exhausted" } },
          { status: 429, headers: { "retry-after": "60" } },
        );
      }
      state.forwarded += 1;
      const seq = state.forwarded;
      state.active += 1;
      const record: ProxyRecord = { ...baseRecord, seq, participant };
      let activeDone = false;
      const finishActive = () => {
        if (activeDone) return;
        activeDone = true;
        state.active -= 1;
      };
      try {
        const headers = new Headers();
        req.headers.forEach((value, key) => {
          if (!HOP_BY_HOP.has(key.toLowerCase())) headers.set(key, value);
        });
        let body: ArrayBuffer | undefined;
        if (method !== "GET") {
          body = await req.arrayBuffer();
          record.requestBytes = body.byteLength;
        }
        if (req.signal.aborted) throw new Error("client aborted before forward");
        const upstreamRes = await fetch(target.href, {
          method,
          headers,
          body,
          signal: req.signal,
          redirect: "manual",
        });
        record.status = upstreamRes.status;
        record.durationMs = Date.now() - started;
        const outHeaders = new Headers();
        const keep = ["content-type", "cache-control", "retry-after", "request-id", "x-request-id"];
        for (const name of keep) {
          const value = upstreamRes.headers.get(name);
          if (value !== null) outHeaders.set(name, value);
        }
        record.outcome = "forwarded";
        emit(record);
        if (!upstreamRes.body) {
          finishActive();
          return new Response(null, { status: upstreamRes.status, headers: outHeaders });
        }
        const reader = upstreamRes.body.getReader();
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await reader.read();
              if (chunk.done) {
                finishActive();
                controller.close();
              } else {
                controller.enqueue(chunk.value);
              }
            } catch (err) {
              finishActive();
              controller.error(err);
            }
          },
          async cancel(reason) {
            finishActive();
            try {
              await reader.cancel(reason);
            } catch {
              /* ignore */
            }
          },
        });
        return new Response(stream, { status: upstreamRes.status, headers: outHeaders });
      } catch (err) {
        finishActive();
        record.status = 502;
        record.outcome = "upstream_error";
        record.durationMs = Date.now() - started;
        emit(record);
        return Response.json(
          { error: { message: "baseline proxy: upstream request failed" } },
          { status: 502 },
        );
      }
    },
  });

  const boundPort = server.port;
  if (boundPort === undefined) {
    server.stop(true);
    throw Error("proxy failed to bind a port");
  }
  return {
    port: boundPort,
    origin: "http://127.0.0.1:" + boundPort,
    upstreamOrigin,
    upstreamBasePath,
    state,
    baseUrlFor(participant: string) {
      return "http://127.0.0.1:" + boundPort + "/p/" + encodeURIComponent(participant) + upstreamBasePath;
    },
    stop() {
      server.stop(true);
    },
  };
}
