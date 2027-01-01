import { useEffect, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { tr } from "./i18n";
import { createProject, type CreatedProject, type ExistingProject, type FetchFailure } from "./api";

type SubmitFeedback =
  | { kind: "created"; project: CreatedProject }
  | { kind: "duplicate"; project: CreatedProject }
  | { kind: "conflict"; existing: ExistingProject | null }
  | { kind: "invalid"; message: string | null }
  | { kind: "forbidden" }
  | { kind: "csrf_rejected" }
  | { kind: "error" };

export function NewProjectDialog({
  csrfToken,
  onClose,
  onCreated,
  onAuthFailure,
}: {
  csrfToken: string;
  onClose: () => void;
  onCreated?: (project: CreatedProject) => void;
  onAuthFailure: (failure: FetchFailure) => void;
}) {
  const [topic, setTopic] = useState("");
  const [projectNumber, setProjectNumber] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<SubmitFeedback | null>(null);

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
  const numberHint = projectNumber.length > 0 && !/^P\d{4}$/.test(projectNumber.trim());

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    const result = await createProject({ topic, projectNumber }, csrfToken);
    setSubmitting(false);
    if (result.ok) {
      if (result.created) {
        setFeedback({ kind: "created", project: result.project });
        onCreated?.(result.project);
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
              onChange={(e) => setProjectNumber(e.target.value)}
            />
            {numberHint && <p className="field-hint">{tr("提示：编号格式为 P 加 4 位数字（如 P0001）。")}</p>}
          </div>

          {feedback && (
            <div
              className={
                "dialog-feedback " +
                (feedback.kind === "created" || feedback.kind === "duplicate" ? "ok" : "err")
              }
              role="status"
            >
              {feedback.kind === "created" && (
                <>
                  <strong>{tr("已创建")}</strong>
                  <span>{tr("项目 {0} · {1}", feedback.project.projectNumber, feedback.project.topic)}</span>
                </>
              )}
              {feedback.kind === "duplicate" && (
                <>
                  <strong>{tr("已存在，返回已有项目")}</strong>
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
            <button type="submit" className="btn-primary" disabled={submitting}>
              {submitting ? tr("提交中…") : tr("提交")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
