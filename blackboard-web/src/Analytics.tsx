import { tr, locale } from "./i18n";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import type { Data } from "./types";
import "./analytics.css";

/* 项目统计：发布趋势 / 成员贡献 / 投递状态·重试·耗时 / Token 与缓存。
   口径：只用 data 里已有的字段；字段缺失就显示「—」或空态，不估算、不补全。 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MS_FLOOR = 1e11; // 时间戳最大值低于它时按「秒」换算成毫秒
const MEMBER_LIMIT = 8;
const TIP_W = 170;
const TIP_H = 72;

type RangeKey = "all" | "24h" | "7d" | "30d" | "90d";
type Range = { key: RangeKey; label: string; ms: number | null };
type Tone = "clay" | "sage";
type Gran = "hour" | "day" | "week" | "month";

type Bar = { key: string; label: string; title: string; count: number };
type BarRow = { key: string; label: string; count: number };

type FactV = { id: string; author: string; type: string; at: number };
type JobV = {
  id: string;
  agent: string;
  state: string;
  attempt: number;
  enqueuedAt: number;
  ackAt: number | null;
};
type UsageV = {
  at: number;
  session: string;
  model: string;
  prompt: number;
  completion: number;
  cacheRead: number | null;
  costUSD: number | null;
  estimatedUSD: number | null;
};

type Base = {
  project: string;
  label: string;
  anchor: number;
  names: Map<string, string>;
  facts: FactV[];
  jobs: JobV[];
  usage: UsageV[];
};

type Trend = { gran: Gran; items: Bar[]; min: number; max: number };
type Member = {
  author: string;
  name: string;
  count: number;
  latest: number;
  types: { type: string; count: number }[];
  origin?: "external" | "internal";
  capabilityLabels?: string[];
};
type Delivery = {
  total: number;
  states: BarRow[];
  agents: BarRow[];
  attempts: BarRow[];
  firstPass: number;
  retried: number;
  maxAttempt: number;
  avgAttempt: number;
  durations: number[];
  noDuration: number;
  histogram: Bar[];
  median: number;
  mean: number;
};
type ModelRow = {
  model: string;
  calls: number;
  prompt: number;
  completion: number;
  cacheRead: number;
  cost: number;
  costN: number;
  est: number;
  estN: number;
};
type SessionRow = {
  session: string;
  calls: number;
  prompt: number;
  completion: number;
  cacheRead: number;
};
type Tokens = {
  calls: number;
  prompt: number;
  completion: number;
  cacheRead: number;
  noCache: number;
  cost: number;
  costN: number;
  est: number;
  estN: number;
  models: ModelRow[];
  sessions: SessionRow[];
};

/* ── 格式化 ───────────────────────────────────────────── */

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));
const fmtNum = (n: number): string => n.toLocaleString(locale);

function fmtDate(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleDateString(locale, { year: "numeric", month: "2-digit", day: "2-digit" });
}
function fmtDateTime(ms: number) {
  return (
    fmtDate(ms) +
    " " +
    new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
  );
}
function fmtPct(part: number, whole: number): string {
  if (!(whole > 0)) return "—";
  const r = part / whole;
  if (r === 0) return "0%";
  if (r < 0.1) return `${(r * 100).toFixed(1)}%`;
  return `${Math.round(r * 100)}%`;
}

function fmtCompact(n: number): string {
  return Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(n);
}
function fmtDuration(ms: number, short = false) {
  const [unit, scale] =
    ms < 1000
      ? (["millisecond", 1] as const)
      : ms < 60000
        ? (["second", 1000] as const)
        : ms < HOUR
          ? (["minute", 60000] as const)
          : ms < 48 * HOUR
            ? (["hour", HOUR] as const)
            : (["day", DAY] as const);
  return Intl.NumberFormat(locale, {
    style: "unit",
    unit,
    unitDisplay: short ? "narrow" : "short",
    maximumFractionDigits: 1,
  }).format(ms / scale);
}
const fmtDurShort = (ms: number) => fmtDuration(ms, true);
function fmtUSD(n: number): string {
  const abs = Math.abs(n);
  const digits = abs === 0 ? 2 : abs < 0.01 ? 4 : abs < 1 ? 3 : 2;
  return `$${n.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/* ── 归一化与筛选 ─────────────────────────────────────── */

const fin = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

function normalize(data: Data): Base {
  let maxTs = 0;
  for (const f of data.facts) if (f.createdAt > maxTs) maxTs = f.createdAt;
  const enqueue = new Map<string, number>(),
    acks = new Map<string, number>();
  for (const a of data.audit) {
    maxTs = Math.max(maxTs, a.at);
    if (a.action === "enqueue") enqueue.set(a.ref, a.at);
    if (a.action === "ack") acks.set(a.ref, a.at);
  }
  for (const u of data.usage) if (u.at > maxTs) maxTs = u.at;
  const k = maxTs > 0 && maxTs < MS_FLOOR ? 1000 : 1;

  const names = new Map<string, string>();
  for (const a of data.agents) {
    const label =
      a.origin === "external"
        ? a.name +
          " (ext)" +
          (a.capabilityLabels?.length ? " · " + a.capabilityLabels.join(" · ") : "")
        : a.name;
    names.set(a.agent, label);
  }

  return {
    project: data.project,
    label: data.label,
    anchor: maxTs * k,
    names,
    facts: data.facts.map((f) => ({ id: f.id, author: f.author, type: f.type, at: f.createdAt * k })),
    jobs: data.jobs.map((j) => {
      const ex = enqueue.has(j.id) ? fin(acks.get(j.id)) : null;
      return {
        id: j.id,
        agent: j.agent,
        state: j.state,
        attempt: j.attempt,
        enqueuedAt: (enqueue.get(j.id) ?? j.due) * k,
        ackAt: ex === null ? null : ex * k,
      };
    }),
    usage: data.usage.map((u) => ({
      at: u.at * k,
      session: u.session,
      model: u.model,
      prompt: u.prompt,
      completion: u.completion,
      cacheRead: fin(u.cacheRead),
      costUSD: fin(u.costUSD),
      estimatedUSD: fin(u.estimatedUSD),
    })),
  };
}

function inRange<T>(list: T[], at: (item: T) => number, anchor: number, ms: number | null): T[] {
  if (ms === null) return list;
  const from = anchor - ms;
  return list.filter((item) => at(item) >= from);
}

/* ── 时间分桶 ─────────────────────────────────────────── */

function floorBucket(ms: number, gran: Gran): number {
  const d = new Date(ms);
  if (gran === "hour")
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()).getTime();
  if (gran === "day") return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (gran === "week")
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime();
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function nextBucket(ms: number, gran: Gran): number {
  const d = new Date(ms);
  if (gran === "hour")
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1).getTime();
  if (gran === "day") return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  if (gran === "week") return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7).getTime();
  return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
}

function pickGran(span: number): Gran {
  if (span <= 48 * HOUR) return "hour";
  if (span <= 45 * DAY) return "day";
  if (span <= 45 * 7 * DAY) return "week";
  return "month";
}

function bucketLabel(ms: number, gran: Gran): string {
  const d = new Date(ms);
  if (gran === "hour") return `${pad2(d.getHours())}:00`;
  if (gran === "month") return d.toLocaleDateString(locale, { year: "2-digit", month: "2-digit" });
  return d.toLocaleDateString(locale, { month: "numeric", day: "numeric" });
}

function bucketTitle(ms: number, gran: Gran): string {
  const d = new Date(ms);
  if (gran === "hour") return `${fmtDate(ms)} ${pad2(d.getHours())}:00–${pad2(d.getHours() + 1)}:00`;
  if (gran === "day") return `${fmtDate(ms)} ${d.toLocaleDateString(locale, { weekday: "short" })}`;
  if (gran === "week") return tr("{0} 起一周", fmtDate(ms));
  return d.toLocaleDateString(locale, { year: "numeric", month: "long" });
}

/* ── 刻度 ─────────────────────────────────────────────── */

function niceStep(max: number, target: number): number {
  if (!(max > 0)) return 1;
  const raw = max / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return step * mag;
}

function countTicks(peak: number): { top: number; ticks: number[] } {
  if (!(peak > 0)) return { top: 1, ticks: [0, 1] };
  const step = Math.max(1, Math.round(niceStep(peak, 4)));
  const top = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top; v += step) ticks.push(v);
  return { top, ticks };
}

/* ── 统计构建 ─────────────────────────────────────────── */

function buildTrend(facts: FactV[], anchor: number, rangeMs: number | null): Trend | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const f of facts) {
    if (!Number.isFinite(f.at)) continue;
    if (f.at < min) min = f.at;
    if (f.at > max) max = f.at;
  }
  if (min === Number.POSITIVE_INFINITY) return null;

  const from = rangeMs === null ? min : anchor - rangeMs;
  const gran = pickGran(max - from);
  const counts = new Map<number, number>();
  for (const f of facts) {
    if (!Number.isFinite(f.at)) continue;
    const k = floorBucket(f.at, gran);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const end = floorBucket(max, gran);
  const items: Bar[] = [];
  for (let t = floorBucket(from, gran), guard = 0; t <= end && guard < 400; guard++) {
    items.push({
      key: String(t),
      label: bucketLabel(t, gran),
      title: bucketTitle(t, gran),
      count: counts.get(t) ?? 0,
    });
    t = nextBucket(t, gran);
  }
  return { gran, items, min, max };
}

function buildMembers(facts: FactV[], names: Map<string, string>): Member[] {
  type Acc = { count: number; latest: number; types: Map<string, number> };
  const acc = new Map<string, Acc>();
  for (const f of facts) {
    const author = f.author.trim() || tr("（未署名）");
    let e = acc.get(author);
    if (!e) {
      e = { count: 0, latest: 0, types: new Map<string, number>() };
      acc.set(author, e);
    }
    e.count += 1;
    if (f.at > e.latest) e.latest = f.at;
    const type = f.type.trim() || tr("（无类型）");
    e.types.set(type, (e.types.get(type) ?? 0) + 1);
  }
  const out: Member[] = [];
  acc.forEach((e, author) => {
    const types: { type: string; count: number }[] = [];
    e.types.forEach((count, type) => types.push({ type, count }));
    types.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
    out.push({ author, name: names.get(author) ?? author, count: e.count, latest: e.latest, types });
  });
  out.sort((a, b) => b.count - a.count || b.latest - a.latest);
  return out;
}

function durationHistogram(values: number[]): Bar[] {
  if (values.length === 0) return [];
  let max = 0;
  for (const v of values) if (v > max) max = v;
  const step = Math.max(1, niceStep(max, 4));
  const n = Math.max(1, Math.min(6, Math.ceil(max / step)));
  const counts = new Array<number>(n).fill(0);
  for (const v of values) {
    const i = Math.min(n - 1, Math.floor(v / step));
    counts[i] = (counts[i] ?? 0) + 1;
  }
  return counts.map((count, i) => {
    const from = i * step;
    const to = (i + 1) * step;
    const last = i === n - 1;
    return {
      key: String(i),
      label: last ? `${fmtDurShort(from)}+` : `${fmtDurShort(from)}–${fmtDurShort(to)}`,
      title: last ? tr("{0} 及以上", fmtDuration(from)) : `${fmtDuration(from)} – ${fmtDuration(to)}`,
      count,
    };
  });
}

function buildDelivery(jobs: JobV[], names: Map<string, string>): Delivery {
  const stateCount = new Map<string, number>();
  const agentCount = new Map<string, number>();
  const attemptCount = new Map<number, number>();
  const durations: number[] = [];
  let firstPass = 0;
  let retried = 0;
  let maxAttempt = 0;
  let sumAttempt = 0;
  let noDuration = 0;

  for (const j of jobs) {
    const state =
      (
        {
          ready: tr("待领取"),
          running: tr("已领取"),
          dead: tr("死信"),
          done: tr("已确认"),
          cancelled: tr("已取消"),
        } as Record<string, string>
      )[j.state] ||
      j.state ||
      tr("（无状态）");
    stateCount.set(state, (stateCount.get(state) ?? 0) + 1);
    const agent = j.agent.trim() || tr("（未指派）");
    agentCount.set(agent, (agentCount.get(agent) ?? 0) + 1);

    const a = Number.isFinite(j.attempt) ? j.attempt : 0;
    attemptCount.set(a, (attemptCount.get(a) ?? 0) + 1);
    if (a === 1 && state === "done") firstPass += 1;
    if (a > 1) retried += 1;
    if (a > maxAttempt) maxAttempt = a;
    sumAttempt += a;

    if (j.ackAt !== null && j.ackAt >= j.enqueuedAt) durations.push(j.ackAt - j.enqueuedAt);
    else noDuration += 1;
  }

  const states: BarRow[] = [];
  stateCount.forEach((count, label) => states.push({ key: label, label, count }));
  states.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  const agents: BarRow[] = [];
  agentCount.forEach((count, id) => agents.push({ key: id, label: names.get(id) ?? id, count }));
  agents.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  const attemptKeys: number[] = [];
  attemptCount.forEach((_c, k) => attemptKeys.push(k));
  attemptKeys.sort((a, b) => a - b);
  const head = attemptKeys.length > 6 ? attemptKeys.slice(0, 5) : attemptKeys;
  const attempts: BarRow[] = head.map((k) => ({
    key: String(k),
    label: tr("{0} 次", k),
    count: attemptCount.get(k) ?? 0,
  }));
  if (attemptKeys.length > head.length) {
    let rest = 0;
    for (const k of attemptKeys.slice(head.length)) rest += attemptCount.get(k) ?? 0;
    const from = head[head.length - 1] ?? 0;
    attempts.push({ key: "more", label: tr("{0} 次及以上", from + 1), count: rest });
  }

  const sorted = durations.slice().sort((a, b) => a - b);
  const total = jobs.length;
  const mid = Math.floor((sorted.length - 1) / 2);
  const median =
    sorted.length === 0
      ? 0
      : ((sorted[mid] ?? 0) + (sorted[Math.ceil((sorted.length - 1) / 2)] ?? 0)) / 2;
  const mean = sorted.length === 0 ? 0 : sorted.reduce((s, v) => s + v, 0) / sorted.length;

  return {
    total,
    states,
    agents,
    attempts,
    firstPass,
    retried,
    maxAttempt,
    avgAttempt: total > 0 ? sumAttempt / total : 0,
    durations: sorted,
    noDuration,
    histogram: durationHistogram(sorted),
    median,
    mean,
  };
}

function buildTokens(usage: UsageV[]): Tokens {
  const modelMap = new Map<string, ModelRow>();
  const sessionMap = new Map<string, SessionRow>();
  const t: Tokens = {
    calls: 0,
    prompt: 0,
    completion: 0,
    cacheRead: 0,
    noCache: 0,
    cost: 0,
    costN: 0,
    est: 0,
    estN: 0,
    models: [],
    sessions: [],
  };

  for (const u of usage) {
    const cr = u.cacheRead ?? 0;
    t.calls += 1;
    t.prompt += u.prompt;
    t.completion += u.completion;
    t.cacheRead += cr;
    if (u.cacheRead === null) t.noCache += 1;
    if (u.costUSD !== null) {
      t.cost += u.costUSD;
      t.costN += 1;
    }
    if (u.estimatedUSD !== null) {
      t.est += u.estimatedUSD;
      t.estN += 1;
    }

    const model = u.model.trim() || tr("（未标注模型）");
    let m = modelMap.get(model);
    if (!m) {
      m = {
        model,
        calls: 0,
        prompt: 0,
        completion: 0,
        cacheRead: 0,
        cost: 0,
        costN: 0,
        est: 0,
        estN: 0,
      };
      modelMap.set(model, m);
    }
    m.calls += 1;
    m.prompt += u.prompt;
    m.completion += u.completion;
    m.cacheRead += cr;
    if (u.costUSD !== null) {
      m.cost += u.costUSD;
      m.costN += 1;
    }
    if (u.estimatedUSD !== null) {
      m.est += u.estimatedUSD;
      m.estN += 1;
    }

    const session = u.session.trim() || tr("（无会话）");
    let s = sessionMap.get(session);
    if (!s) {
      s = { session, calls: 0, prompt: 0, completion: 0, cacheRead: 0 };
      sessionMap.set(session, s);
    }
    s.calls += 1;
    s.prompt += u.prompt;
    s.completion += u.completion;
    s.cacheRead += cr;
  }

  modelMap.forEach((m) => t.models.push(m));
  t.models.sort(
    (a, b) => b.prompt + b.completion - (a.prompt + a.completion) || a.model.localeCompare(b.model),
  );
  sessionMap.forEach((s) => t.sessions.push(s));
  t.sessions.sort(
    (a, b) => b.prompt + b.completion - (a.prompt + a.completion) || a.session.localeCompare(b.session),
  );
  return t;
}

const sumTokens = (r: { prompt: number; completion: number; cacheRead: number }): number =>
  r.prompt + r.completion;

function costCell(m: ModelRow): string {
  if (m.costN > 0) return fmtUSD(m.cost);
  if (m.estN > 0) return `≈ ${fmtUSD(m.est)}`;
  return "—";
}

/* ── 小部件 ───────────────────────────────────────────── */

function useWidth(ref: { current: HTMLElement | null }, fallback: number): number {
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(Math.max(240, Math.round(el.clientWidth)));
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setWidth(Math.max(240, Math.round(entry.contentRect.width)));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

function Panel({
  title,
  note,
  children,
}: {
  title: string;
  note?: string | undefined;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="an-panel" aria-labelledby={id}>
      <header className="an-panel-head">
        <h3 id={id} className="an-panel-title">
          {title}
        </h3>
        {note ? <p className="an-panel-note">{note}</p> : null}
      </header>
      {children}
    </section>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string | undefined }) {
  return (
    <div className="an-stat">
      <span className="an-stat-label">{label}</span>
      <span className="an-stat-value">{value}</span>
      {sub ? <span className="an-stat-sub">{sub}</span> : null}
    </div>
  );
}

function Mini({ label, value }: { label: string; value: string }) {
  return (
    <div className="an-mini-item">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="an-empty">{text}</p>;
}

function BarList({ items, total, tone }: { items: BarRow[]; total: number; tone: Tone }) {
  return (
    <ul className="an-bars">
      {items.map((it) => (
        <li key={it.key} className="an-bars-row">
          <span className="an-bars-label" title={it.label}>
            {it.label}
          </span>
          <span className="an-bars-track">
            <span
              className={`an-bars-fill an-tone-${tone}`}
              style={{ width: `${total > 0 ? (it.count / total) * 100 : 0}%` }}
            />
          </span>
          <span className="an-bars-num">{fmtNum(it.count)}</span>
          <span className="an-bars-pct">{fmtPct(it.count, total)}</span>
        </li>
      ))}
    </ul>
  );
}

function BarChart({ items, unit, tone }: { items: Bar[]; unit: string; tone: Tone }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const width = useWidth(wrapRef, 640);
  const [active, setActive] = useState<number | null>(null);

  useEffect(() => {
    setActive(null);
  }, [items]);

  const n = items.length;
  const height = width < 420 ? 200 : 240;
  const padL = 38;
  const padR = 6;
  const padT = 12;
  const padB = 26;
  const plotW = Math.max(60, width - padL - padR);
  const plotH = height - padT - padB;
  const baseline = padT + plotH;

  const peak = items.reduce((m, b) => (b.count > m ? b.count : m), 0);
  const total = items.reduce((s, b) => s + b.count, 0);
  const { top, ticks } = countTicks(peak);
  const slot = n > 0 ? plotW / n : plotW;
  const barW = Math.max(2, Math.min(26, slot * 0.62));
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 56))));

  const activeItem = active === null ? undefined : items[active];
  let tip: { left: number; top: number; flip: boolean } | null = null;
  if (active !== null && activeItem) {
    const cx = padL + slot * (active + 0.5);
    const barTop = baseline - (activeItem.count / top) * plotH;
    const onRight = cx + barW / 2 + 10 + TIP_W <= width - 2;
    tip = {
      left: onRight ? cx + barW / 2 + 10 : cx - barW / 2 - 10,
      top: Math.min(Math.max(barTop - 8, padT), baseline - TIP_H),
      flip: !onRight,
    };
  }

  const onLeave = (e: ReactPointerEvent<SVGGElement>) => {
    if (e.pointerType !== "touch") setActive(null);
  };
  const onDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    const target = e.target as Element | null;
    if (target && !target.closest("[data-an-slot]")) setActive(null);
  };

  return (
    <div className="an-chart" ref={wrapRef}>
      <svg
        className="an-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-label={tr("柱状图，共 {0} 个区间", n)}
        onPointerDown={onDown}
      >
        {ticks.map((v) => (
          <g key={v}>
            <line
              className="an-grid"
              x1={padL}
              x2={width - padR}
              y1={baseline - (v / top) * plotH}
              y2={baseline - (v / top) * plotH}
            />
            <text
              className="an-ytick"
              x={padL - 8}
              y={baseline - (v / top) * plotH + 4}
              textAnchor="end"
            >
              {fmtCompact(v)}
            </text>
          </g>
        ))}
        {items.map((b, i) => {
          const x = padL + slot * i;
          const h = Math.max(b.count > 0 ? 1.5 : 0, (b.count / top) * plotH);
          return (
            <g
              key={b.key}
              className={`an-slot${active === i ? " is-active" : ""}`}
              data-an-slot=""
              tabIndex={0}
              role="img"
              aria-label={`${b.title}：${unit} ${b.count}`}
              onPointerEnter={() => setActive(i)}
              onPointerLeave={onLeave}
              onFocus={() => setActive(i)}
              onBlur={() => setActive(null)}
              onClick={() => setActive(i)}
            >
              <rect className="an-band" x={x} y={padT} width={slot} height={plotH} />
              <rect
                className={`an-bar an-tone-${tone}`}
                x={x + (slot - barW) / 2}
                y={baseline - h}
                width={barW}
                height={h}
                rx={Math.min(3, barW / 2)}
              />
              {i % labelEvery === 0 ? (
                <text className="an-xtick" x={x + slot / 2} y={height - 8} textAnchor="middle">
                  {b.label}
                </text>
              ) : null}
            </g>
          );
        })}
        <line className="an-axis" x1={padL} x2={width - padR} y1={baseline} y2={baseline} />
      </svg>
      {tip && activeItem ? (
        <div
          className={`an-tip${tip.flip ? " is-left" : ""}`}
          role="status"
          style={{ left: `${tip.left}px`, top: `${tip.top}px` }}
        >
          <span className="an-tip-title">{activeItem.title}</span>
          <span className="an-tip-value">
            {unit} <b>{fmtNum(activeItem.count)}</b>
          </span>
          <span className="an-tip-sub">
            {tr("占")} {fmtPct(activeItem.count, total)}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/* ── 主组件 ───────────────────────────────────────────── */

export default function Analytics({ data }: { data: Data }) {
  const RANGES: Range[] = [
    { key: "all", label: tr("全部"), ms: null },
    { key: "24h", label: tr("24 小时"), ms: 24 * HOUR },
    { key: "7d", label: tr("7 天"), ms: 7 * DAY },
    { key: "30d", label: tr("30 天"), ms: 30 * DAY },
    { key: "90d", label: tr("90 天"), ms: 90 * DAY },
  ];

  const GRAN_LABEL: Record<Gran, string> = {
    hour: tr("按小时"),
    day: tr("按天"),
    week: tr("按周"),
    month: tr("按月"),
  };

  const [range, setRange] = useState<RangeKey>("all");
  const [showAll, setShowAll] = useState(false);

  const base = useMemo(() => normalize(data), [data]);
  const anchor = base.anchor;
  const rangeMs = RANGES.find((r) => r.key === range)?.ms ?? null;

  const facts = useMemo(
    () => inRange(base.facts, (f) => f.at, anchor, rangeMs),
    [base, anchor, rangeMs],
  );
  const jobs = useMemo(
    () => inRange(base.jobs, (j) => j.enqueuedAt, anchor, rangeMs),
    [base, anchor, rangeMs],
  );
  const usage = useMemo(
    () => inRange(base.usage, (u) => u.at, anchor, rangeMs),
    [base, anchor, rangeMs],
  );

  const trend = useMemo(() => buildTrend(facts, anchor, rangeMs), [facts, anchor, rangeMs]);
  const members = useMemo(() => buildMembers(facts, base.names), [facts, base.names]);
  const delivery = useMemo(() => buildDelivery(jobs, base.names), [jobs, base.names]);
  const tokens = useMemo(() => buildTokens(usage), [usage]);

  const shownMembers = showAll ? members : members.slice(0, MEMBER_LIMIT);
  const projectLabel = base.label || base.project;
  const segTotal = sumTokens(tokens);
  const hasCache = tokens.noCache === 0;
  const seg = (v: number): string => (segTotal > 0 ? `${(v / segTotal) * 100}%` : "0%");
  const isAll = range === "all";

  const tokenNotes: string[] = [tr("缓存读取占比 = cacheRead ÷ prompt，已计入提示 Token")];
  if (tokens.noCache > 0)
    tokenNotes.push(tr("{0} 条记录没有 cacheRead 字段，仅汇总有记录的部分", tokens.noCache));
  if (tokens.costN > 0 && tokens.costN < tokens.calls)
    tokenNotes.push(tr("costUSD 只覆盖 {0}/{1} 条，实际费用未含其余记录", tokens.costN, tokens.calls));
  if (tokens.estN > 0 && tokens.estN < tokens.calls)
    tokenNotes.push(tr("estimatedUSD 只覆盖 {0}/{1} 条", tokens.estN, tokens.calls));
  tokenNotes.push(tr("费用列：优先 costUSD，≈ 为 estimatedUSD 估算，— 为没有费用字段"));

  return (
    <div className="an-root">
      <div className="an-toolbar">
        <div className="an-range" role="group" aria-label={tr("时间范围")}>
          {RANGES.map((r) => (
            <button
              key={r.key}
              type="button"
              className={`an-chip${r.key === range ? " is-on" : ""}`}
              aria-pressed={r.key === range}
              onClick={() => setRange(r.key)}
            >
              {r.label}
            </button>
          ))}
        </div>
        <p className="an-anchor">
          {anchor > 0 ? tr("区间基准：数据最新时间 {0}", fmtDateTime(anchor)) : tr("数据中没有时间戳")}
        </p>
      </div>

      <div className="an-kpis">
        <Stat
          label={tr("发布事实")}
          value={fmtNum(facts.length)}
          sub={
            trend
              ? tr("{0} 至 {1}", fmtDate(trend.min), fmtDate(trend.max))
              : isAll
                ? tr("暂无发布记录")
                : tr("全量 {0} 条", fmtNum(base.facts.length))
          }
        />
        <Stat
          label={tr("发布身份")}
          value={fmtNum(members.length)}
          sub={tr("登记身份 {0} 位", fmtNum(base.names.size))}
        />
        <Stat
          label={tr("投递任务")}
          value={fmtNum(jobs.length)}
          sub={
            jobs.length > 0 ? tr("其中 {0} 条多次领取", fmtNum(delivery.retried)) : tr("暂无任务记录")
          }
        />
        <Stat
          label={tr("Token 总量")}
          value={tokens.calls > 0 ? fmtNum(segTotal) : tr("暂无")}
          sub={
            tokens.calls && !hasCache
              ? tr("缓存记录不完整")
              : tokens.calls > 0
                ? tr("缓存读取占 {0}", hasCache ? fmtPct(tokens.cacheRead, tokens.prompt) : "—")
                : tr("暂无用量记录")
          }
        />
      </div>

      <Panel
        title={tr("发布趋势")}
        note={trend ? tr("{0} · 共 {1} 条", GRAN_LABEL[trend.gran], fmtNum(facts.length)) : undefined}
      >
        {trend ? (
          <div className="an-gap">
            <BarChart items={trend.items} unit={tr("发布")} tone="clay" />
            <p className="an-foot">
              {tr("柱高为该区间发布的事实条数；没有柱子的区间表示这段时间没有发布。")}
            </p>
          </div>
        ) : (
          <Empty text={isAll ? tr("还没有发布记录") : tr("所选时间范围内没有发布记录")} />
        )}
      </Panel>

      <Panel
        title={tr("成员贡献")}
        note={members.length > 0 ? tr("{0} 位发布者", fmtNum(members.length)) : undefined}
      >
        {members.length === 0 ? (
          <Empty text={isAll ? tr("还没有发布记录") : tr("所选时间范围内没有发布记录")} />
        ) : (
          <>
            <div className="an-table-wrap">
              <table className="an-table">
                <thead>
                  <tr>
                    <th>{tr("成员")}</th>
                    <th className="an-num">{tr("发布数")}</th>
                    <th className="an-num">{tr("占比")}</th>
                    <th>{tr("类型分布")}</th>
                    <th className="an-num">{tr("最近发布")}</th>
                  </tr>
                </thead>
                <tbody>
                  {shownMembers.map((m) => (
                    <tr key={m.author}>
                      <td data-label={tr("成员")}>
                        <span className="an-member">
                          <span className="an-member-name">{m.name}</span>
                          {m.name !== m.author ? <span className="an-member-id">{m.author}</span> : null}
                        </span>
                      </td>
                      <td data-label={tr("发布数")} className="an-num">
                        {fmtNum(m.count)}
                      </td>
                      <td data-label={tr("占比")} className="an-num">
                        <span className="an-share">
                          <span className="an-share-track">
                            <span
                              className="an-share-fill"
                              style={{ width: `${(m.count / facts.length) * 100}%` }}
                            />
                          </span>
                          {fmtPct(m.count, facts.length)}
                        </span>
                      </td>
                      <td data-label={tr("类型分布")}>
                        <span className="an-tags">
                          {m.types.slice(0, 3).map((t) => (
                            <span key={t.type} className="an-tag">
                              {t.type} <i>{t.count}</i>
                            </span>
                          ))}
                          {m.types.length > 3 ? (
                            <span className="an-tag">+{m.types.length - 3}</span>
                          ) : null}
                        </span>
                      </td>
                      <td data-label={tr("最近发布")} className="an-num">
                        {fmtDateTime(m.latest)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td data-label={tr("合计")}>{tr("合计")}</td>
                    <td data-label={tr("发布数")} className="an-num">
                      {fmtNum(facts.length)}
                    </td>
                    <td data-label={tr("占比")} className="an-num">
                      100%
                    </td>
                    <td data-label={tr("类型分布")} />
                    <td data-label={tr("最近发布")} />
                  </tr>
                </tfoot>
              </table>
            </div>
            {members.length > MEMBER_LIMIT ? (
              <button type="button" className="an-more" onClick={() => setShowAll((v) => !v)}>
                {showAll ? tr("收起") : tr("展开全部 {0} 位", fmtNum(members.length))}
              </button>
            ) : null}
          </>
        )}
      </Panel>

      <Panel
        title={tr("投递状态 · 重试 · 耗时")}
        note={delivery.total > 0 ? tr("共 {0} 条任务", fmtNum(delivery.total)) : undefined}
      >
        {delivery.total === 0 ? (
          <Empty text={isAll ? tr("暂无任务记录") : tr("所选时间范围内没有任务记录")} />
        ) : (
          <div className="an-subgrid">
            <div className="an-sub">
              <h4 className="an-sub-title">{tr("状态分布")}</h4>
              <BarList items={delivery.states} total={delivery.total} tone="clay" />
            </div>

            <div className="an-sub">
              <h4 className="an-sub-title">{tr("重试")}</h4>
              <dl className="an-mini">
                <Mini label={tr("一次确认")} value={fmtNum(delivery.firstPass)} />
                <Mini label={tr("多次领取")} value={fmtNum(delivery.retried)} />
                <Mini label={tr("平均尝试")} value={tr("{0} 次", delivery.avgAttempt.toFixed(2))} />
                <Mini label={tr("最多尝试")} value={tr("{0} 次", fmtNum(delivery.maxAttempt))} />
              </dl>
              <BarList items={delivery.attempts} total={delivery.total} tone="sage" />
            </div>

            <div className="an-sub">
              <h4 className="an-sub-title">{tr("投递耗时（入队至确认）")}</h4>
              {delivery.durations.length > 0 ? (
                <>
                  <dl className="an-mini">
                    <Mini label={tr("样本")} value={tr("{0} 条记录", delivery.durations.length)} />
                    <Mini label={tr("中位")} value={fmtDuration(delivery.median)} />
                    <Mini label={tr("平均")} value={fmtDuration(delivery.mean)} />
                    <Mini label={tr("最短")} value={fmtDuration(delivery.durations[0] ?? 0)} />
                    <Mini
                      label={tr("最长")}
                      value={fmtDuration(delivery.durations[delivery.durations.length - 1] ?? 0)}
                    />
                  </dl>
                  <BarChart items={delivery.histogram} unit={tr("任务")} tone="sage" />
                </>
              ) : (
                <Empty text={tr("没有可计算耗时的任务（需要入队和确认记录）")} />
              )}
              {delivery.noDuration > 0 ? (
                <p className="an-foot">
                  {tr("{0} 条任务缺少有效的入队或确认时间，未计入耗时。", delivery.noDuration)}
                </p>
              ) : null}
            </div>

            <div className="an-sub">
              <h4 className="an-sub-title">{tr("执行者")}</h4>
              <BarList items={delivery.agents} total={delivery.total} tone="clay" />
            </div>
          </div>
        )}
      </Panel>

      <Panel
        title={tr("Token 与缓存 · 按模型")}
        note={projectLabel ? tr("项目：{0}", projectLabel) : undefined}
      >
        {tokens.calls === 0 ? (
          <Empty text={isAll ? tr("暂无用量记录") : tr("所选时间范围内没有用量记录")} />
        ) : (
          <div className="an-gap">
            <dl className="an-mini">
              <Mini label={tr("用量记录")} value={fmtNum(tokens.calls)} />
              <Mini label={tr("提示 token")} value={fmtNum(tokens.prompt)} />
              <Mini label={tr("补全 token")} value={fmtNum(tokens.completion)} />
              <Mini label={tr("缓存读取")} value={hasCache ? fmtNum(tokens.cacheRead) : "—"} />
              <Mini
                label={tr("缓存读取占比")}
                value={hasCache ? fmtPct(tokens.cacheRead, tokens.prompt) : "—"}
              />
              {tokens.costN > 0 ? <Mini label={tr("实际费用")} value={fmtUSD(tokens.cost)} /> : null}
              {tokens.estN > 0 ? <Mini label={tr("估算费用")} value={fmtUSD(tokens.est)} /> : null}
            </dl>

            <div
              className="an-stack"
              role="img"
              aria-label={tr("提示 {0}，补全 {1}", fmtNum(tokens.prompt), fmtNum(tokens.completion))}
            >
              <span
                className="an-stack-seg an-tone-clay"
                style={{ width: seg(Math.max(0, tokens.prompt - tokens.cacheRead)) }}
              />
              <span className="an-stack-seg an-tone-sage" style={{ width: seg(tokens.completion) }} />
              <span className="an-stack-seg an-tone-stone" style={{ width: seg(tokens.cacheRead) }} />
            </div>
            <div className="an-legend">
              <span className="an-legend-item">
                <span className="an-legend-dot an-tone-clay" />
                {hasCache ? tr("非缓存提示") : tr("提示")}{" "}
                {fmtNum(Math.max(0, tokens.prompt - tokens.cacheRead))}
              </span>
              <span className="an-legend-item">
                <span className="an-legend-dot an-tone-sage" />
                {tr("补全")} {fmtNum(tokens.completion)}
              </span>
              <span className="an-legend-item">
                <span className="an-legend-dot an-tone-stone" />
                {tr("缓存读取")} {hasCache ? fmtNum(tokens.cacheRead) : "—"}
              </span>
            </div>
            <p className="an-foot">{tokenNotes.join("；")}。</p>

            <div className="an-table-wrap">
              <table className="an-table">
                <thead>
                  <tr>
                    <th>{tr("模型")}</th>
                    <th className="an-num">{tr("用量记录")}</th>
                    <th className="an-num">{tr("提示")}</th>
                    <th className="an-num">{tr("补全")}</th>
                    <th className="an-num">{tr("缓存读取")}</th>
                    <th className="an-num">{tr("缓存占比")}</th>
                    <th className="an-num">{tr("费用")}</th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.models.map((m) => (
                    <tr key={m.model}>
                      <td data-label={tr("模型")}>{m.model}</td>
                      <td data-label={tr("用量记录")} className="an-num">
                        {fmtNum(m.calls)}
                      </td>
                      <td data-label={tr("提示")} className="an-num">
                        {fmtNum(m.prompt)}
                      </td>
                      <td data-label={tr("补全")} className="an-num">
                        {fmtNum(m.completion)}
                      </td>
                      <td data-label={tr("缓存读取")} className="an-num">
                        {hasCache ? fmtNum(m.cacheRead) : "—"}
                      </td>
                      <td data-label={tr("缓存占比")} className="an-num">
                        {hasCache ? fmtPct(m.cacheRead, m.prompt) : "—"}
                      </td>
                      <td data-label={tr("费用")} className="an-num">
                        {costCell(m)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td data-label={tr("合计")}>{tr("合计")}</td>
                    <td data-label={tr("用量记录")} className="an-num">
                      {fmtNum(tokens.calls)}
                    </td>
                    <td data-label={tr("提示")} className="an-num">
                      {fmtNum(tokens.prompt)}
                    </td>
                    <td data-label={tr("补全")} className="an-num">
                      {fmtNum(tokens.completion)}
                    </td>
                    <td data-label={tr("缓存读取")} className="an-num">
                      {hasCache ? fmtNum(tokens.cacheRead) : "—"}
                    </td>
                    <td data-label={tr("缓存占比")} className="an-num">
                      {hasCache ? fmtPct(tokens.cacheRead, tokens.prompt) : "—"}
                    </td>
                    <td data-label={tr("费用")} className="an-num">
                      {tokens.costN > 0
                        ? fmtUSD(tokens.cost)
                        : tokens.estN > 0
                          ? `≈ ${fmtUSD(tokens.est)}`
                          : "—"}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {tokens.sessions.length > 1 ? (
              <>
                <h4 className="an-sub-title">{tr("按会话")}</h4>
                <div className="an-table-wrap">
                  <table className="an-table">
                    <thead>
                      <tr>
                        <th>{tr("会话")}</th>
                        <th className="an-num">{tr("用量记录")}</th>
                        <th className="an-num">{tr("提示")}</th>
                        <th className="an-num">{tr("补全")}</th>
                        <th className="an-num">{tr("缓存读取")}</th>
                        <th className="an-num">{tr("合计")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tokens.sessions.map((s) => (
                        <tr key={s.session}>
                          <td data-label={tr("会话")}>{s.session}</td>
                          <td data-label={tr("用量记录")} className="an-num">
                            {fmtNum(s.calls)}
                          </td>
                          <td data-label={tr("提示")} className="an-num">
                            {fmtNum(s.prompt)}
                          </td>
                          <td data-label={tr("补全")} className="an-num">
                            {fmtNum(s.completion)}
                          </td>
                          <td data-label={tr("缓存读取")} className="an-num">
                            {hasCache ? fmtNum(s.cacheRead) : "—"}
                          </td>
                          <td data-label={tr("合计")} className="an-num">
                            {fmtNum(sumTokens(s))}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : null}
          </div>
        )}
      </Panel>
    </div>
  );
}
