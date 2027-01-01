import { useEffect, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { tr } from "./i18n";
import { createProject, type CreatedProject, type ExistingProject, type FetchFailure } from "./api";
import { canSubmitNewProject, canonicalProjectNumber } from "./project-number";
import { createSubmitGate } from "./submit-gate";

type SubmitFeedback =
  | { kind: "duplicate"; project: CreatedProject }
  | { kind: "conflict"; existing: ExistingProject | null }
  | { kind: "invalid"; message: string | null }
  | { kind: "forbidden" }
  | { kind: "csrf_rejected" }
  | { kind: "error" };

export function NewProjectDialog({
  csrfToken,
  boards = [],
  onClose,
  onCreated,
  onAuthFailure,
}: {
  csrfToken: string;
  /** Boards the signed-in member can see. More than one requires an explicit choice. */
  boards?: { id: string; label: string }[];
  onClose: () => void;
  /** Called only when a new project was created (created:true); the parent closes the dialog, shows a toast and refreshes. */
  onCreated?: (project: CreatedProject) => void;
  onAuthFailure: (failure: FetchFailure) => void;
}) {
  const [topic, setTopic] = useState("");
  const [projectNumber, setProjectNumber] = useState("");
  const [board, setBoard] = useState("");
  const mustChooseBoard = boards.length > 1;
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<SubmitFeedback | null>(null);
  // Disables submit synchronously from the first click until the request returns.
  const gate = useRef(createSubmitGate()).current;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const trimmedTopic = topic.trim();
  const topicHint =
    topic.length > 0 && (trimmedTopic.length === 0 || trimmedTopic.length > 40 || trimmedTopic.includes("#"));
  const numberEntered = projectNumber.trim().length > 0;
  const canonical = canonicalProjectNumber(projectNumber);
  const numberInvalid = numberEntered && canonical === null;
  const numberChanged = canonical !== null && canonical !== projectNumber;
  const canSubmit =
    canSubmitNewProject(topic, projectNumber) && !topicHint && (!mustChooseBoard || board !== "");

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit || submitting || gate.busy) return;
    setSubmitting(true);
    setFeedback(null);
    const result = await gate.run(() => createProject(
      { topic, projectNumber, ...(mustChooseBoard && board ? { board } : {}) },
      csrfToken,
    ));
    setSubmitting(false);
    if (result === undefined) return;
    if (result.ok) {
      if (result.created) {
        onCreated?.(result.project);
        onClose();
      } else {
        setFeedback({ kind: "duplicate", project: result.project });
      }
      return;
    }
    switch (result.kind) {
      case "conflict":
        setFeedback({ kind: "conflict", existing: result.existing });
        break;
      case "invalid_project":
        setFeedback({ kind: "invalid", message: result.message });
        break;
      case "forbidden":
        setFeedback({ kind: "forbidden" });
        break;
      case "csrf_rejected":
        setFeedback({ kind: "csrf_rejected" });
        break;
      case "unauthenticated":
        onAuthFailure({ kind: "unauthenticated", loginUrl: result.loginUrl });
        break;
      case "disabled":
        onAuthFailure({ kind: "disabled" });
        break;
      default:
        setFeedback({ kind: "error" });
        break;
    }
  }

  return (
    <div className="shade dialog-shade" onClick={onClose}>
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-project-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-head">
          <h2 id="new-project-title">{tr("发布新项目")}</h2>
          <button type="button" className="icon" aria-label={tr("关闭")} onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <form className="dialog-form" onSubmit={handleSubmit}>
          {mustChooseBoard && (
            <div className="settings-field">
              <label htmlFor="new-project-board">{tr("目标白板")}</label>
              <select
                id="new-project-board"
                value={board}
                onChange={(e) => setBoard(e.target.value)}
              >
                <option value="">{tr("请选择目标白板")}</option>
                {boards.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.label}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="settings-field">
            <label htmlFor="new-project-topic">{tr("项目主题")}</label>
            <input
              id="new-project-topic"
              type="text"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
            />
            {topicHint && <p className="field-hint">{tr("提示：主题需为 1–40 个字符且不含 #。")}</p>}
          </div>
          <div className="settings-field">
            <label htmlFor="new-project-number">{tr("项目编号")}</label>
            <input
              id="new-project-number"
              type="text"
              placeholder={tr("例如：P0001")}
              value={projectNumber}
              aria-invalid={numberInvalid || undefined}
              onChange={(e) => setProjectNumber(e.target.value)}
            />
            <p className="field-hint">
              {tr("提示：P 加至少 4 位数字，例如 P0001；小写 p 和多余的前导零会自动规范化")}
            </p>
            {canonical !== null && (
              <p
                className={"number-canonical" + (numberChanged ? " changed" : "")}
                data-changed={numberChanged ? "true" : "false"}
                aria-live="polite"
              >
                {tr("将登记为：{0}", canonical)}
              </p>
            )}
            {numberInvalid && (
              <p className="field-hint number-invalid" role="alert">
                {tr("编号格式不对：须为 P 加至少 4 位数字（仅 ASCII 或全角数字），例如 P0001。")}
              </p>
            )}
          </div>

          {feedback && (
            <div
              className={"dialog-feedback " + (feedback.kind === "duplicate" ? "ok" : "err")}
              role="status"
            >
              {feedback.kind === "duplicate" && (
                <>
                  <strong>{tr("该项目已存在")}</strong>
                  <span>{tr("项目 {0} · {1}", feedback.project.projectNumber, feedback.project.topic)}</span>
                </>
              )}
              {feedback.kind === "conflict" && (
                <>
                  <strong>{tr("编号冲突")}</strong>
                  {feedback.existing && (
                    <span>
                      {tr("已有项目：{0} · {1}", feedback.existing.projectNumber, feedback.existing.topic)}
                    </span>
                  )}
                </>
              )}
              {feedback.kind === "invalid" && (
                <span>{feedback.message || tr("提交失败，请稍后重试。")}</span>
              )}
              {feedback.kind === "forbidden" && <span>{tr("无权限发布新项目。")}</span>}
              {feedback.kind === "csrf_rejected" && <span>{tr("安全校验失败，请刷新页面后重试。")}</span>}
              {feedback.kind === "error" && <span>{tr("提交失败，请稍后重试。")}</span>}
            </div>
          )}

          <div className="dialog-actions">
            <button type="button" className="btn-secondary" onClick={onClose}>
              {tr("取消")}
            </button>
            <button type="submit" className="btn-primary" disabled={submitting || !canSubmit}>
              {submitting ? tr("提交中…") : tr("提交")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
