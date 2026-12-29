import { tr, locale } from "./i18n";
import { useState } from "react";
import type { Fact } from "./types";
const fmt = (t: number, day: boolean) =>
  new Date(t).toLocaleString(
    locale,
    day ? { month: "numeric", day: "numeric" } : { hour: "2-digit", minute: "2-digit", hour12: false },
  );
export function Trend({ facts }: { facts: Fact[] }) {
  const [kind, set] = useState("all"),
    [hover, H] = useState<number>();
  const start = facts[0].createdAt,
    end = facts.at(-1)!.createdAt,
    span = end - start;
  const step =
    [60000, 300000, 900000, 3600000, 21600000, 86400000].find((x) => span / x <= 18) ??
    Math.ceil(span / 18);
  const base = Math.floor(start / step) * step;
  const values: number[] = Array(Math.max(2, 1 + Math.floor((end - base) / step))).fill(0);
  for (const f of facts)
    if (kind === "all" || f.parents.length) values[Math.floor((f.createdAt - base) / step)]++;
  const max = Math.max(4, Math.ceil(Math.max(...values) / 4) * 4);
  const X = (i: number) => (100 * i) / (values.length - 1),
    Y = (v: number) => 100 - (100 * v) / max;
  const line = values.reduce(
    (s, v, i) =>
      i
        ? s +
          " C" +
          (X(i) + X(i - 1)) / 2 +
          " " +
          Y(values[i - 1]) +
          " " +
          (X(i) + X(i - 1)) / 2 +
          " " +
          Y(v) +
          " " +
          X(i) +
          " " +
          Y(v)
        : "M0 " + Y(v),
    "",
  );
  return (
    <section className="panel trend">
      <div className="row">
        <h2>{tr("白板动态")}</h2>
        <select aria-label={tr("动态类型")} value={kind} onChange={(e) => set(e.target.value)}>
          <option value="all">{tr("全部发布")}</option>
          <option value="replies">{tr("仅看回复")}</option>
        </select>
      </div>
      <div className="plot" onMouseLeave={() => H(undefined)}>
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="gridline" style={{ top: i * 25 + "%" }}>
            <span>{max - (i * max) / 4}</span>
          </div>
        ))}
        <svg
          width="100%"
          height="100%"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          style={{ position: "absolute" }}
        >
          <defs>
            <linearGradient id="wash" x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="#dc815d" stopOpacity=".34" />
              <stop offset="100%" stopColor="#dc815d" stopOpacity=".03" />
            </linearGradient>
          </defs>
          <path d={line + " L100 100 H0 Z"} fill="url(#wash)" />
          <path
            d={line}
            stroke="var(--accent)"
            strokeWidth="2.4"
            vectorEffect="non-scaling-stroke"
            fill="none"
          />
        </svg>
        {values.map((v, i) => (
          <div
            key={i}
            className="point"
            tabIndex={0}
            onFocus={() => H(i)}
            onBlur={() => H(undefined)}
            onMouseEnter={() => H(i)}
            onClick={() => H(i)}
            style={{ width: Math.min(28, 100 / (values.length - 1)) + "%", left: X(i) + "%" }}
          >
            <i style={{ top: Y(v) + "%" }} />
            {hover === i && (
              <b
                style={{
                  top: Y(v) + "%",
                  left: i === 0 ? "90%" : i === values.length - 1 ? "10%" : "50%",
                }}
              >
                {fmt(base + i * step, step >= 86400000)} · {tr("{0} 条", v)}
              </b>
            )}
            {i % Math.ceil(values.length / 6) === 0 && (
              <small>{fmt(base + i * step, step >= 86400000)}</small>
            )}
          </div>
        ))}
      </div>
      <div className="legend">
        <i />
        {kind === "all" ? tr("白板条目") : tr("回复条目")} ·{" "}
        {step >= 86400000
          ? tr("每 {0} 天", Math.ceil(step / 86400000))
          : tr("每 {0} 分钟", step / 60000)}
      </div>
    </section>
  );
}
