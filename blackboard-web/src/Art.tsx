export function Mark() {
  return (
    <svg width="35" height="35" viewBox="0 0 40 40" fill="#c76845" aria-hidden>
      {Array.from({ length: 13 }, (_, i) => (
        <path
          key={i}
          transform={"rotate(" + (i * 360) / 13 + " 20 20)"}
          d={"M18 21L" + (17 + (i % 3)) + " " + (1 + (i % 4)) + "l4 -1L21 21Z"}
        />
      ))}
    </svg>
  );
}
export function Art({ i }: { i: number }) {
  const c = ["#e6a383", "#a1b59b", "#d3ac64", "#b5accc"][i];
  return (
    <svg
      aria-hidden
      style={{ color: "var(--ink)" }}
      viewBox="0 0 90 76"
      width="80"
      height="68"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <g transform="rotate(-6 45 38)">
        {i === 0 ? (
          <>
            <path fill={c} d="M17 19L60 12L70 56L24 65Z" />
            <path fill="var(--paper)" d="M26 11L68 15L65 62L21 58Z" />
            <path d="M33 22l24 2M32 29l27 2M31 36l20 1M31 43l13 1" />
            <path fill={c} d="M45 57l3-10 25-23 6 7-26 23z" />
            <path d="M45 57l3-10 5 7zM69 28l6 6M50 49l21-19M12 12l6 4M21 6l2 6M8 22h7" />
          </>
        ) : i === 1 ? (
          <>
            <path fill={c} d="M41 32Q57 18 72 29T70 56L73 65L60 59Q35 61 35 46Z" />
            <path fill="var(--paper)" d="M24 47Q6 42 14 25Q20 9 44 12Q66 15 61 32Q56 49 34 48L20 56Z" />
            <path d="M64 13l4-7M69 17l8-4M71 21h9M55 49l-4 5M63 45l-7 10M69 44l-8 11M71 49l-5 6" />
            {[26, 36, 46].map((x) => (
              <circle key={x} cx={x} cy="30" r="1.7" fill="currentColor" />
            ))}
          </>
        ) : i === 2 ? (
          <>
            <path fill={c} d="M16 55Q17 34 32 35Q49 34 51 56Q33 61 16 55Z" />
            <circle cx="32" cy="24" r="10" fill={c} />
            <path fill="var(--paper)" d="M40 62Q41 39 55 39Q70 39 73 62Q56 66 40 62Z" />
            <circle cx="55" cy="28" r="10" fill="var(--paper)" />
            <path d="M22 54l7-9M27 55l6-8M32 55l5-7M37 55l3-4M14 31l-6-2M17 22l-6-5M68 18l6-6M72 24l8-2M45 12l1-6" />
          </>
        ) : (
          <>
            {[48, 35, 22].map((y, k) => (
              <g key={y} transform={"translate(" + (k === 1 ? 5 : 0) + " " + y + ")"}>
                <path fill={k === 1 ? c : "var(--paper)"} d="M17 0V9C19 22 65 22 67 9V0" />
                <ellipse cx="42" rx="25" ry="9" fill={k === 2 ? c : "var(--paper)"} />
                <path d="M23 6v7m5-5v7m5-6v7m6-6v7m6-7v7" />
              </g>
            ))}
            <path d="M42 17l3 4 8 1-8 2-4 3-3-4-7-1 8-2zM71 9l2 7 6 2-6 1-2 7-2-7-5-2 5-1zM14 35H7m8 6-6 3" />
          </>
        )}
      </g>
    </svg>
  );
}
const hues = ["#e4a181", "#acc0ac", "#abc0d1", "#ddbb76", "#c1b6d4"];
/**
 * Avatar for a board member: uses the server-provided identity avatarUrl when present
 * (human members with an identity store), otherwise the generated default icon.
 */
export function MemberAvatar({ index, src }: { index: number; src?: string }) {
  if (src) {
    return <img aria-hidden className="avatar avatar-img" src={src} alt="" />;
  }
  return <Avatar index={index} />;
}

export function Avatar({ index }: { index: number }) {
  const n = Math.abs(index) % 5;
  return (
    <svg
      aria-hidden
      className="avatar"
      viewBox="0 0 36 36"
      stroke="#342e28"
      strokeWidth="1.35"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="18" cy="18" r="18" fill={hues[n]} stroke="none" />
      {[
        <path d="M10 25l2-15 14 1-2 15zM15 15l7 1m-8 4h6" />,
        <path d="M18 7l-6 9h3l-6 7h18l-6-7h3zM18 13v15m0-8 4-3m-4 6-4-4" />,
        <path d="M17 27Q16 15 11 10M21 27q-1-11 4-17M12 25l-3-7m10 6 1-16M15 16Q9 15 11 9q4 2 4 7m6 1q0-7 5-8-1 6-5 8" />,
        <path d="M6 20l8-10 8 10m-3-4 4-5 7 9M11 15l3 1 2-2M8 22q4-2 8 0t9 0M12 26q3-2 7 0t7-1" />,
        <path d="M11 26l13-16M15 22Q4 13 15 9q5 5 0 13Zm1-1q10-13 12-4-1 9-12 4Zm-4-8 3 8 9-3" />,
      ].map((v, i) => (i === n ? <g key={i}>{v}</g> : null))}
    </svg>
  );
}
