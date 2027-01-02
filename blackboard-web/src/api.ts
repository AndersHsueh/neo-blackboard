import { parseRetryAfter, type PostContext } from "./post-logic";
import type { Agent, CreatedWebPost, Fact, PostKind, Source } from "./types";

export type Me = {
  memberId: string;
  displayName: string;
  email: string | null;
  avatarUrl: string;
  kind: "human";
  role: "admin" | "member";
  isAdmin: boolean;
  projects: { id: string; label: string }[];
  csrfToken: string;
};

export type CreatedProject = {
  id: string;
  projectNumber: string;
  topic: string;
  createdAt: number;
  createdBy: string;
};

export type ExistingProject = {
  projectNumber: string;
  topic: string;
};

export type FetchFailure =
  | { kind: "unauthenticated"; loginUrl: string }
  | { kind: "disabled" }
  | { kind: "disconnected" };

type ErrorPayload = {
  error?: { code?: unknown; message?: unknown };
  loginUrl?: unknown;
  existing?: { projectNumber?: unknown; topic?: unknown };
};

function asObject(value: unknown): ErrorPayload | null {
  return typeof value === "object" && value !== null ? (value as ErrorPayload) : null;
}

function errorCode(body: unknown): string | null {
  const code = asObject(body)?.error?.code;
  return typeof code === "string" ? code : null;
}

function errorMessage(body: unknown): string | null {
  const message = asObject(body)?.error?.message;
  return typeof message === "string" ? message : null;
}

export async function readJsonSafe(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    if (!text) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function classifyResponse(status: number, body: unknown): FetchFailure {
  const code = errorCode(body);
  if (status === 401 && code === "UNAUTHENTICATED") {
    const rawUrl = asObject(body)?.loginUrl;
    const loginUrl = typeof rawUrl === "string" && rawUrl.length > 0 ? rawUrl : "/auth/login";
    return { kind: "unauthenticated", loginUrl };
  }
  if (status === 403 && code === "MEMBER_DISABLED") {
    return { kind: "disabled" };
  }
  return { kind: "disconnected" };
}

export function classifyBoardResponse(status: number, body: unknown): FetchFailure | { kind: "forbidden" } {
  if (status === 403 && errorCode(body) === "FORBIDDEN") return { kind: "forbidden" };
  return classifyResponse(status, body);
}

export type BoardView = "loading" | "ready" | "empty" | "forbidden" | "missing";

export function boardView(
  raw: unknown,
  sources: Source[],
  forbidden: boolean,
  legacy: boolean,
): BoardView {
  if (forbidden) return "forbidden";
  if (raw === undefined) return "loading";
  if (raw !== null) return "ready";
  if (!legacy && Array.isArray(sources) && sources.length === 0) return "empty";
  return "missing";
}

export function classifyFetchError(_error: unknown): FetchFailure {
  return { kind: "disconnected" };
}

export function agentLabel(
  agent: Pick<Agent, "name" | "displayLabel"> & {
    origin?: Agent["origin"];
    kind?: Agent["kind"];
    capabilityLabels?: Agent["capabilityLabels"];
  },
): string {
  return agent.displayLabel ?? agent.name;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type FetchMeResult =
  | { ok: true; me: Me }
  | { ok: false; failure: FetchFailure }
  | { ok: false; failure: { kind: "legacy" } };

// Only a legacy server (/api/me 404) uses the shared read-only observer.
export function showReadOnly(result: FetchMeResult | undefined): boolean {
  return !!result && !result.ok && result.failure.kind === "legacy";
}

export async function fetchMe(fetchFn: FetchLike = fetch): Promise<FetchMeResult> {
  try {
    const response = await fetchFn("/api/me", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (response.status === 404) {
      return { ok: false, failure: { kind: "legacy" } };
    }
    const body = await readJsonSafe(response);
    if (!response.ok) {
      return { ok: false, failure: classifyResponse(response.status, body) };
    }
    return { ok: true, me: body as Me };
  } catch (error) {
    return { ok: false, failure: classifyFetchError(error) };
  }
}

export type PatchDisplayNameResult =
  | { ok: true; me: Me }
  | { ok: false; kind: "invalid_display_name" }
  | { ok: false; kind: "csrf_rejected" }
  | { ok: false; kind: "unauthenticated"; loginUrl: string }
  | { ok: false; kind: "disabled" }
  | { ok: false; kind: "error" };

export async function patchDisplayName(
  displayName: string,
  csrfToken: string,
  fetchFn: FetchLike = fetch,
): Promise<PatchDisplayNameResult> {
  try {
    const response = await fetchFn("/api/me", {
      method: "PATCH",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify({ displayName }),
    });
    const body = await readJsonSafe(response);
    if (response.ok) {
      return { ok: true, me: body as Me };
    }
    const authFailure = classifyResponse(response.status, body);
    if (authFailure.kind === "unauthenticated") return { ok: false, ...authFailure };
    if (authFailure.kind === "disabled") return { ok: false, kind: "disabled" };
    const code = errorCode(body);
    if (response.status === 400 && code === "INVALID_DISPLAY_NAME") {
      return { ok: false, kind: "invalid_display_name" };
    }
    if (response.status === 403 && code === "CSRF_REJECTED") {
      return { ok: false, kind: "csrf_rejected" };
    }
    return { ok: false, kind: "error" };
  } catch {
    return { ok: false, kind: "error" };
  }
}

export type CreateProjectResult =
  | { ok: true; created: true; project: CreatedProject }
  | { ok: true; created: false; project: CreatedProject }
  | { ok: false; kind: "conflict"; existing: ExistingProject | null }
  | { ok: false; kind: "invalid_project"; message: string | null }
  | { ok: false; kind: "forbidden" }
  | { ok: false; kind: "csrf_rejected" }
  | { ok: false; kind: "unauthenticated"; loginUrl: string }
  | { ok: false; kind: "disabled" }
  | { ok: false; kind: "error" };

export async function createProject(
  input: { topic: string; projectNumber: string; board?: string },
  csrfToken: string,
  fetchFn: FetchLike = fetch,
): Promise<CreateProjectResult> {
  try {
    const response = await fetchFn("/api/projects", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify({
        topic: input.topic,
        projectNumber: input.projectNumber,
        ...(input.board ? { board: input.board } : {}),
      }),
    });
    const body = await readJsonSafe(response);
    if (response.status === 201) {
      const data = body as { project: CreatedProject; created: true };
      return { ok: true, created: true, project: data.project };
    }
    if (response.status === 200) {
      const data = body as { project: CreatedProject; created: boolean };
      return { ok: true, created: Boolean(data.created) as false, project: data.project };
    }
    const authFailure = classifyResponse(response.status, body);
    if (authFailure.kind === "unauthenticated") return { ok: false, ...authFailure };
    if (authFailure.kind === "disabled") return { ok: false, kind: "disabled" };
    const code = errorCode(body);
    if (response.status === 409 && code === "PROJECT_NUMBER_CONFLICT") {
      const rawExisting = asObject(body)?.existing;
      const existing =
        rawExisting &&
        typeof rawExisting.projectNumber === "string" &&
        typeof rawExisting.topic === "string"
          ? { projectNumber: rawExisting.projectNumber, topic: rawExisting.topic }
          : null;
      return { ok: false, kind: "conflict", existing };
    }
    if (response.status === 400 && code === "INVALID_PROJECT") {
      return { ok: false, kind: "invalid_project", message: errorMessage(body) };
    }
    if (response.status === 403 && code === "FORBIDDEN") {
      return { ok: false, kind: "forbidden" };
    }
    if (response.status === 403 && code === "CSRF_REJECTED") {
      return { ok: false, kind: "csrf_rejected" };
    }
    return { ok: false, kind: "error" };
  } catch {
    return { ok: false, kind: "error" };
  }
}

export type LogoutResult =
  | { ok: true; redirectTo: "/auth/login" }
  | { ok: false; kind: "csrf_rejected" }
  | { ok: false; kind: "unauthenticated"; loginUrl: string }
  | { ok: false; kind: "disabled" }
  | { ok: false; kind: "error" };

export async function logout(
  csrfToken: string,
  fetchFn: FetchLike = fetch,
): Promise<LogoutResult> {
  try {
    const response = await fetchFn("/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "X-CSRF-Token": csrfToken,
      },
    });
    if (response.status === 204 || response.ok) {
      return { ok: true, redirectTo: "/auth/login" };
    }
    const body = await readJsonSafe(response);
    const authFailure = classifyResponse(response.status, body);
    if (authFailure.kind === "unauthenticated") return { ok: false, ...authFailure };
    if (authFailure.kind === "disabled") return { ok: false, kind: "disabled" };
    if (response.status === 403 && errorCode(body) === "CSRF_REJECTED") {
      return { ok: false, kind: "csrf_rejected" };
    }
    return { ok: false, kind: "error" };
  } catch {
    return { ok: false, kind: "error" };
  }
}


export type FetchPostContextResult =
  | { ok: true; context: PostContext }
  | { ok: false; kind: "unsupported" }
  | { ok: false; kind: "forbidden" }
  | { ok: false; kind: "unauthenticated"; loginUrl: string }
  | { ok: false; kind: "disabled" }
  | { ok: false; kind: "disconnected" };

export async function fetchPostContext(
  projectId: string,
  fetchFn: FetchLike = fetch,
): Promise<FetchPostContextResult> {
  try {
    const response = await fetchFn("/api/posts/context?id=" + encodeURIComponent(projectId), {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (response.status === 404) {
      return { ok: false, kind: "unsupported" };
    }
    const body = await readJsonSafe(response);
    if (response.ok) {
      return { ok: true, context: body as PostContext };
    }
    const failure = classifyBoardResponse(response.status, body);
    if (failure.kind === "unauthenticated") return { ok: false, ...failure };
    if (failure.kind === "disabled") return { ok: false, kind: "disabled" };
    if (failure.kind === "forbidden") return { ok: false, kind: "forbidden" };
    return { ok: false, kind: "disconnected" };
  } catch {
    return { ok: false, kind: "disconnected" };
  }
}

export type CreatePostInput = {
  projectId: string;
  kind: PostKind;
  content: string;
  mentions: string[];
  confirmation?: { confirmed: true; recipients: string[] };
};

export type CreatePostResult =
  | { ok: true; created: boolean; post: CreatedWebPost }
  | { ok: false; kind: "unauthenticated"; loginUrl: string }
  | { ok: false; kind: "disabled" }
  | { ok: false; kind: "csrf_rejected" }
  | { ok: false; kind: "forbidden" }
  | { ok: false; kind: "posting_disabled" }
  | { ok: false; kind: "rate_limited"; retryAfterSeconds: number }
  | { ok: false; kind: "invalid_post" }
  | { ok: false; kind: "author_not_allowed" }
  | { ok: false; kind: "invalid_content" }
  | { ok: false; kind: "confirmation_required" }
  | { ok: false; kind: "invalid_mention" }
  | { ok: false; kind: "schema_upgrade_required" }
  | { ok: false; kind: "author_unavailable" }
  | { ok: false; kind: "idempotency_conflict" }
  | { ok: false; kind: "approval_recipient_required" }
  | { ok: false; kind: "approval_targets_changed" }
  | { ok: false; kind: "duplicate_post" }
  | { ok: false; kind: "post_too_large" }
  | { ok: false; kind: "unsupported_media_type" }
  | { ok: false; kind: "board_unavailable" }
  | { ok: false; kind: "network_error" };

export async function createPost(
  input: CreatePostInput,
  csrfToken: string,
  idempotencyKey: string,
  fetchFn: FetchLike = fetch,
): Promise<CreatePostResult> {
  const payload: Record<string, unknown> = {
    projectId: input.projectId,
    kind: input.kind,
    content: input.content,
    mentions: input.mentions,
  };
  if (input.kind === "approval" && input.confirmation) {
    payload.confirmation = input.confirmation;
  }
  try {
    const response = await fetchFn("/api/posts", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
    const body = await readJsonSafe(response);
    if (response.status === 201 || response.status === 200) {
      const data = body as { created: boolean; post: CreatedWebPost };
      return { ok: true, created: Boolean(data.created), post: data.post };
    }
    const authFailure = classifyResponse(response.status, body);
    if (authFailure.kind === "unauthenticated") return { ok: false, ...authFailure };
    if (authFailure.kind === "disabled") return { ok: false, kind: "disabled" };
    const code = errorCode(body);
    if (response.status === 429 && code === "RATE_LIMITED") {
      return { ok: false, kind: "rate_limited", retryAfterSeconds: parseRetryAfter(body, response.headers) };
    }
    if (response.status === 403) {
      if (code === "CSRF_REJECTED") return { ok: false, kind: "csrf_rejected" };
      if (code === "FORBIDDEN") return { ok: false, kind: "forbidden" };
      if (code === "POSTING_DISABLED") return { ok: false, kind: "posting_disabled" };
    }
    if (response.status === 400) {
      if (code === "INVALID_POST") return { ok: false, kind: "invalid_post" };
      if (code === "AUTHOR_NOT_ALLOWED") return { ok: false, kind: "author_not_allowed" };
      if (code === "INVALID_CONTENT") return { ok: false, kind: "invalid_content" };
      if (code === "CONFIRMATION_REQUIRED") return { ok: false, kind: "confirmation_required" };
      if (code === "INVALID_MENTION") return { ok: false, kind: "invalid_mention" };
    }
    if (response.status === 409) {
      if (code === "SCHEMA_UPGRADE_REQUIRED") return { ok: false, kind: "schema_upgrade_required" };
      if (code === "AUTHOR_UNAVAILABLE") return { ok: false, kind: "author_unavailable" };
      if (code === "IDEMPOTENCY_CONFLICT") return { ok: false, kind: "idempotency_conflict" };
      if (code === "APPROVAL_RECIPIENT_REQUIRED") return { ok: false, kind: "approval_recipient_required" };
      if (code === "APPROVAL_TARGETS_CHANGED") return { ok: false, kind: "approval_targets_changed" };
      if (code === "DUPLICATE_POST") return { ok: false, kind: "duplicate_post" };
    }
    if (response.status === 413 && code === "POST_TOO_LARGE") {
      return { ok: false, kind: "post_too_large" };
    }
    if (response.status === 415 && code === "UNSUPPORTED_MEDIA_TYPE") {
      return { ok: false, kind: "unsupported_media_type" };
    }
    if (response.status === 503 && code === "BOARD_UNAVAILABLE") {
      return { ok: false, kind: "board_unavailable" };
    }
    return { ok: false, kind: "network_error" };
  } catch {
    return { ok: false, kind: "network_error" };
  }
}
