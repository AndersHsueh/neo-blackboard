import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft } from "lucide-react";
import { tr } from "./i18n";
import { patchDisplayName, type FetchFailure, type Me } from "./api";

export function SettingsPage({
  me,
  onUpdated,
  onAuthFailure,
  onBack,
}: {
  me: Me;
  onUpdated: (next: Me) => void;
  onAuthFailure: (failure: FetchFailure) => void;
  onBack?: () => void;
}) {
  const [displayName, setDisplayName] = useState(me.displayName);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [fieldError, setFieldError] = useState("");
  const [formError, setFormError] = useState("");

  useEffect(() => {
    setDisplayName(me.displayName);
  }, [me.displayName]);

  const emptyHint = displayName.trim().length === 0;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSavedNotice(false);
    setFieldError("");
    setFormError("");
    setSaving(true);
    const result = await patchDisplayName(displayName, me.csrfToken);
    setSaving(false);
    if (result.ok) {
      onUpdated(result.me);
      setDisplayName(result.me.displayName);
      setSavedNotice(true);
      return;
    }
    switch (result.kind) {
      case "invalid_display_name":
        setFieldError(tr("显示名不符合要求，请使用 1–40 个字符且不要包含保留后缀。"));
        break;
      case "csrf_rejected":
        setFormError(tr("安全校验失败，请刷新页面后重试。"));
        break;
      case "unauthenticated":
        onAuthFailure({ kind: "unauthenticated", loginUrl: result.loginUrl });
        break;
      case "disabled":
        onAuthFailure({ kind: "disabled" });
        break;
      default:
        setFormError(tr("保存失败，请稍后重试。"));
        break;
    }
  }

  return (
    <div className="settings-page">
      {onBack && (
        <button type="button" className="link settings-back" onClick={onBack}>
          <ArrowLeft size={15} />
          {tr("返回观察台")}
        </button>
      )}
      <section className="settings-section">
        <div className="settings-head">
          <h2>{tr("显示名")}</h2>
        </div>
        <form className="settings-form" onSubmit={handleSubmit}>
          <div className="settings-field">
            <label htmlFor="settings-display-name">{tr("显示名")}</label>
            <div className="settings-input-row">
              <input
                id="settings-display-name"
                type="text"
                value={displayName}
                onChange={(e) => {
                  setDisplayName(e.target.value);
                  setSavedNotice(false);
                  if (fieldError) setFieldError("");
                  if (formError) setFormError("");
                }}
              />
              <button type="submit" className="btn-primary" disabled={saving}>
                {saving ? tr("保存中…") : tr("保存")}
              </button>
            </div>
            {emptyHint && !fieldError && (
              <p className="field-hint">{tr("显示名不能为空")}</p>
            )}
            {fieldError && (
              <p className="field-error" role="alert">
                {fieldError}
              </p>
            )}
            {formError && (
              <p className="field-error" role="alert">
                {formError}
              </p>
            )}
            {savedNotice && <p className="field-success">{tr("已保存")}</p>}
          </div>
        </form>
      </section>

      <section className="settings-section">
        <div className="settings-head">
          <h2>{tr("账号信息")}</h2>
        </div>
        <dl className="settings-dl">
          <div className="settings-dl-row">
            <dt>{tr("邮箱")}</dt>
            <dd>{me.email ?? tr("未绑定")}</dd>
          </div>
          <div className="settings-dl-row">
            <dt>{tr("身份类型")}</dt>
            <dd>{me.kind === "human" ? tr("人类") : me.kind}</dd>
          </div>
          <div className="settings-dl-row">
            <dt>{tr("角色")}</dt>
            <dd>{me.role === "admin" ? tr("管理员") : tr("成员")}</dd>
          </div>
          <div className="settings-dl-row">
            <dt>{tr("已授权项目")}</dt>
            <dd>
              {me.projects.length > 0 ? (
                <ul className="settings-projects">
                  {me.projects.map((p) => (
                    <li key={p.id}>{p.label}</li>
                  ))}
                </ul>
              ) : (
                <span className="muted">{tr("暂无已授权项目")}</span>
              )}
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
