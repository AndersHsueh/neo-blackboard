import { tr, locale, LanguagePicker, useLanguage, type Message } from "./i18n";
import { diffLines } from "diff";
import { useState, useEffect, useMemo } from "react";
import { createRoot } from "react-dom/client";
import {
  LayoutGrid,
  PanelsTopLeft,
  GitBranch,
  Users,
  ChartNoAxesColumn,
  ChevronsUpDown,
  Hash,
  Bookmark,
  ArrowRight,
  ChevronRight,
  Moon,
  Sun,
  Play,
  Pause,
  Menu,
  FolderClosed,
  X,
  Search,
  CalendarDays,
  CheckCircle2,
  Activity,
  Radio,
  CornerDownRight,
  Plus,
  ShieldCheck,
} from "lucide-react";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import { Mark, Art, MemberAvatar } from "./Art";
import { Trend } from "./Trend";
import Analytics from "./Analytics";
import Workflow from "./Workflow";
import type { Source, Data, Fact } from "./types";
import {
  agentLabel,
  boardView,
  classifyBoardResponse,
  classifyFetchError,
  fetchMe,
  fetchPostContext,
  logout,
  readJsonSafe,
  showReadOnly,
  type FetchFailure,
  type FetchMeResult,
  type FetchPostContextResult,
  type Me,
} from "./api";
import {
  draftKey,
  emptyDraft,
  isMentioningMe,
  mergeLocalFacts,
  wouldFilterHideFact,
  type PostDraft,
} from "./post-logic";
import { PostComposer } from "./PostComposer";
import { useRoute, type Route } from "./route";
import { UserMenu } from "./UserMenu";
import { SettingsPage } from "./SettingsPage";
import { NewProjectDialog } from "./NewProjectDialog";
import "./style.css";
const topic = (f: Fact) => (f.topic === "room" ? f.type : f.topic);
const time = (at: number) => new Date(at).toLocaleTimeString(locale, { hour12: false });
const day = (at: number) =>
  new Date(at).toLocaleDateString(locale, { year: "numeric", month: "long", day: "numeric" });
function Changes({ before, after }: { before: string; after: string }) {
  const diff = diffLines(before, after, { maxEditLength: 2000 });
  return (
    <details>
      <summary>{tr("与前一版对比")}</summary>
      <pre>
        {diff?.map((part, i) => (
          <span
            key={i}
            style={{ background: part.added ? "var(--mint)" : part.removed ? "var(--tint)" : undefined }}
          >
            {part.added ? "+ " : part.removed ? "− " : "  "}
            {part.value}
          </span>
        )) ?? tr("差异过大，请分别查看原文")}
      </pre>
    </details>
  );
}
// Deployed release tag (#30), read by the server from the release directory's VERSION file.
// Missing, invalid or unreadable: null, and nothing is rendered.
function useDeployedVersion() {
  const [version, V] = useState<string | null>(null);
  useEffect(() => {
    let off = false;
    fetch("/api/version", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        const v = res?.version;
        if (!off) V(typeof v === "string" && /^v\d+\.\d+\.\d+$/.test(v) ? v : null);
      })
      .catch(() => {
        if (!off) V(null);
      });
    return () => {
      off = true;
    };
  }, []);
  return version;
}
type AuthState =
  | { kind: "ok" }
  | { kind: "unauthenticated"; loginUrl: string }
  | { kind: "disabled" };

function AuthNotice({ state }: { state: Exclude<AuthState, { kind: "ok" }> }) {
  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div className="auth-head">
          <span className="auth-brand">
            <Mark />
            Blackboard
          </span>
          <LanguagePicker />
        </div>
        {state.kind === "unauthenticated" ? (
          <>
            <h1>{tr("重新登录")}</h1>
            <p>{tr("登录状态已失效，请重新登录以继续查看白板。")}</p>
            <a className="btn-primary auth-action" href={state.loginUrl}>
              {tr("重新登录")}
            </a>
          </>
        ) : (
          <>
            <h1>{tr("账号已停用")}</h1>
            <p>{tr("你的账号已被停用，如需恢复请联系管理员。")}</p>
          </>
        )}
      </div>
    </div>
  );
}

// Local view model only: lets the existing sidebar render when there is no readable board.
const noBoard: Data = {
  id: "",
  project: "",
  label: "",
  revisions: [],
  facts: [],
  agents: [],
  jobs: [],
  usage: [],
  goals: [],
  rules: [],
  arrivals: [],
  audit: [],
};

function App() {
  useLanguage();
  const { route, navigate } = useRoute();
  const [raw, D] = useState<Data>(),
    [sources, S] = useState<Source[]>([]),
    [id, I] = useState(""),
    [err, E] = useState<Message | "">(""),
    [pause, P] = useState(false),
    [dark, T] = useState(localStorage.theme === "dark"),
    [me, setMe] = useState<Me | null>(null),
    [meResult, setMeResult] = useState<FetchMeResult>(),
    [forbidden, setForbidden] = useState(false),
    [reload, setReload] = useState(0),
    [authState, setAuthState] = useState<AuthState>({ kind: "ok" }),
    [newProjectOpen, setNewProjectOpen] = useState(false),
    [logoutBusy, setLogoutBusy] = useState(false),
    [logoutError, setLogoutError] = useState(""),
    [toast, setToast] = useState(""),
    [drafts, setDrafts] = useState<Record<string, PostDraft>>({}),
    [localFactsByProject, setLocalFactsByProject] = useState<Record<string, Fact[]>>({}),
    [postContextByProject, setPostContextByProject] = useState<Record<string, FetchPostContextResult>>({});
  const version = useDeployedVersion();
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 3000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const handleAuthFailure = (failure: FetchFailure) => {
    if (failure.kind === "unauthenticated" || failure.kind === "disabled") {
      setAuthState(failure);
    }
  };

  const loadMe = async () => {
    const res = await fetchMe();
    setMeResult(res);
    if (res.ok) {
      setMe(res.me);
    } else if (res.failure.kind !== "legacy") {
      handleAuthFailure(res.failure);
    }
  };

  useEffect(() => {
    void loadMe();
  }, []);

  const loadPostContext = async (projectId: string): Promise<FetchPostContextResult> => {
    const res = await fetchPostContext(projectId);
    setPostContextByProject((prev) => ({ ...prev, [projectId]: res }));
    if (!res.ok) {
      if (res.kind === "unauthenticated") setAuthState({ kind: "unauthenticated", loginUrl: res.loginUrl });
      else if (res.kind === "disabled") setAuthState({ kind: "disabled" });
      else if (res.kind === "forbidden") setReload((n) => n + 1);
    }
    return res;
  };

  useEffect(() => {
    if (!me || !raw?.id || forbidden) return;
    void loadPostContext(raw.id);
  }, [me?.memberId, raw?.id, forbidden]);

  useEffect(() => {
    if (!raw?.id) return;
    setLocalFactsByProject((prev) => {
      const list = prev[raw.id];
      if (!list || list.length === 0) return prev;
      const { remainingLocal } = mergeLocalFacts(raw.facts, list);
      if (remainingLocal.length === list.length) return prev;
      return { ...prev, [raw.id]: remainingLocal };
    });
  }, [raw]);

  useEffect(() => {
    if (pause || authState.kind !== "ok") return;
    let off = false,
      timer: number,
      etag = "";
    const ctrl = new AbortController();
    async function refresh() {
      try {
        const r = await fetch("/api/board?id=" + id, {
          headers: { "If-None-Match": etag },
          signal: ctrl.signal,
          cache: "no-store",
          credentials: "same-origin",
        });
        if (off) return;
        if (r.status !== 304) {
          if (!r.ok) {
            const body = await readJsonSafe(r);
            if (off) return;
            const failure = classifyBoardResponse(r.status, body);
            if (failure.kind === "forbidden") {
              D(undefined);
              E("");
              setForbidden(true);
              return;
            }
            if (failure.kind === "unauthenticated" || failure.kind === "disabled") {
              setAuthState(failure);
              return;
            }
            E("连接中断，正在重试");
          } else {
            const res = await r.json();
            if (off) return;
            etag = r.headers.get("etag") || "";
            setForbidden(false);
            S(res.sources);
            D(res.data);
            if (res.data && !id) I(res.data.id);
            if (!res.data && id) I("");
            E(res.data ? "" : "尚未发现白板，请检查数据目录");
          }
        } else if (id) E("");
      } catch (e) {
        if (!off) {
          classifyFetchError(e);
          E("连接中断，正在重试");
        }
      }
      if (!off) timer = window.setTimeout(refresh, 2000);
    }
    refresh();
    return () => {
      off = true;
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [id, pause, authState.kind, reload]);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    localStorage.theme = dark ? "dark" : "light";
  }, [dark]);

  const handleLogout = async () => {
    if (!me || logoutBusy) return;
    setLogoutBusy(true);
    setLogoutError("");
    const res = await logout(me.csrfToken);
    setLogoutBusy(false);
    if (res.ok) {
      setDrafts({});
      window.location.assign(res.redirectTo);
      return;
    }
    if (res.kind === "unauthenticated") {
      setAuthState({ kind: "unauthenticated", loginUrl: res.loginUrl });
      return;
    }
    if (res.kind === "disabled") {
      setAuthState({ kind: "disabled" });
      return;
    }
    if (res.kind === "csrf_rejected") {
      setLogoutError(tr("安全校验失败，请刷新页面后重试。"));
      return;
    }
    setLogoutError(tr("退出失败，请稍后重试。"));
  };

  const data = useMemo(() => {
    if (!raw) return undefined;
    const { merged } = mergeLocalFacts(raw.facts, localFactsByProject[raw.id] ?? []);
    return {
      ...raw,
      facts: merged,
      agents: raw.agents.map((a) => (a.system ? { ...a, name: tr("白板通知") } : a)),
    };
  }, [raw, localFactsByProject, locale]);

  if (authState.kind !== "ok") {
    return <AuthNotice state={authState} />;
  }

  const readOnly = showReadOnly(meResult);
  const view = boardView(data, sources, forbidden, readOnly);
  const unavailable = view === "empty" || view === "forbidden" ? view : undefined;

  if (!data && !unavailable && route === "settings" && me) {
    return (
      <div className="wrap settings-standalone">
        <header>
          <h1>{tr("个人设置")}</h1>
          <div className="tools">
            <LanguagePicker />
          </div>
        </header>
        <SettingsPage
          me={me}
          onUpdated={setMe}
          onAuthFailure={handleAuthFailure}
          onBack={() => navigate("/")}
        />
      </div>
    );
  }

  return (
    <>
      {data || unavailable ? (
        <Shell
          key={data ? data.id : "no-board-" + unavailable}
          d={data || noBoard}
          unavailable={unavailable}
          legacyReadOnly={readOnly}
          sources={
            unavailable === "forbidden"
              ? (me
                  ? me.projects.map((p) => ({ id: p.id, project: p.label, label: p.label }))
                  : sources
                ).filter((p) => p.id !== id)
              : sources
          }
          choose={(v) => {
            if (forbidden) {
              E("");
              setReload((n) => n + 1);
            }
            D(undefined);
            setForbidden(false);
            P(false);
            I(v);
          }}
          error={err && !(unavailable === "empty" && err === "尚未发现白板，请检查数据目录") ? tr(err) : ""}
          pause={pause}
          toggle={() => P(!pause)}
          theme={() => T(!dark)}
          dark={dark}
          version={version}
          route={route}
          navigate={navigate}
          me={me}
          onMeUpdated={setMe}
          onAuthFailure={handleAuthFailure}
          onLogout={handleLogout}
          logoutBusy={logoutBusy}
          logoutError={logoutError}
          onOpenNewProject={() => setNewProjectOpen(true)}
          postContext={data ? postContextByProject[data.id] : undefined}
          draft={me && data ? (drafts[draftKey(me.memberId, data.id)] ?? emptyDraft()) : emptyDraft()}
          onDraftChange={(projectId, next) => {
            if (!me) return;
            setDrafts((prev) => ({ ...prev, [draftKey(me.memberId, projectId)]: next }));
          }}
          onRefreshPostContext={loadPostContext}
          onPosted={(targetProjectId, post) => {
            setLocalFactsByProject((prev) => {
              const existing = prev[targetProjectId] ?? [];
              if (existing.some((f) => f.id === post.id)) return prev;
              return { ...prev, [targetProjectId]: [...existing, post] };
            });
          }}
          onPostForbidden={() => setReload((n) => n + 1)}
          onCsrfRejected={loadMe}
        />
      ) : (
        <center>
          <LanguagePicker /> {err ? tr(err) : tr("正在读取白板…")}
        </center>
      )}
      {toast && (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
      {newProjectOpen && me && (
        <NewProjectDialog
          csrfToken={me.csrfToken}
          onClose={() => setNewProjectOpen(false)}
          onCreated={(project) => {
            // created:true -> the dialog closes itself; show a ~3s toast and refresh projects/sources now.
            setToast(tr("已创建 {0} · {1}（已登记到当前白板）", project.projectNumber, project.topic));
            void loadMe();
            setReload((n) => n + 1);
          }}
          onAuthFailure={handleAuthFailure}
        />
      )}
    </>
  );
}
/**
 * Top-bar right side: prominent "+ 新项目" button next to the signed-in user area.
 * Rendered only for a signed-in human (me from /api/me); hidden when signed out or in
 * legacy read-only observer mode (me === null). Not hidden by any media query.
 * The admin badge is display-only and never used for permission checks.
 */
export function HeaderUserArea({
  me,
  onOpenNewProject,
}: {
  me: Me | null;
  onOpenNewProject: () => void;
}) {
  if (!me) return null;
  return (
    <>
      <button type="button" className="header-new-project-btn" onClick={onOpenNewProject}>
        <Plus size={15} />
        <span>{tr("新项目")}</span>
      </button>
      <span className="header-user" title={me.displayName}>
        <img className="header-user-avatar" src={me.avatarUrl} alt="" />
        <span className="header-user-name">{me.displayName}</span>
        {me.role === "admin" && (
          <span className="admin-badge header-admin-badge" title={tr("管理员")} aria-label={tr("管理员")} role="img">
            <span className="admin-badge-text">{tr("管理员")}</span>
            <ShieldCheck className="admin-badge-icon" size={15} aria-hidden />
          </span>
        )}
      </span>
    </>
  );
}

function Shell({
  d,
  sources,
  choose,
  error,
  pause,
  toggle,
  theme,
  dark,
  version,
  route,
  navigate,
  me,
  onMeUpdated,
  onAuthFailure,
  onLogout,
  logoutBusy,
  logoutError,
  onOpenNewProject,
  unavailable,
  legacyReadOnly,
  postContext,
  draft,
  onDraftChange,
  onRefreshPostContext,
  onPosted,
  onPostForbidden,
  onCsrfRejected,
}: {
  d: Data;
  sources: Source[];
  choose: (id: string) => void;
  error: string;
  pause: boolean;
  toggle: () => void;
  theme: () => void;
  dark: boolean;
  version: string | null;
  route: Route;
  navigate: (to: "/" | "/settings") => void;
  me: Me | null;
  onMeUpdated: (next: Me) => void;
  onAuthFailure: (failure: FetchFailure) => void;
  onLogout: () => void;
  logoutBusy: boolean;
  logoutError: string;
  onOpenNewProject: () => void;
  unavailable?: "empty" | "forbidden";
  legacyReadOnly: boolean;
  postContext: FetchPostContextResult | undefined;
  draft: PostDraft;
  onDraftChange: (projectId: string, next: PostDraft) => void;
  onRefreshPostContext: (projectId: string) => Promise<FetchPostContextResult>;
  onPosted: (targetProjectId: string, post: Fact) => void;
  onPostForbidden: () => void;
  onCsrfRejected: () => Promise<void>;
}) {
  const pages = [tr("项目概览"), tr("实时白板"), tr("工作进展"), tr("成员"), tr("运行统计")];
  const icons = [LayoutGrid, PanelsTopLeft, GitBranch, Users, ChartNoAxesColumn];
  const state: Record<string, string> = {
    ready: tr("待领取"),
    running: tr("已领取"),
    done: tr("已确认"),
    dead: tr("死信"),
    cancelled: tr("已取消"),
    active: tr("允许调度"),
    offline: tr("离线模式"),
    paused: tr("暂停"),
    stopped: tr("已停止"),
    awaiting_approval: tr("待批准"),
    SUCCEEDED: tr("已通过"),
    FAILED: tr("失败"),
    BLOCKED: tr("受阻"),
    CANCELLED: tr("取消"),
    ACTIVE: tr("进行中"),
    BUDGET_EXHAUSTED: tr("预算耗尽"),
    ACCEPTED: tr("验收通过"),
    REJECTED: tr("验收退回"),
    OPEN: tr("已创建"),
    SUBMITTED: tr("提交成果"),
    CLAIMED: tr("已认领"),
    WORKING: tr("开始执行"),
  };
  const [reply, R] = useState(false);
  const [page, G] = useState(0),
    [menu, M] = useState(false),
    [filter, F] = useState(""),
    [author, A] = useState(""),
    [query, Q] = useState(""),
    [chosen, O] = useState<Fact>(),
    [saved, B] = useState(false),
    [marks, K] = useState<string[]>(() => (unavailable ? [] : JSON.parse(localStorage["marks" + d.id] || "[]"))),
    [date, Z] = useState(""),
    [filterClearedNotice, setFilterClearedNotice] = useState("");
  useEffect(() => {
    if (!filterClearedNotice) return;
    const t = window.setTimeout(() => setFilterClearedNotice(""), 3200);
    return () => window.clearTimeout(t);
  }, [filterClearedNotice]);
  const { facts, jobs, agents, goals, usage } = d;
  const detail = facts.find((f) => f.id === chosen?.id);
  const expired = jobs.filter((j) => j.state === "running" && j.expires && j.expires < Date.now());
  const members = agents.filter((a) => !a.system);
  const topics = Array.from(new Set(facts.map(topic)));
  const name = (id: string) => {
    const found = agents.find((a) => a.agent === id);
    return found ? agentLabel(found) : id;
  };
  const avatar = (id: string) => {
    const found = agents.find((a) => a.agent === id);
    return (
      <MemberAvatar
        index={members.findIndex((a) => a.agent === id) + 1}
        src={found?.kind === "human" ? found.avatarUrl : undefined}
      />
    );
  };
  const go = (p: number, t = "", a = "", b = false) => {
    if (route !== "board") navigate("/");
    G(p);
    R(false);
    M(false);
    F(t);
    A(a);
    B(b);
    Q("");
    Z("");
    O(undefined);
    window.scrollTo(0, 0);
  };
  const mark = (id: string) => {
    const next = marks.includes(id) ? marks.filter((x) => x !== id) : [...marks, id];
    K(next);
    localStorage["marks" + d.id] = JSON.stringify(next);
  };
  const posts = [...facts].reverse();
  const filtered = posts.filter(
    (f) =>
      (!reply || f.parents.length) &&
      (!saved || marks.includes(f.id)) &&
      (!filter || topic(f) === filter) &&
      (!author || author === f.author) &&
      (!date || new Date(f.createdAt).toLocaleDateString("sv-SE") === date) &&
      [f.summary, name(f.author), topic(f), f.type]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const tokens = usage.reduce((v, u) => v + u.prompt + u.completion, 0);
  const rank = members
    .map((a) => ({ ...a, n: facts.filter((f) => f.author === a.agent).length }))
    .sort((a, b) => b.n - a.n);
  const queue = jobs.filter((j) => ["ready", "running"].includes(j.state));
  const alerts = jobs.filter((j) => j.state === "dead");
  const pending = facts.filter((f) => !f.routed);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        O(undefined);
        M(false);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const topicLabel = (t: string, f?: Fact) => {
    const kind = f?.webPost?.kind;
    if (kind === "discussion" || t === "webpost.discussion") return tr("讨论");
    if (kind === "task" || t === "task.webpost") return tr("任务");
    if (kind === "approval" || t === "approval.webpost") return tr("审批请求");
    return t;
  };
  const handleShellPosted = (targetProjectId: string, post: Fact) => {
    onPosted(targetProjectId, post);
    if (targetProjectId === d.id && page === 1) {
      if (
        wouldFilterHideFact(post, {
          reply,
          saved,
          filter,
          author,
          date,
          query,
          authorName: name(post.author),
        })
      ) {
        R(false);
        B(false);
        F("");
        A("");
        Z("");
        Q("");
        setFilterClearedNotice(tr("已清除筛选以显示新帖"));
      }
    }
  };
  const preview = (f: Fact) => {
    if (f.webPost || f.provenance?.contentMode === "plain-text") return f.summary;
    const m = f.summary.match(/^Goal (\S+) Task (\S+) (\w+) by (\S+)\. STATUS/);
    return m ? name(m[4]) + " · " + m[1] + " / " + m[2] + " · " + (state[m[3]] ?? m[3]) : f.summary;
  };
  const save = (f: Fact) => (
    <button
      className="icon"
      title={marks.includes(f.id) ? tr("取消收藏") : tr("收藏条目")}
      onClick={() => mark(f.id)}
    >
      <Bookmark size={16} fill={marks.includes(f.id) ? "var(--accent)" : "none"} />
    </button>
  );
  const feed = (list: Fact[], full = false) => (
    <div>
      {list.map((f) => (
        <article key={f.id} className="post">
          {avatar(f.author)}
          <div className="grow">
            <div className="flex">
              <button className="strong" onClick={() => go(1, "", f.author)}>
                {name(f.author)}
              </button>
              <button className="tag" onClick={() => go(1, topic(f))}>
                # {topicLabel(topic(f), f)}
              </button>
              {(() => {
                const hit = isMentioningMe(f, me?.memberId ?? null);
                if (hit === "approval") {
                  return <span className="badge post-badge-approval">{tr("待你审批")}</span>;
                }
                if (hit === "mention") {
                  return <span className="badge post-badge-mention">{tr("提到了你")}</span>;
                }
                return null;
              })()}
              <time title={day(f.createdAt)}>
                {full && day(f.createdAt) + " "}
                {time(f.createdAt)}
              </time>
              {full && save(f)}
            </div>
            {full &&
              f.parents.map((p) => (
                <button className="parent" key={p} onClick={() => O(facts.find((x) => x.id === p))}>
                  <CornerDownRight size={13} />{" "}
                  {tr("回复 {0}", name(facts.find((x) => x.id === p)?.author || ""))}
                </button>
              ))}
            {full && <WebPostRecipients f={f} />}
            {full ? (
              <>
                <Body f={f} />
                <button className="link" onClick={() => O(f)}>
                  {tr("详情与投递 ·")} {jobs.filter((j) => j.inputs.includes(f.id)).length}{" "}
                  <ChevronRight />
                </button>
              </>
            ) : (
              <button className={f.webPost || f.provenance?.contentMode === "plain-text" ? "excerpt excerpt-plain" : "excerpt"} onClick={() => O(f)}>
                {preview(f)}
              </button>
            )}
          </div>
        </article>
      ))}
      {!list.length && <center>{tr("暂无匹配条目")}</center>}
    </div>
  );
  const g = goals.at(-1);
  const first = facts[0]?.createdAt,
    last = facts.at(-1)?.createdAt ?? first;
  return (
    <>
      {menu && <div className="shade" onClick={() => M(false)} />}
      <aside className={menu ? "shown" : ""}>
        <button className="brand" onClick={() => go(0)}>
          <Mark />
          Blackboard
          {version && <span className="deployed-version">{version}</span>}
        </button>
        <label className="project">
          <FolderClosed size={18} />
          <strong>{unavailable === "empty" ? tr("暂无项目") : unavailable === "forbidden" ? tr("切换项目") : d.project}</strong>
          <ChevronsUpDown size={16} />
          <select aria-label={tr("切换项目")} value={d.id} onChange={(e) => choose(e.target.value)}>
            {unavailable && <option value="" disabled>{unavailable === "empty" ? tr("暂无项目") : tr("切换项目")}</option>}
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
                {sources.filter((x) => x.label === s.label).length > 1 ? " · " + s.id.slice(0, 5) : ""}
              </option>
            ))}
          </select>
        </label>
        {me && (
          <button
            type="button"
            className="new-project-btn"
            onClick={() => {
              M(false);
              onOpenNewProject();
            }}
          >
            <Plus size={15} />
            <span>{tr("新项目")}</span>
          </button>
        )}
        <nav>
          {pages.map((p, i) => {
            const Icon = icons[i];
            return (
              <button
                className={route === "board" && page === i && !filter && !saved ? "selected" : ""}
                key={p}
                onClick={() => go(i)}
              >
                <Icon />
                {p}
              </button>
            );
          })}
          <hr />
          <small>{tr("白板主题")}</small>
          {topics.map((t) => (
            <button className={route === "board" && filter === t ? "selected" : ""} key={t} onClick={() => go(1, t)}>
              <Hash />
              <span>{topicLabel(t)}</span>
              <em>{facts.filter((f) => topic(f) === t).length}</em>
            </button>
          ))}
          <hr />
          <button className={route === "board" && saved ? "selected" : ""} onClick={() => go(1, "", "", true)}>
            <Bookmark />
            {tr("我的收藏")}
            <em>{marks.length}</em>
          </button>
        </nav>
        <LanguagePicker />
        <div className="foot">
          {legacyReadOnly && (
            <>
              <Radio size={18} />
              {tr("只读")}
            </>
          )}
          <button className="icon" title={tr("切换主题")} onClick={theme}>
            {dark ? <Sun /> : <Moon />}
          </button>
        </div>
        {me && (
          <UserMenu
            me={me}
            onSettings={() => {
              M(false);
              navigate("/settings");
            }}
            onLogout={onLogout}
            logoutBusy={logoutBusy}
            logoutError={logoutError}
          />
        )}
      </aside>
      <main>
        <div className="wrap">
          <header>
            <button aria-label={tr("打开菜单")} className="icon mobile" onClick={() => M(true)}>
              <Menu />
            </button>
            <h1>{route === "settings" ? tr("个人设置") : unavailable === "forbidden" ? tr("无权访问") : unavailable === "empty" ? pages[0] : saved ? tr("我的收藏") : pages[page]}</h1>
            <div className="tools">
              <span className="dates">
                {first && (
                  <>
                    <CalendarDays size={15} />
                    {day(first)}
                    {day(first) !== day(last) ? " – " + day(last) : ""}
                  </>
                )}
              </span>
              <span
                hidden={unavailable === "forbidden"}
                className={"status " + (pause || error ? "off" : "")}
              >
                <i />
                {error || (pause ? tr("已暂停") : tr("实时同步"))}
              </span>
              <button
                className="icon border"
                title={pause ? tr("继续同步") : tr("暂停同步")}
                hidden={unavailable === "forbidden"}
                onClick={toggle}
              >
                {pause ? <Play /> : <Pause />}
              </button>
              <HeaderUserArea me={me} onOpenNewProject={onOpenNewProject} />
            </div>
          </header>
          {route === "board" && unavailable && (
            <section className="board-empty">
              <p>
                {unavailable === "empty"
                  ? tr("你还没有被授权任何项目，请联系管理员")
                  : tr("无权访问此项目，请从侧栏切换到其他项目")}
              </p>
              {unavailable === "forbidden" && sources.length === 0 && (
                <button type="button" className="btn-secondary" onClick={() => choose("")}>
                  {tr("返回默认项目")}
                </button>
              )}
            </section>
          )}
          {route === "settings" && me && (
            <SettingsPage
              me={me}
              onUpdated={onMeUpdated}
              onAuthFailure={onAuthFailure}
              onBack={() => navigate("/")}
            />
          )}
          {route === "board" && !unavailable && page === 0 && (
            <>
              <div className="metrics">
                {[tr("白板条目"), tr("协作回复"), tr("成员数量"), tr("Token 用量")].map((l, i) => (
                  <button
                    key={l}
                    className="panel metric"
                    title={i === 3 ? tr("项目累计 {0} Tokens", tokens) : l}
                    onClick={() => {
                      go([1, 1, 3, 4][i]);
                      R(i === 1);
                    }}
                  >
                    <div>
                      {l}
                      <strong>
                        {
                          [
                            facts.length,
                            facts.filter((f) => f.parents.length).length,
                            members.length,
                            usage.length
                              ? Intl.NumberFormat(locale, {
                                  notation: "compact",
                                  maximumFractionDigits: locale === "en-US" ? 2 : 1,
                                }).format(tokens)
                              : "—",
                          ][i]
                        }
                      </strong>
                    </div>
                    <Art i={i} />
                  </button>
                ))}
              </div>
              {me && (
                <PostComposer
                  projectId={d.id}
                  me={me}
                  contextResult={postContext}
                  draft={draft}
                  onDraftChange={onDraftChange}
                  onRefreshContext={onRefreshPostContext}
                  onPosted={handleShellPosted}
                  onAuthFailure={onAuthFailure}
                  onForbidden={onPostForbidden}
                  onCsrfRejected={onCsrfRejected}
                />
              )}
              <div className="cols">
                <div className="stack">
                  {first ? <Trend facts={facts} /> : <center>{tr("暂无发布")}</center>}
                  <section className="panel">
                    <div className="row">
                      <h2>{tr("最新条目")}</h2>
                      <button className="link" onClick={() => go(1)}>
                        {tr("查看白板")} <ArrowRight />
                      </button>
                    </div>
                    {feed(posts.slice(0, 5))}
                  </section>
                </div>
                <div className="stack">
                  <section className="panel ranking">
                    <div className="row">
                      <h2>{tr("成员贡献")}</h2>
                      <button className="link" onClick={() => go(3)}>
                        {tr("全部成员")} <ArrowRight />
                      </button>
                    </div>
                    {rank.slice(0, 4).map((a) => (
                      <button className="member" key={a.agent} onClick={() => go(1, "", a.agent)}>
                        {avatar(a.agent)}
                        <div className="grow">
                          <div className="row">
                            <strong>{agentLabel(a)}</strong>
                            <span>{tr("{0} 条", a.n)}</span>
                          </div>
                          <div className="bar">
                            <div style={{ width: (100 * a.n) / (rank[0].n || 1) + "%" }} />
                          </div>
                        </div>
                      </button>
                    ))}
                    {!rank.length && <center>{tr("暂无成员")}</center>}
                  </section>
                  {g && (
                    <section className="panel goal">
                      <div className="row">
                        <h2>{tr("交付目标")}</h2>
                        <button className="link" onClick={() => go(2)}>
                          {tr("查看进展")} <ArrowRight />
                        </button>
                      </div>
                      <h3>
                        {g.id}
                        <span className={"badge " + (g.state === "SUCCEEDED" ? "green" : "")}>
                          {g.state === "SUCCEEDED" && <CheckCircle2 size={14} />}
                          {state[g.state]}
                        </span>
                      </h3>
                      <p>{g.objective}</p>
                      <div className="bar">
                        <div
                          style={{
                            width:
                              (100 * g.tasks.filter((t) => t.state === "ACCEPTED").length) /
                                (g.tasks.length || 1) +
                              "%",
                          }}
                        />
                      </div>
                      {tr("任务验收")}　{g.tasks.filter((t) => t.state === "ACCEPTED").length} /{" "}
                      {g.tasks.length}
                    </section>
                  )}
                  <section className="panel">
                    <div className="row">
                      <h2>{tr("投递队列")}</h2>
                      <Activity size={18} />
                    </div>
                    {[
                      [tr("待路由"), pending.length],
                      [tr("待领取或重试"), queue.filter((j) => j.state === "ready").length],
                      [
                        tr("已领取（租约内）"),
                        queue.filter((j) => j.state === "running").length - expired.length,
                      ],
                      [tr("租约已过期"), expired.length],
                      [tr("死信"), alerts.length],
                    ].map(([k, v]) => (
                      <button key={k} className="stat" onClick={() => go(3)}>
                        {k}
                        <b>{v}</b>
                      </button>
                    ))}
                  </section>
                </div>
              </div>
            </>
          )}
          {route === "board" && !unavailable && page === 1 && (
            <div className="stack">
              {me && (
                <PostComposer
                  projectId={d.id}
                  me={me}
                  contextResult={postContext}
                  draft={draft}
                  onDraftChange={onDraftChange}
                  onRefreshContext={onRefreshPostContext}
                  onPosted={handleShellPosted}
                  onAuthFailure={onAuthFailure}
                  onForbidden={onPostForbidden}
                  onCsrfRejected={onCsrfRejected}
                />
              )}
              {filterClearedNotice && (
                <div className="filter-cleared-notice" role="status" aria-live="polite">
                  {filterClearedNotice}
                </div>
              )}
            <section className="panel">
              <div className="filters">
                <label>
                  <Search size={17} />
                  <input
                    placeholder={tr("搜索白板内容")}
                    value={query}
                    onChange={(e) => Q(e.target.value)}
                  />
                </label>
                <select aria-label={tr("选择主题")} value={filter} onChange={(e) => F(e.target.value)}>
                  <option value="">{tr("全部主题")}</option>
                  {topics.map((t) => (
                    <option key={t} value={t}>
                      {topicLabel(t)}
                    </option>
                  ))}
                </select>
                <select aria-label={tr("选择成员")} value={author} onChange={(e) => A(e.target.value)}>
                  <option value="">{tr("全部作者")}</option>
                  {agents.map((a) => (
                    <option value={a.agent} key={a.agent}>
                      {agentLabel(a)}
                    </option>
                  ))}
                </select>
                <input
                  type="date"
                  aria-label={tr("发布日期")}
                  value={date}
                  onChange={(e) => Z(e.target.value)}
                />
                <button onClick={() => R(!reply)}>{reply ? tr("显示全部") : tr("仅看回复")}</button>
                <button onClick={() => go(1, "", "", saved)}>{tr("重置")}</button>
                <span>{tr("{0} 条", filtered.length)}</span>
              </div>
              {feed(filtered, true)}
            </section>
            </div>
          )}
          {route === "board" && !unavailable && page === 2 && (
            <div className="stack">
              <Workflow data={d} open={O} />
              {d.revisions.length > 0 && (
                <section className="panel">
                  <h2>{tr("交付版本与评审")}</h2>
                  {d.revisions.map((r, i) => {
                    const prev = d.revisions
                      .slice(0, i)
                      .reverse()
                      .find((x) => x.goal === r.goal && x.task === r.task);
                    return (
                      <details key={r.version}>
                        <summary>
                          {r.goal} / {r.task}　{name(r.author)} · {time(r.at)}　
                          {r.review ? state[r.review.state] : tr("待审阅")}
                        </summary>
                        {r.review && (
                          <p>
                            {name(r.review.actor)}　{r.review.reason}
                          </p>
                        )}
                        <p>{r.version}</p>
                        {prev && <Changes before={prev.artifact} after={r.artifact} />}
                        <pre>{r.artifact}</pre>
                      </details>
                    );
                  })}
                </section>
              )}
            </div>
          )}
          {route === "board" && !unavailable && page === 3 && (
            <div className="stack">
              <section className="panel">
                <h2>{tr("成员与订阅")}</h2>
                <p>{tr("调度权限与投递记录仅反映白板状态。进程在线情况未知。")}</p>
                {agents.map((a) => {
                  const mine = jobs.filter((j) => j.agent === a.agent),
                    pub = facts.filter((f) => f.author === a.agent),
                    log = d.audit.filter((l) => l.agent === a.agent);
                  return (
                    <details key={a.agent}>
                      <summary>
                        {avatar(a.agent)}
                        {agentLabel(a)}{" "}
                        · {state[a.mode]}　{tr("发布 {0}", pub.length)} ·{" "}
                        {tr("待领取 {0}", mine.filter((j) => j.state === "ready").length)} ·{" "}
                        {tr("已领取 {0}", mine.filter((j) => j.state === "running").length)} ·{" "}
                        {tr("其中过期 {0}", expired.filter((j) => j.agent === a.agent).length)} ·{" "}
                        {tr("死信 {0}", mine.filter((j) => j.state === "dead").length)}
                      </summary>
                      <p>
                        {a.agent}　{tr("最近活动")}{" "}
                        {log.length && new Date(log.at(-1)!.at).toLocaleString(locale)}
                      </p>
                      {tr("订阅")}　
                      {d.rules
                        .filter((r) => r.agent === a.agent)
                        .map((r) =>
                          r.all
                            .map((x) => (x.from ? name(x.from) + " / " : "") + x.topic + " / " + x.type)
                            .join(" + "),
                        )
                        .join(locale === "en-US" ? ", " : "、") || tr("无")}
                      <p>
                        <button className="link" onClick={() => go(1, "", a.agent)}>
                          {tr("查看发布")} <ArrowRight />
                        </button>
                      </p>
                      {mine
                        .slice()
                        .reverse()
                        .map((j) => (
                          <button
                            className="stat"
                            key={j.id}
                            onClick={() => O(facts.find((f) => j.inputs.includes(f.id)))}
                          >
                            {expired.includes(j) ? tr("租约已过期") : state[j.state]} ·{" "}
                            {tr("尝试次数 {0}", j.attempt)} {j.reason}　
                            {j.inputs
                              .map((id) => facts.find((f) => f.id === id)?.summary.slice(0, 34))
                              .join(" / ")}
                            <ChevronRight size={15} />
                          </button>
                        ))}
                    </details>
                  );
                })}
              </section>
              <section className="panel">
                <h2>{tr("协作关系")}</h2>
                <p>{tr("按回复的父条目作者统计，排除自回复。")}</p>
                {Object.entries(
                  facts.reduce<Record<string, number>>((acc, f) => {
                    for (const p of f.parents) {
                      const x = facts.find((a) => a.id === p);
                      if (x && x.author !== f.author) {
                        const k = tr("{0} 回复了 {1}", name(f.author), name(x.author));
                        acc[k] = (acc[k] || 0) + 1;
                      }
                    }
                    return acc;
                  }, {}),
                ).map(([k, v]) => (
                  <div className="stat" key={k}>
                    {k}
                    <b>{tr("{0} 条回复", v)}</b>
                  </div>
                ))}
              </section>
            </div>
          )}
          {route === "board" && !unavailable && page === 4 && <Analytics data={d} />}
        </div>
      </main>
      {detail && (
        <div className="shade" onClick={() => O(undefined)}>
          <div
            role="dialog"
            aria-label={tr("条目详情")}
            className="drawer"
            key={detail.id}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="row">
              <h2>{tr("条目详情")}</h2>
              {save(detail)}
              <button title={tr("关闭")} onClick={() => O(undefined)}>
                <X />
              </button>
            </div>
            <p>
              {name(detail.author)} · {topic(detail)} · v{detail.version} ·{" "}
              {new Date(detail.createdAt).toLocaleString(locale)}
            </p>
            <WebPostRecipients f={detail} />
            <Body f={detail} />
            {facts
              .filter((f) => f.id === detail.previousId)
              .map((p) => (
                <Changes key={p.id} before={p.summary} after={detail.summary} />
              ))}
            {[tr("上游输入"), tr("下游成果"), tr("前一版"), tr("后一版")].map((l, i) => {
              const group = facts.filter(
                (f) =>
                  [
                    detail.parents.includes(f.id),
                    f.parents.includes(detail.id),
                    f.id === detail.previousId,
                    f.previousId === detail.id,
                  ][i],
              );
              return group.length ? (
                <div key={l}>
                  <h3>{l}</h3>
                  {group.map((f) => (
                    <button className="stat" key={f.id} onClick={() => O(f)}>
                      {name(f.author)} · {preview(f).slice(0, 110)}
                    </button>
                  ))}
                </div>
              ) : null;
            })}
            <h3>{tr("投递记录")}</h3>
            <p>{detail.routed ? tr("已路由，确认仅表示投递处理结束。") : tr("等待路由")}</p>
            {jobs
              .filter((j) => j.inputs.includes(detail.id))
              .map((j) => (
                <details key={j.id}>
                  <summary>
                    {name(j.agent)} · {expired.includes(j) ? tr("租约已过期") : state[j.state]}{" "}
                    {j.reason}
                  </summary>
                  {d.audit
                    .filter((l) => l.ref === j.id)
                    .map((l, i) => (
                      <div key={i}>
                        {time(l.at)} {l.action} {l.detail}
                      </div>
                    ))}
                </details>
              ))}
            <details>
              <summary>{tr("原始条目")}</summary>
              <pre>{JSON.stringify(detail, null, 2)}</pre>
            </details>
          </div>
        </div>
      )}
    </>
  );
}
export function WebPostRecipients({ f }: { f: Fact }) {
  const post = f.webPost;
  if (!post) return null;
  const mentions = post.mentions ?? [];
  const names = mentions.map((m) => m.displayLabel).join("、");
  let text: string;
  if (post.targetSource === "none") {
    text = tr("未定向 @ 成员");
  } else if (post.targetSource === "default_admins" && post.kind === "approval") {
    text = tr("默认管理员：{0}", names);
  } else if (post.targetSource === "mentions" && mentions.length > 0) {
    text = tr("定向接收者：{0}", names);
  } else {
    return null;
  }
  return <div className="post-recipients">{text}</div>;
}

export function WebPostBody({ f }: { f: Fact }) {
  return <div className="body body-plain">{f.summary}</div>;
}

function Body({ f }: { f: Fact }) {
  if (f.webPost || f.provenance?.contentMode === "plain-text") {
    return <WebPostBody f={f} />;
  }
  try {
    if (/^[\[{]/.test(f.summary)) return <pre>{JSON.stringify(JSON.parse(f.summary), null, 2)}</pre>;
  } catch {}
  return (
    <div className="body">
      <Markdown
        remarkPlugins={[gfm]}
        skipHtml
        components={{
          img: () => null,
          a: ({ href, children }) =>
            href && /^https?:/.test(href) ? (
              <a href={href} rel="noreferrer" target="_blank">
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
        }}
      >
        {f.summary}
      </Markdown>
    </div>
  );
}
// Guarded so the module can be imported by unit tests without a DOM root.
const rootElement = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootElement) createRoot(rootElement).render(<App />);
