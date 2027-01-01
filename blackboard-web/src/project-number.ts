/**
 * Mirror of canonicalProjectNumber in mvp/src/identity.ts (the server implementation).
 * blackboard-web cannot import mvp/src/identity.ts in the browser bundle (it pulls in bun:sqlite),
 * so this copy is kept identical and a parity test compares both on the same inputs.
 * Returns null when the input is not a valid project number.
 */
export function canonicalProjectNumber(text: string): string | null {
  if (typeof text !== "string") return null;
  const raw = text.trim();
  const m = /^[PpＰｐ]([0-9０-９]+)$/u.exec(raw);
  if (!m) return null;
  const digits = m[1].replace(/[０-９]/gu, (d) => String(d.charCodeAt(0) - 0xff10));
  if (digits.length < 4) return null;
  const stripped = digits.replace(/^0+/, "");
  return "P" + stripped.padStart(4, "0");
}

/** Client-side gate for the new-project form: number must canonicalize and topic must be non-empty. */
export function canSubmitNewProject(topic: string, projectNumber: string): boolean {
  return topic.trim().length > 0 && canonicalProjectNumber(projectNumber) !== null;
}
