import {
  checkBoardSchemaForIdentity,
  IdentityError,
  type HumanMember,
  type IdentityStore,
} from "../mvp/src/identity";
import { Board } from "../mvp/src/board";
import { BOARD_SCHEMA_VERSION } from "../mvp/src/storage";
import { readWebPostDb } from "../mvp/src/web-post-db";
import {
  WEB_POST_LIMITS,
  WebPostError,
  WebPostMemoryLimits,
  WEB_POST_HMAC_ENV,
  deriveWebPostFingerprintKey,
  fail,
  parsePostShape,
  serializeWebPost,
  validatePostContent,
} from "../mvp/src/web-post";
import type { Entry } from "./server";

export interface WebPostServerOptions {
  /** Injectable clock for tests. */
  now?: () => number;
  /** Test-only audit fault injection. Never configured from HTTP or environment. */
  beforeAudit?: (action: string) => void;
  /** Override BLACKBOARD_WEB_POSTS in tests. */
  enabled?: boolean;
  /** Test injection of the fingerprint secret. Production reads BLACKBOARD_WEB_POST_HMAC_KEY. */
  fingerprintKey?: () => string | undefined;
  /** Security log sink; defaults to stderr. */
  securityLog?: (entry: Record<string, unknown>) => void;
}

export interface WebPostHttpDeps {
  identityStore: IdentityStore;
  entries: (member: HumanMember) => Entry[];
  readBody: (req: Request, limit: number) => Promise<Uint8Array | null>;
  stopReading: (req: Request) => Promise<void>;
  options?: WebPostServerOptions;
}

export const MAX_POST_BYTES = 32768;

export function postJson(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

export function postError(
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>,
): Response {
  return postJson({ error: { code, message } }, status, headers);
}

function tooLarge(): Response {
  const payload = new TextEncoder().encode(
    JSON.stringify({
      error: { code: "POST_TOO_LARGE", message: "请求体不能超过 32 KiB" },
    }),
  );
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload);
      setTimeout(() => {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }, 250);
    },
  });
  return new Response(stream, {
    status: 413,
    headers: {
      "Content-Type": "application/json;charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "close",
    },
  });
}

function errorResponse(e: unknown): Response {
  if (e instanceof WebPostError) {
    if (e.code === "RATE_LIMITED") {
      const seconds = Math.max(1, Math.ceil(e.retryAfterSeconds ?? 1));
      return postJson(
        {
          error: { code: e.code, message: e.message },
          retryAfterSeconds: seconds,
        },
        429,
        { "Retry-After": String(seconds) },
      );
    }
    return postError(e.status, e.code, e.message);
  }
  if (e instanceof IdentityError) {
    if (e.code === "MEMBER_DISABLED")
      return postError(403, "MEMBER_DISABLED", "账号已停用");
    if (e.code === "FORBIDDEN")
      return postError(403, "FORBIDDEN", "无权访问该项目");
    if (e.code === "SCHEMA_UPGRADE_REQUIRED")
      return postError(
        409,
        "SCHEMA_UPGRADE_REQUIRED",
        "该白板需要升级后才能发帖",
      );
  }
  return postError(503, "BOARD_UNAVAILABLE", "白板暂不可用，请稍后再试");
}

export function bearerRejected(req: Request): boolean {
  const auth = req.headers.get("authorization");
  return !!auth && /^bearer(?:\s|$)/i.test(auth.trim());
}

function preflight(file: string): number {
  readWebPostDb(file, () => undefined);
  const version = checkBoardSchemaForIdentity(file);
  if (version > BOARD_SCHEMA_VERSION)
    return fail(503, "BOARD_UNAVAILABLE", "白板暂不可用");
  return version;
}

export function createWebPostHandler(deps: WebPostHttpDeps) {
  const memory = new WebPostMemoryLimits();
  const now = deps.options?.now ?? Date.now;
  const fingerprintKey = () =>
    deps.options?.fingerprintKey
      ? deps.options.fingerprintKey()
      : process.env[WEB_POST_HMAC_ENV];
  const enabled = () => {
    if (deps.options?.enabled !== undefined) return deps.options.enabled;
    const v = process.env.BLACKBOARD_WEB_POSTS;
    return v === undefined || v === "on";
  };
  const securityLog =
    deps.options?.securityLog ??
    ((entry: Record<string, unknown>) => console.warn(JSON.stringify(entry)));

  return async function handle(
    req: Request,
    url: URL,
    member: HumanMember,
  ): Promise<Response> {
    try {
      if (url.pathname === "/api/posts/context" && req.method === "GET") {
        const ids = url.searchParams.getAll("id");
        if (ids.length !== 1 || !/^[0-9a-f]{16}$/.test(ids[0]))
          return postError(
            400,
            "INVALID_POST",
            "缺少项目 id 或项目 id 格式错误",
          );
        const current = deps.identityStore.getMemberById(member.memberId);
        if (!current || current.status !== "active")
          return postError(403, "MEMBER_DISABLED", "账号已停用");
        const entry = deps.entries(current).find((e) => e.id === ids[0]);
        if (!entry) return postError(403, "FORBIDDEN", "无权访问该项目");
        deps.identityStore.authorizeWebPost(current.memberId, entry);

        let unavailable: "SCHEMA_UPGRADE_REQUIRED" | "POSTING_DISABLED" | null =
          null;
        let context = {
          members: [] as ReturnType<IdentityStore["webPostContext"]>["members"],
          defaultApprovalRecipients: [] as ReturnType<
            IdentityStore["webPostContext"]
          >["members"],
        };
        try {
          preflight(entry.file);
        } catch (e) {
          if (
            e instanceof IdentityError &&
            e.code === "SCHEMA_UPGRADE_REQUIRED"
          )
            unavailable = "SCHEMA_UPGRADE_REQUIRED";
          else throw e;
        }
        if (!unavailable && !enabled()) unavailable = "POSTING_DISABLED";
        if (!unavailable) deriveWebPostFingerprintKey(fingerprintKey());
        if (!unavailable)
          context = deps.identityStore.webPostContext(current.memberId, entry);
        return postJson({
          projectId: entry.id,
          canPost: !unavailable,
          unavailableReason: unavailable,
          allowedKinds: unavailable ? [] : ["discussion", "task", "approval"],
          limits: { ...WEB_POST_LIMITS },
          defaultApprovalRecipients: context.defaultApprovalRecipients,
          members: context.members,
        });
      }

      if (url.pathname !== "/api/posts" || req.method !== "POST")
        return postError(403, "FORBIDDEN", "不允许的请求方法");

      if (!enabled())
        return postError(403, "POSTING_DISABLED", "当前已关闭发帖");
      memory.takeRequest(member.memberId, now());

      const ct = req.headers.get("content-type") ?? "";
      const [media, ...params] = ct.split(";");
      const ce = req.headers.get("content-encoding");
      if (
        media.trim().toLowerCase() !== "application/json" ||
        (ce !== null &&
          ce.trim().toLowerCase() !== "identity" &&
          ce.trim() !== "")
      )
        return postError(
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "请求体须为未压缩的 application/json",
        );
      for (const p of params) {
        const m = /^\s*charset\s*=\s*(?:"utf-8"|utf-8)\s*$/i.exec(p);
        if (!m)
          return postError(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "仅支持 charset=utf-8",
          );
      }

      const declared = req.headers.get("content-length");
      if (declared !== null && Number(declared) > MAX_POST_BYTES) {
        await deps.stopReading(req);
        return tooLarge();
      }
      const bytes = await deps.readBody(req, MAX_POST_BYTES);
      if (bytes === null) return tooLarge();

      let body: unknown;
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        body = JSON.parse(text);
      } catch {
        return postError(400, "INVALID_POST", "请求体不是有效的 UTF-8 JSON");
      }
      const input = parsePostShape(body);
      const key = req.headers.get("idempotency-key") ?? "";
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(key))
        return postError(400, "INVALID_POST", "缺少幂等键或幂等键格式错误");

      const current = deps.identityStore.getMemberById(member.memberId);
      if (!current || current.status !== "active")
        return postError(403, "MEMBER_DISABLED", "账号已停用");
      const entry = deps.entries(current).find((e) => e.id === input.projectId);
      if (!entry) return postError(403, "FORBIDDEN", "无权访问该项目");
      deps.identityStore.authorizeWebPost(current.memberId, entry);

      preflight(entry.file);
      const content = validatePostContent(input);
      const fingerprintSecret = fingerprintKey();
      deriveWebPostFingerprintKey(fingerprintSecret);
      preflight(entry.file);

      const board = new Board(entry.file, entry.project);
      try {
        const result = deps.identityStore.publishWebPost(
          current.memberId,
          board,
          entry,
          {
            fingerprintSecret,
            key,
            input,
            content,
            now,
            memory,
            beforeAudit: deps.options?.beforeAudit,
            onRateLimited: (recipients) => {
              try {
                securityLog({
                  event: "web_post_rate_limited",
                  author: current.memberId,
                  at: now(),
                  projectId: entry.id,
                  kind: input.kind,
                  recipients,
                  code: "RATE_LIMITED",
                });
              } catch {
                /* Logging must not change the rejection. */
              }
            },
          },
        );
        return postJson(
          {
            created: result.created,
            post: {
              ...result.fact,
              summary: content,
              routed: result.routed,
              webPost: serializeWebPost(result.meta),
            },
          },
          result.created ? 201 : 200,
        );
      } finally {
        board.close();
      }
    } catch (e) {
      return errorResponse(e);
    }
  };
}
