import { tr, locale } from "./i18n";
import { useState } from "react";
import type { Data, Fact } from "./types";
const date = (t: number) => new Date(t).toLocaleString(locale, { hour12: false });
export default function Workflow({ data, open }: { data: Data; open: (f: Fact) => void }) {
  const labels: Record<string, string> = {
    ACTIVE: tr("进行中"),
    SUCCEEDED: tr("已通过"),
    BUDGET_EXHAUSTED: tr("超出预算"),
    CANCELLED: tr("已取消"),
    BLOCKED: tr("已阻塞"),
    FAILED: tr("失败"),
    OPEN: tr("待认领"),
    CLAIMED: tr("已认领"),
    WORKING: tr("执行中"),
    SUBMITTED: tr("待验收"),
    REJECTED: tr("已退回"),
    ACCEPTED: tr("验收通过"),
    ready: tr("待领取"),
    running: tr("已领取"),
    done: tr("已确认"),
    dead: tr("死信"),
    cancelled: tr("已取消"),
  };
  const [id, set] = useState(""),
    [q, Q] = useState(""),
    [graph, G] = useState(false);
  const name = (s: string) => {
    const found = data.agents.find((a) => a.agent === s);
    return found ? (found.displayLabel ?? found.name) : s;
  };
  const groups = new Map<string, Fact[]>();
  for (const f of data.facts) {
    if (!groups.has(f.workflow)) groups.set(f.workflow, []);
    groups.get(f.workflow)!.push(f);
  }
  const flows = [...groups]
    .filter(
      ([k, list]) =>
        !q ||
        k.includes(q) ||
        list.some((f) =>
          [name(f.author), f.summary, f.type].join(" ").toLowerCase().includes(q.toLowerCase()),
        ),
    )
    .sort((a, b) => b[1].at(-1)!.createdAt - a[1].at(-1)!.createdAt);
  const current = flows.find(([k]) => k === id) ?? flows[0];
  const list = current?.[1] ?? [];
  const jobs = data.jobs.filter((j) => j.workflow === current?.[0]);
  const counts: number[] = [],
    positions = new Map<string, { x: number; y: number; depth: number }>();
  for (const f of list) {
    const depth = Math.max(0, ...f.parents.map((p) => (positions.get(p)?.depth ?? -1) + 1));
    const y = counts[depth] ?? 0;
    positions.set(f.id, { x: depth * 240, y: y * 116, depth });
    counts[depth] = y + 1;
  }
  const waits = data.rules.flatMap((rule) => {
    if (rule.all.length < 2) return [];
    const slots = data.arrivals.filter((a) => a.rule === rule.id);
    return Array.from(new Set(slots.map((a) => a.workflow))).flatMap((workflow) => {
      const missing = rule.all.filter(
        (_, i) => !slots.some((a) => a.workflow === workflow && a.slot === i),
      );
      return missing.length ? [{ rule, workflow, missing }] : [];
    });
  });
  return (
    <>
      {data.goals.map((g) => (
        <section className="panel" key={g.id}>
          <div className="row">
            <h2>{g.id}</h2>
            <span className={"badge " + (g.state === "SUCCEEDED" ? "green" : "")}>
              {labels[g.state]}
            </span>
          </div>
          <p>{g.objective}</p>
          <p className="sub">
            {tr("最近进展")} {date(g.progressAt)}　{tr("截止")} {date(g.deadline)}
          </p>
          {g.block && (
            <p>
              {tr("阻塞原因")}　{g.block.reason}
            </p>
          )}
          {g.tasks.map((t) => (
            <details key={t.id}>
              <summary>
                {t.id}　{labels[t.state]}　{t.submission && name(t.submission.author)}
              </summary>
              <p>{t.description}</p>
              {t.lease && (
                <p>
                  {tr("持有人")} {name(t.lease.owner)}　{tr("租约截止")} {date(t.lease.expires)}
                </p>
              )}
              {t.review && (
                <p>
                  {tr("评审人")} {name(t.review.actor)}　{t.review.evidence} {t.review.verification}
                </p>
              )}
              {t.submission && (
                <details>
                  <summary>
                    {tr("交付物 ·")} {t.submission.version}
                  </summary>
                  <pre>{t.submission.artifact}</pre>
                </details>
              )}
            </details>
          ))}
          {g.result && (
            <div className="result">
              <strong>
                {tr("终验 ·")} {name(g.result.actor)}
              </strong>
              <p>{g.result.evidence}</p>
              {g.result.verification}
            </div>
          )}
        </section>
      ))}
      {waits.length > 0 && (
        <section className="panel">
          <h2>{tr("依赖未齐")}</h2>
          {waits.map(({ rule, workflow, missing }) => (
            <button
              className="stat"
              key={rule.id + workflow}
              onClick={() => {
                Q("");
                set(workflow);
              }}
            >
              {tr(
                "{0} 等待 {1}",
                name(rule.agent),
                missing.map((m) => name(m.from || "") + " · " + m.type).join(", "),
              )}
              　{workflow.slice(0, 8)}
            </button>
          ))}
        </section>
      )}
      <section className="panel">
        <div className="row">
          <h2>
            {tr("工作流 ·")} {flows.length}
          </h2>
          <button className="border" onClick={() => G(!graph)}>
            {graph ? tr("时间线") : tr("因果关系图")}
          </button>
        </div>
        <div className="wf-filter">
          <input
            value={q}
            onChange={(e) => Q(e.target.value)}
            placeholder={tr("搜索工作流、作者或内容")}
          />
          <select
            aria-label={tr("选择工作流")}
            value={current?.[0] ?? ""}
            onChange={(e) => set(e.target.value)}
          >
            {flows.map(([k, v]) => (
              <option value={k} key={k}>
                {tr("{0} 条", v.length)} · {k.slice(0, 8)} · {v[0].summary.slice(0, 52)}
              </option>
            ))}
          </select>
        </div>
        {current ? (
          <>
            <p className="sub">
              {current[0]}　
              {tr(
                "{0} 项投递，已确认 {1} 项",
                jobs.length,
                jobs.filter((j) => j.state === "done").length,
              )}
            </p>
            {graph ? (
              <div style={{ overflow: "auto" }}>
                <div
                  style={{
                    position: "relative",
                    width: counts.length * 240,
                    height: Math.max(...counts) * 116,
                  }}
                >
                  <svg width="100%" height="100%" aria-label={tr("上游到下游")}>
                    <defs>
                      <marker id="end" markerWidth="6" markerHeight="6" refX="6" refY="3" orient="auto">
                        <path fill="var(--accent)" d="M0 0L6 3 0 6Z" />
                      </marker>
                    </defs>
                    {list.flatMap((f) =>
                      f.parents.map((p) => {
                        const from = positions.get(p),
                          to = positions.get(f.id)!;
                        if (!from) return null;
                        const x = from.x + 194,
                          y = from.y + 46;
                        return (
                          <path
                            key={p + f.id}
                            fill="none"
                            stroke="var(--accent)"
                            strokeWidth="1.6"
                            markerEnd="url(#end)"
                            d={`M${x} ${y}C${x + 23} ${y} ${to.x - 23} ${to.y + 46} ${to.x} ${to.y + 46}`}
                          />
                        );
                      }),
                    )}
                  </svg>
                  {list.map((f) => {
                    const a = positions.get(f.id)!;
                    return (
                      <button
                        key={f.id}
                        className="node"
                        style={{ top: a.y, left: a.x }}
                        onClick={() => open(f)}
                      >
                        <strong>{name(f.author)}</strong>
                        <br />
                        {f.summary.slice(0, 32)}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              list.map((f) => (
                <div className="event" key={f.id}>
                  <button onClick={() => open(f)}>
                    <b>{name(f.author)}</b>　<time>{date(f.createdAt)}</time>
                    <p>
                      {f.summary.slice(0, 185)}
                      {f.summary.length > 185 ? "…" : ""}
                    </p>
                  </button>
                  {jobs
                    .filter((j) => j.inputs.includes(f.id))
                    .map((j) => (
                      <span className="tag" key={j.id}>
                        {name(j.agent)} ·{" "}
                        {j.state === "running" && j.expires && j.expires < Date.now()
                          ? tr("租约已过期")
                          : labels[j.state]}{" "}
                        {j.reason}
                      </span>
                    ))}
                </div>
              ))
            )}
          </>
        ) : (
          <center>{tr("暂无匹配的工作流")}</center>
        )}
      </section>
    </>
  );
}
