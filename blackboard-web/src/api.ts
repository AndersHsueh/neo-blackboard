import type { Agent, Source } from "./types";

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
