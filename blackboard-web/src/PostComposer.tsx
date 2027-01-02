import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Send, X } from "lucide-react";
import { tr } from "./i18n";
import { createPost, type CreatePostResult, type FetchFailure, type FetchPostContextResult, type Me } from "./api";
import {
  countCodePoints,
  detectMentionTrigger,
  emptyDraft,
  filterMentionMembers,
  insertMention,
  removeMentionFromContent,
  resolveApprovalRecipients,
  syncMentionsWithContent,
  type DraftMention,
  type MentionTrigger,
  type PostContext,
  type PostDraft,
  type PostMember,
} from "./post-logic";
import { createSubmitGate } from "./submit-gate";
import type { Fact, PostKind } from "./types";

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "web-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

function modeLabel(mode: string): string {
  if (mode === "paused") return tr("暂停");
  if (mode === "offline") return tr("离线模式");
  if (mode === "awaiting_approval") return tr("待批准");
  return mode;
}

export function PostComposer({
  projectId,
  me,
  contextResult,
  draft,
  onDraftChange,
  onRefreshContext,
  onPosted,
  onAuthFailure,
  onForbidden,
  onCsrfRejected,
}: {
  projectId: string;
  me: Me;
  contextResult: FetchPostContextResult | undefined;
  draft: PostDraft;
  onDraftChange: (projectId: string, next: PostDraft) => void;
  onRefreshContext: (projectId: string) => Promise<FetchPostContextResult>;
  onPosted: (targetProjectId: string, post: Fact) => void;
  onAuthFailure: (failure: FetchFailure) => void;
  onForbidden: () => void;
  onCsrfRejected: () => Promise<void>;
}) {
  const submitGateRef = useRef(createSubmitGate());
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const listboxId = useId();
  const selectId = useId();

  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState("");
  const [liveNotice, setLiveNotice] = useState("");
  const [retrySeconds, setRetrySeconds] = useState(0);
  const [invalidMentionIds, setInvalidMentionIds] = useState<Set<string>>(() => new Set());

  // Mention autocomplete state
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  // Approval confirmation state
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmNotice, setConfirmNotice] = useState("");
  const [confirmRecipients, setConfirmRecipients] = useState<{
    source: "mentions" | "default_admins";
    recipients: { id: string; displayLabel: string }[];
  } | null>(null);

  // Reset transient overlays when project switches
  useEffect(() => {
    setConfirmOpen(false);
    setConfirmNotice("");
    setConfirmRecipients(null);
    setMentionOpen(false);
    setMentionTrigger(null);
    setErrorText("");
    setInvalidMentionIds(new Set());
  }, [projectId]);

  // Countdown for 429
  useEffect(() => {
    if (retrySeconds <= 0) return;
    const t = window.setTimeout(() => setRetrySeconds((s) => Math.max(0, s - 1)), 1000);
    return () => window.clearTimeout(t);
  }, [retrySeconds]);

  // Auto-clear success notice after ~3s
  useEffect(() => {
    if (!liveNotice) return;
    const t = window.setTimeout(() => setLiveNotice(""), 3200);
    return () => window.clearTimeout(t);
  }, [liveNotice]);

  // Focus cancel button when approval confirm opens
  useEffect(() => {
    if (!confirmOpen) return;
    cancelBtnRef.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!submitting) {
          setConfirmOpen(false);
          setConfirmNotice("");
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [confirmOpen, submitting]);

  // Auto-resize textarea (3 rows min, ~10 rows max)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 240) + "px";
  }, [draft.content]);

  const context: PostContext | null = contextResult?.ok ? contextResult.context : null;
  const maxLen = context?.limits.maxContentLength ?? 2000;
  const maxMentionsForKind =
    draft.kind === "approval"
      ? (context?.limits.maxApprovalMentions ?? 3)
      : (context?.limits.maxMentions ?? 5);

  const selectedIds = useMemo(() => new Set(draft.mentions.map((m) => m.id)), [draft.mentions]);
  const candidates = useMemo(() => {
    if (!context) return [];
    return filterMentionMembers(context.members, mentionTrigger?.query ?? "", selectedIds, 8);
  }, [context, mentionTrigger, selectedIds]);

  useEffect(() => {
    setActiveIndex(0);
  }, [mentionTrigger?.query, mentionOpen]);

  // Hide when unsupported (404), forbidden, loading, or disconnected
  if (!contextResult || !contextResult.ok) return null;
  if (!context) return null;

  if (!context.canPost) {
    return (
      <div className="composer-readonly" role="status">
        {context.unavailableReason === "SCHEMA_UPGRADE_REQUIRED"
          ? tr("当前项目白板版本需要升级后才能使用网页发帖。")
          : tr("当前已关闭网页发帖，页面为只读模式。")}
      </div>
    );
  }

  const allowedKinds = context.allowedKinds.length > 0 ? context.allowedKinds : (["discussion"] as PostKind[]);
  const currentKind: PostKind = allowedKinds.includes(draft.kind) ? draft.kind : allowedKinds[0];
  const charCount = countCodePoints(draft.content);
  const overLimit = charCount > maxLen;

  function updateDraft(patch: Partial<PostDraft>, resetIdempotency = true) {
    onDraftChange(projectId, {
      ...draft,
      ...patch,
      idempotencyKey: resetIdempotency ? null : (patch.idempotencyKey ?? draft.idempotencyKey),
    });
  }

  function handleContentChange(value: string, caret: number) {
    const synced = syncMentionsWithContent(value, draft.mentions);
    updateDraft({ content: value, mentions: synced }, true);
    if (errorText) setErrorText("");
    const trigger = detectMentionTrigger(value, caret);
    if (trigger) {
      if (!mentionOpen) {
        void onRefreshContext(projectId);
      }
      setMentionOpen(true);
      setMentionTrigger(trigger);
    } else {
      setMentionOpen(false);
      setMentionTrigger(null);
    }
  }

  function handleOpenMentionButton() {
    void onRefreshContext(projectId);
    setMentionTrigger(null);
    setMentionOpen((v) => !v);
    textareaRef.current?.focus();
  }

  function handleSelectMember(member: PostMember) {
    const el = textareaRef.current;
    const caret = el ? (el.selectionStart ?? draft.content.length) : draft.content.length;
    const inserted = insertMention(draft.content, mentionTrigger, caret, member);
    const nextMentions: DraftMention[] = draft.mentions.some((m) => m.id === member.id)
      ? draft.mentions
      : [
          ...draft.mentions,
          { id: member.id, name: member.name, displayLabel: member.displayLabel, token: inserted.token },
        ];
    updateDraft({ content: inserted.content, mentions: nextMentions }, true);
    setMentionOpen(false);
    setMentionTrigger(null);
    setErrorText("");
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(inserted.caret, inserted.caret);
      }
    });
  }

  function handleRemoveMention(mention: DraftMention) {
    const nextContent = removeMentionFromContent(draft.content, mention.token);
    const nextMentions = draft.mentions.filter((m) => m.id !== mention.id);
    updateDraft({ content: nextContent, mentions: nextMentions }, true);
    if (invalidMentionIds.has(mention.id)) {
      const nextInvalid = new Set(invalidMentionIds);
      nextInvalid.delete(mention.id);
      setInvalidMentionIds(nextInvalid);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Never trigger shortcuts or autocomplete selection during IME composition
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (mentionOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (candidates.length > 0) setActiveIndex((i) => (i + 1) % candidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (candidates.length > 0) setActiveIndex((i) => (i - 1 + candidates.length) % candidates.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        if (candidates.length > 0) {
          e.preventDefault();
          handleSelectMember(candidates[activeIndex] ?? candidates[0]);
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent.stopImmediatePropagation?.();
        setMentionOpen(false);
        setMentionTrigger(null);
        return;
      }
    }

    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void handlePrimarySubmit();
    }
  }

  async function handlePrimarySubmit() {
    if (submitting || retrySeconds > 0) return;
    setErrorText("");
    setLiveNotice("");
    const trimmed = draft.content.trim();
    if (!trimmed) {
      setErrorText(tr("内容不能为空，或包含不允许的字符。"));
      return;
    }
    if (overLimit) {
      setErrorText(tr("正文超过 {0} 字上限。", maxLen));
      return;
    }
    if (currentKind === "task" && draft.mentions.length === 0) {
      setErrorText(tr("任务必须至少 @ 一位项目成员。"));
      return;
    }
    if (draft.mentions.length > maxMentionsForKind) {
      setErrorText(tr("部分 @ 成员已失效或超出数量限制，已更新成员列表。"));
      return;
    }

    if (currentKind === "approval") {
      // Refresh context before opening confirmation modal
      const refreshed = await onRefreshContext(projectId);
      const latestCtx = refreshed.ok ? refreshed.context : context;
      const resolved = resolveApprovalRecipients(draft.mentions, (latestCtx?.defaultApprovalRecipients ?? []));
      if (resolved.recipients.length === 0) {
        setErrorText(tr("请先选择至少一位接收审批的成员。"));
        return;
      }
      setConfirmRecipients(resolved);
      setConfirmNotice("");
      setConfirmOpen(true);
      return;
    }

    await executeSend();
  }

  async function executeSend(confirmation?: { confirmed: true; recipients: string[] }) {
    const targetProjectId = projectId;
    const key = draft.idempotencyKey ?? generateIdempotencyKey();
    if (!draft.idempotencyKey) {
      updateDraft({ idempotencyKey: key }, false);
    }

    await submitGateRef.current.run(async () => {
      setSubmitting(true);
      setErrorText("");
      const result: CreatePostResult = await createPost(
        {
          projectId: targetProjectId,
          kind: currentKind,
          content: draft.content,
          mentions: draft.mentions.map((m) => m.id),
          confirmation,
        },
        me.csrfToken,
        key,
      );
      setSubmitting(false);

      if (result.ok) {
        setConfirmOpen(false);
        setConfirmNotice("");
        setConfirmRecipients(null);
        setInvalidMentionIds(new Set());
        onDraftChange(targetProjectId, emptyDraft(allowedKinds[0] ?? "discussion"));
        onPosted(targetProjectId, result.post);
        setLiveNotice(tr("发布成功"));
        return;
      }

      switch (result.kind) {
        case "unauthenticated":
          setConfirmOpen(false);
          onAuthFailure({ kind: "unauthenticated", loginUrl: result.loginUrl });
          break;
        case "disabled":
          setConfirmOpen(false);
          onAuthFailure({ kind: "disabled" });
          break;
        case "forbidden":
          setConfirmOpen(false);
          setErrorText(tr("没有发帖权限，草稿已保留。"));
          onForbidden();
          break;
        case "csrf_rejected":
          setConfirmOpen(false);
          setErrorText(tr("安全校验失败，请刷新页面后重试。"));
          void onCsrfRejected();
          break;
        case "posting_disabled":
          setConfirmOpen(false);
          setErrorText(tr("当前已关闭网页发帖，页面为只读模式。"));
          void onRefreshContext(targetProjectId);
          break;
        case "rate_limited":
          setConfirmOpen(false);
          setRetrySeconds(result.retryAfterSeconds);
          setErrorText(tr("操作过于频繁，请在 {0} 秒后再试。", result.retryAfterSeconds));
          break;
        case "invalid_mention": {
          setConfirmOpen(false);
          setErrorText(tr("部分 @ 成员已失效或超出数量限制，已更新成员列表。"));
          const refreshed = await onRefreshContext(targetProjectId);
          if (refreshed.ok) {
            const validIds = new Set(refreshed.context.members.map((m) => m.id));
            setInvalidMentionIds(new Set(draft.mentions.filter((m) => !validIds.has(m.id)).map((m) => m.id)));
          }
          break;
        }
        case "approval_recipient_required":
          setConfirmOpen(false);
          setErrorText(tr("请先选择至少一位接收审批的成员。"));
          break;
        case "approval_targets_changed": {
          const refreshed = await onRefreshContext(targetProjectId);
          const latestCtx = refreshed.ok ? refreshed.context : context;
          const resolved = resolveApprovalRecipients(draft.mentions, (latestCtx?.defaultApprovalRecipients ?? []));
          setConfirmRecipients(resolved);
          setConfirmNotice(tr("接收者列表已更新，请重新核对后再确认发送。"));
          setConfirmOpen(true);
          break;
        }
        case "invalid_content":
          setConfirmOpen(false);
          setErrorText(tr("内容不能为空，或包含不允许的字符。"));
          break;
        case "invalid_post":
          setConfirmOpen(false);
          setErrorText(tr("发帖参数无效，请检查后重试。"));
          break;
        case "author_not_allowed":
          setConfirmOpen(false);
          setErrorText(tr("请求体不能包含作者署名字段。"));
          break;
        case "confirmation_required":
          setConfirmOpen(false);
          setErrorText(tr("审批请求需要先完成二次确认。"));
          break;
        case "schema_upgrade_required":
          setConfirmOpen(false);
          setErrorText(tr("当前项目白板版本需要升级后才能使用网页发帖。"));
          break;
        case "author_unavailable":
          setConfirmOpen(false);
          setErrorText(tr("发帖身份当前在白板中不可用，请联系管理员。"));
          break;
        case "idempotency_conflict":
          setConfirmOpen(false);
          updateDraft({ idempotencyKey: null }, false);
          setErrorText(tr("幂等键冲突，请重试发送。"));
          break;
        case "duplicate_post":
          setConfirmOpen(false);
          setErrorText(tr("60 秒内已发过完全相同的内容，请勿重复提交。"));
          break;
        case "post_too_large":
          setConfirmOpen(false);
          setErrorText(tr("内容体积超过限制，请精简后再发。"));
          break;
        case "unsupported_media_type":
          setConfirmOpen(false);
          setErrorText(tr("请求格式不受支持。"));
          break;
        case "board_unavailable":
          setConfirmOpen(false);
          // Keep idempotency key for safe retry
          setErrorText(tr("白板暂时不可用，草稿已保留，请稍后重试。"));
          break;
        case "network_error":
        default:
          setConfirmOpen(false);
          // Keep idempotency key for safe retry
          setErrorText(tr("网络连接失败，草稿已保留，可直接重试。"));
          break;
      }
    });
  }

  const kindNotifyLine = (() => {
    if (currentKind === "discussion") {
      return draft.mentions.length > 0
        ? tr("将通知选中的 {0} 位成员。", draft.mentions.length)
        : tr("未 @ 成员时不会唤醒所有 agent，仅推送给明确订阅的成员。");
    }
    if (currentKind === "task") {
      return draft.mentions.length > 0
        ? tr("将通知选中的 {0} 位成员。", draft.mentions.length)
        : tr("任务必须至少 @ 一位项目成员。");
    }
    // approval
    if (draft.mentions.length > 0) {
      return tr("审批请求将通知选中的 {0} 位成员。", draft.mentions.length);
    }
    if (context.defaultApprovalRecipients.length > 0) {
      return tr(
        "未 @ 成员时将通知默认管理员：{0}",
        context.defaultApprovalRecipients.map((m) => m.displayLabel).join("、"),
      );
    }
    return tr("当前没有默认管理员，请至少 @ 一位成员。");
  })();

  const kindLabel = (k: PostKind) =>
    k === "discussion" ? tr("讨论") : k === "task" ? tr("任务") : tr("审批请求");

  const activeDescendant =
    mentionOpen && candidates[activeIndex] ? listboxId + "-opt-" + candidates[activeIndex].id : undefined;

  return (
    <section className="panel composer" aria-label={tr("发布到白板")}>
      <div className="composer-top">
        <label className="composer-kind" htmlFor={selectId}>
          <span>{tr("帖子类型")}</span>
          <select
            id={selectId}
            aria-label={tr("帖子类型")}
            value={currentKind}
            disabled={submitting}
            onChange={(e) => {
              updateDraft({ kind: e.target.value as PostKind }, true);
              setErrorText("");
            }}
          >
            {allowedKinds.map((k) => (
              <option key={k} value={k}>
                {kindLabel(k)}
              </option>
            ))}
          </select>
        </label>
        <p className="composer-notify-hint">{kindNotifyLine}</p>
      </div>

      <div className="composer-input-wrap">
        <textarea
          ref={textareaRef}
          rows={3}
          className="composer-textarea"
          placeholder={tr("输入要发布的内容…")}
          value={draft.content}
          disabled={submitting}
          role="combobox"
          aria-label={tr("发布到白板")}
          aria-autocomplete="list"
          aria-expanded={mentionOpen}
          aria-controls={mentionOpen ? listboxId : undefined}
          aria-activedescendant={activeDescendant}
          onChange={(e) => handleContentChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
          onKeyDown={handleKeyDown}
        />

        {mentionOpen && (
          <ul
            id={listboxId}
            role="listbox"
            className="mention-listbox"
            aria-label={tr("选择要通知的项目成员")}
          >
            {candidates.length === 0 ? (
              <li className="mention-empty" role="option" aria-disabled="true">
                {tr("没有匹配的项目成员")}
              </li>
            ) : (
              candidates.map((m, idx) => (
                <li
                  key={m.id}
                  id={listboxId + "-opt-" + m.id}
                  role="option"
                  aria-selected={idx === activeIndex}
                  className={"mention-option" + (idx === activeIndex ? " active" : "")}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSelectMember(m);
                  }}
                >
                  <span className="mention-label">{m.displayLabel}</span>
                  {m.mode !== "active" && <span className="mention-mode">{modeLabel(m.mode)}</span>}
                </li>
              ))
            )}
          </ul>
        )}
      </div>

      {draft.mentions.length > 0 && (
        <div className="mention-chips" aria-label={tr("已选择接收者")}>
          {draft.mentions.map((m) => {
            const invalid = invalidMentionIds.has(m.id);
            return (
              <span key={m.id} className={"mention-chip" + (invalid ? " invalid" : "")}>
                <span>{m.displayLabel}</span>
                {invalid && <em>{tr("已失效")}</em>}
                <button
                  type="button"
                  className="mention-chip-remove"
                  aria-label={tr("移除 {0}", m.displayLabel)}
                  disabled={submitting}
                  onClick={() => handleRemoveMention(m)}
                >
                  <X size={13} />
                </button>
              </span>
            );
          })}
        </div>
      )}

      <p className="composer-mention-tip">{tr("从列表中选择 @ 的成员，才会通知对方")}</p>

      {errorText && (
        <p className="composer-error" role="alert">
          {errorText}
        </p>
      )}
      {liveNotice && (
        <p className="composer-success" role="status" aria-live="polite">
          {liveNotice}
        </p>
      )}

      <div className="composer-bar">
        <button
          type="button"
          className="btn-secondary composer-mention-btn"
          disabled={submitting}
          onClick={handleOpenMentionButton}
        >
          <span>{tr("@ 成员")}</span>
        </button>
        <span className="composer-shortcut">{tr("按 Ctrl/Cmd + Enter 快速发布")}</span>
        <span className={"composer-count" + (overLimit ? " over" : "")}>
          {charCount}/{maxLen}
        </span>
        <button
          type="button"
          className="btn-primary composer-submit-btn"
          disabled={submitting || retrySeconds > 0}
          onClick={() => void handlePrimarySubmit()}
        >
          <Send size={14} />
          <span>
            {submitting
              ? tr("发布中…")
              : retrySeconds > 0
                ? tr("请等待 {0} 秒", retrySeconds)
                : tr("发布帖子")}
          </span>
        </button>
      </div>

      {confirmOpen && confirmRecipients && (
        <div
          className="shade dialog-shade"
          onClick={() => {
            if (!submitting) {
              setConfirmOpen(false);
              setConfirmNotice("");
            }
          }}
        >
          <div
            className="dialog approval-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="approval-confirm-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dialog-head">
              <h2 id="approval-confirm-title">{tr("确认发送审批请求")}</h2>
              <button
                type="button"
                className="icon"
                aria-label={tr("关闭")}
                disabled={submitting}
                onClick={() => {
                  setConfirmOpen(false);
                  setConfirmNotice("");
                }}
              >
                <X size={18} />
              </button>
            </div>
            <div className="approval-confirm-body">
              {confirmNotice && (
                <p className="dialog-feedback err" role="alert">
                  {confirmNotice}
                </p>
              )}
              <p className="approval-warning">
                {tr("这是审批请求，将以最高优先级通知以上成员；审批请求本身不会执行审批")}
              </p>
              <div className="approval-block">
                <small>
                  {confirmRecipients.source === "default_admins"
                    ? tr("未指定成员，将通知以下管理员")
                    : tr("将通知以下成员")}
                </small>
                <ul className="settings-projects">
                  {confirmRecipients.recipients.map((r) => (
                    <li key={r.id}>{r.displayLabel}</li>
                  ))}
                </ul>
              </div>
              <div className="approval-block">
                <small>{tr("正文预览")}</small>
                <div className="approval-preview">{draft.content}</div>
              </div>
              <div className="dialog-actions">
                <button
                  ref={cancelBtnRef}
                  type="button"
                  className="btn-secondary"
                  disabled={submitting}
                  onClick={() => {
                    setConfirmOpen(false);
                    setConfirmNotice("");
                  }}
                >
                  {tr("取消")}
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={submitting}
                  onClick={() =>
                    void executeSend({
                      confirmed: true,
                      recipients: confirmRecipients.recipients.map((r) => r.id),
                    })
                  }
                >
                  {submitting ? tr("发布中…") : tr("确认发送")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
