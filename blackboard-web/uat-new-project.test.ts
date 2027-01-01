import { expect, test } from "bun:test";
import { canonicalProjectNumber as clientCanonical, canSubmitNewProject } from "./src/project-number";
import { canonicalProjectNumber as serverCanonical } from "../mvp/src/identity";

test("canonical preview: P00001 -> P0001, p00009 -> P0009, P12345 stays P12345", () => {
  expect(clientCanonical("P00001")).toBe("P0001");
  expect(clientCanonical("p00009")).toBe("P0009");
  expect(clientCanonical("P12345")).toBe("P12345");
  expect(clientCanonical("P0001")).toBe("P0001");
  expect(clientCanonical("Ｐ０００９")).toBe("P0009");
  expect(clientCanonical("  p0001 ")).toBe("P0001");
});

test("canonical preview: client mirror matches server canonicalProjectNumber on the same inputs", () => {
  const inputs = [
    "P0001", "p0001", "P00001", "p00009", "P12345", "P0000", "P00000", "P99999", "P001", "P1",
    "Ｐ０００１", "ｐ００００９", "P００01", " P0001 ", "P0001x", "X0001", "P", "", "P-0001",
    "P00 01", "PP0001", "P0001.0", "P¹²³⁴", "Ｐ00001", "p000000123", "P10000",
  ];
  for (const input of inputs) {
    expect({ input, out: clientCanonical(input) }).toEqual({ input, out: serverCanonical(input) });
  }
});

test("canonical preview: invalid numbers cannot be submitted", () => {
  for (const bad of ["", "P001", "abc", "P12a4", "1234", "P¹²³⁴", "P-0001"]) {
    expect(canSubmitNewProject("主题", bad)).toBe(false);
  }
  expect(canSubmitNewProject("", "P0001")).toBe(false);
  expect(canSubmitNewProject("主题", "p00009")).toBe(true);
  expect(canSubmitNewProject("主题", "P00001")).toBe(true);
});

test("new project dialog: invalid input disables submit; preview line shown and highlighted when normalized", async () => {
  const src = await Bun.file(new URL("./src/NewProjectDialog.tsx", import.meta.url)).text();
  expect(src).toContain("disabled={submitting || !canSubmit}");
  expect(src).toContain("if (!canSubmit || submitting || gate.busy) return;");
  expect(src).toContain('tr("将登记为：{0}", canonical)');
  expect(src).toContain('"number-canonical" + (numberChanged ? " changed" : "")');
  const css = await Bun.file(new URL("./src/style.css", import.meta.url)).text();
  expect(css).toMatch(/\.number-canonical\.changed \{[^}]*color: #b3261e/);
});

test("new project dialog: created closes the dialog, duplicate and 409 keep it open", async () => {
  const src = await Bun.file(new URL("./src/NewProjectDialog.tsx", import.meta.url)).text();
  const createdBranch = src.slice(src.indexOf("if (result.created) {"), src.indexOf("} else {", src.indexOf("if (result.created) {")));
  expect(createdBranch).toContain("onClose();");
  const duplicateBranch = src.slice(src.indexOf("} else {", src.indexOf("if (result.created) {")), src.indexOf("return;", src.indexOf("} else {", src.indexOf("if (result.created) {"))));
  expect(duplicateBranch).toContain('setFeedback({ kind: "duplicate", project: result.project })');
  expect(duplicateBranch).not.toContain("onClose");
  expect(src).toContain('<strong>{tr("该项目已存在")}</strong>');
  const conflictBranch = src.slice(src.indexOf('case "conflict":'), src.indexOf('case "invalid_project":'));
  expect(conflictBranch).not.toContain("onClose");
  const main = await Bun.file(new URL("./src/main.tsx", import.meta.url)).text();
  expect(main).toContain('setToast(tr("已创建 {0} · {1}（已登记到当前白板）", project.projectNumber, project.topic));');
  expect(main).toContain("window.setTimeout(() => setToast(\"\"), 3000)");
  expect(main).toContain("setReload((n) => n + 1);");
});

test("new project dialog: double-click sends only one request until the first returns", async () => {
  const { createSubmitGate } = await import("./src/submit-gate");
  const gate = createSubmitGate();
  let calls = 0;
  let release!: () => void;
  const request = () =>
    new Promise<string>((resolve) => {
      calls++;
      release = () => resolve("ok");
    });
  const first = gate.run(request);
  const second = gate.run(request);
  const third = gate.run(request);
  expect(gate.busy).toBe(true);
  expect(calls).toBe(1);
  expect(await second).toBeUndefined();
  expect(await third).toBeUndefined();
  release();
  expect(await first).toBe("ok");
  expect(gate.busy).toBe(false);
  const again = gate.run(request);
  expect(calls).toBe(2);
  release();
  expect(await again).toBe("ok");
  const src = await Bun.file(new URL("./src/NewProjectDialog.tsx", import.meta.url)).text();
  expect(src).toContain("gate.run(() => createProject(");
  expect(src).toContain("disabled={submitting || !canSubmit}");
});

test("new project toast says the project is registered on the current board", async () => {
  const main = await Bun.file(new URL("./src/main.tsx", import.meta.url)).text();
  expect(main).toContain("已创建 {0} · {1}（已登记到当前白板）");
  const messages = await Bun.file(new URL("./src/messages.ts", import.meta.url)).text();
  expect(messages).toContain("已创建 {0} · {1}（已登记到当前白板）");
  expect(messages).not.toContain('"已创建 {0} · {1}": [');
});
