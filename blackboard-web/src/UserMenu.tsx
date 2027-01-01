import { useEffect, useRef, useState } from "react";
import { ChevronsUpDown, LogOut, Settings } from "lucide-react";
import { tr } from "./i18n";
import type { Me } from "./api";

export function UserMenu({
  me,
  onSettings,
  onLogout,
  logoutBusy,
  logoutError,
}: {
  me: Me;
  onSettings: () => void;
  onLogout: () => void;
  logoutBusy: boolean;
  logoutError: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="user-card-wrap" ref={rootRef}>
      {open && (
        <div className="user-menu" role="menu">
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onSettings();
            }}
          >
            <Settings size={15} />
            <span>{tr("个人设置")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={logoutBusy}
            onClick={() => {
              setOpen(false);
              onLogout();
            }}
          >
            <LogOut size={15} />
            <span>{tr("退出登录")}</span>
          </button>
        </div>
      )}
      {logoutError && <div className="user-menu-error">{logoutError}</div>}
      <button
        type="button"
        className="user-card"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={tr("打开用户菜单")}
        onClick={() => setOpen((v) => !v)}
      >
        <img className="user-card-avatar" src={me.avatarUrl} alt="" />
        <span className="user-card-meta">
          <strong className="user-card-name">
            {me.displayName}
            {me.role === "admin" && <span className="admin-badge">{tr("管理员")}</span>}
          </strong>
          {me.email ? <span className="user-card-email">{me.email}</span> : null}
        </span>
        <ChevronsUpDown size={15} className="user-card-caret" />
      </button>
    </div>
  );
}
