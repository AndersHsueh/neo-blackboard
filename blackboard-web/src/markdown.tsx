import { Component, createContext, useContext, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import { tr } from "./i18n";
import type { Fact } from "./types";

const InsideLink = createContext(false);

type MdNode = { type: string; value?: string; children?: MdNode[] };

/** Paragraph soft breaks become hard breaks, so a single newline is shown as a line break. */
function remarkSoftBreaks() {
  return (tree: MdNode) => {
    const walk = (node: MdNode) => {
      if (!node.children) return;
      const next: MdNode[] = [];
      for (const child of node.children) {
        if (child.type === "text" && child.value && /\r?\n/.test(child.value)) {
          const parts = child.value.split(/\r?\n/);
          parts.forEach((part, i) => {
            if (i > 0) next.push({ type: "break" });
            if (part.length) next.push({ type: "text", value: part });
          });
        } else {
          walk(child);
          next.push(child);
        }
      }
      node.children = next;
    };
    walk(tree);
  };
}

/**
 * 链接协议白名单，依据 PRD r3.4：
 * 允许 http、https、mailto，以及用 new URL(href, location.href) 解析后与本站同源的相对地址。
 * 协议相对地址按解析后的来源判断：同源可点击，不同源不可点击。反斜杠变形不可点击。
 * 口径若变，只改这里。
 */
export const LINK_PROTOCOL_WHITELIST = ["http:", "https:", "mailto:"] as const;

function stripLeadingUrlNoise(value: string): string {
  return value.replace(/^[\u0000-\u0020]+/, "");
}

function decodeBackslashEscapes(value: string): string {
  return value.replace(/%5c/gi, "\\");
}

function looksProtocolRelative(value: string): boolean {
  return stripLeadingUrlNoise(value).replace(/\\/g, "/").startsWith("//");
}

function looksProtocolRelativeLink(value: string): boolean {
  const normalized = decodeBackslashEscapes(stripLeadingUrlNoise(value)).replace(/\\/g, "/");
  return normalized.startsWith("//");
}

function explicitScheme(value: string): string | null {
  const cleaned = stripLeadingUrlNoise(value).replace(/[\u0000-\u001f\u007f]/g, "");
  const match = /^[a-zA-Z][a-zA-Z\d+.-]*:/.exec(cleaned);
  return match ? match[0].toLowerCase() : null;
}

function baseUrl(pageHref: string): string {
  if (!pageHref) return "http://board.invalid/";
  return pageHref;
}

/** Resolve with new URL(href, location.href), then apply the whitelist. */
export function allowedLink(href: string | undefined, pageHref: string): string | null {
  if (!href || !href.trim()) return null;
  const decoded = decodeBackslashEscapes(stripLeadingUrlNoise(href));
  if (decoded.includes("\\")) return null;
  const base = baseUrl(pageHref);
  let resolved: URL;
  try {
    resolved = new URL(href, base);
  } catch {
    return null;
  }
  const scheme = explicitScheme(href);
  if (scheme) {
    if (!(LINK_PROTOCOL_WHITELIST as readonly string[]).includes(scheme)) return null;
    if (resolved.protocol !== scheme) return null;
    return href.trim();
  }
  let pageOrigin = "";
  try {
    pageOrigin = new URL(base).origin;
  } catch {
    return null;
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
  if (!pageOrigin || resolved.origin !== pageOrigin) return null;
  return href.trim();
}

type ImageKind =
  | { kind: "same"; src: string }
  | { kind: "external"; href: string }
  | { kind: "blocked" };

/** Resolve against the current page, then classify by the resolved origin. */
export function classifyImage(src: string | undefined, origin: string): ImageKind {
  if (!src) return { kind: "blocked" };
  const value = src.trim();
  if (!value) return { kind: "blocked" };
  const page = baseUrl(origin);
  let resolved: URL;
  try {
    resolved = new URL(value, page);
  } catch {
    return { kind: "blocked" };
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return { kind: "blocked" };
  let pageOriginValue = "";
  try {
    pageOriginValue = new URL(page).origin;
  } catch {}
  if (pageOriginValue && resolved.origin === pageOriginValue) return { kind: "same", src: value };
  if (looksProtocolRelative(value)) {
    let protocol = "http:";
    try {
      protocol = new URL(page).protocol || "http:";
    } catch {}
    const rest = value.replace(/\\/g, "/").replace(/^\/\//, "");
    return { kind: "external", href: protocol + "//" + rest };
  }
  return { kind: "external", href: resolved.href };
}

function pageHref(origin?: string) {
  if (origin) return origin;
  if (typeof window !== "undefined") return window.location.href;
  return "";
}

function SameOriginImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className="md-image-placeholder">{placeholder(alt)}</span>;
  return <img src={src} alt={alt} onError={() => setFailed(true)} />;
}

function placeholder(alt: string | undefined) {
  const text = alt?.trim() ?? "";
  return text ? tr("[图片未加载：{0}]", text) : tr("[图片未加载]");
}

export function MarkdownFallback({ text }: { text: string }) {
  return (
    <div className="body">
      <p className="md-fallback">{tr("格式显示失败，已显示原文")}</p>
      <div className="body-plain">{text}</div>
    </div>
  );
}

class MarkdownBoundary extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) return <MarkdownFallback text={this.props.text} />;
    return this.props.children;
  }
}

export function PostBody({ f, origin }: { f: Fact; origin?: string }) {
  const base = pageHref(origin);
  let json: string | null = null;
  if (/^[\[{]/.test(f.summary)) {
    try {
      json = JSON.stringify(JSON.parse(f.summary), null, 2);
    } catch {}
  }
  return (
    <MarkdownBoundary text={f.summary}>
      {json !== null ? (
        <pre>{json}</pre>
      ) : (
        <div className="body" data-post-body="">
          <Markdown
            remarkPlugins={[gfm, remarkSoftBreaks]}
            components={{
              a: ({ href, children, title, id, node: _node, ...rest }) => {
                const inPage =
                  typeof href === "string" && stripLeadingUrlNoise(href).startsWith("#");
                if (inPage) {
                  return (
                    <InsideLink.Provider value={true}>
                      <a href={href} id={id} {...rest}>
                        {children}
                      </a>
                    </InsideLink.Provider>
                  );
                }
                const safe = allowedLink(href, base);
                if (!safe) return <span>{children}</span>;
                return (
                  <InsideLink.Provider value={true}>
                    <a href={safe} title={title} target="_blank" rel="noopener noreferrer">
                      {children}
                    </a>
                  </InsideLink.Provider>
                );
              },
              img: ({ src, alt }) => {
                const insideLink = useContext(InsideLink);
                const image = classifyImage(typeof src === "string" ? src : undefined, base);
                if (image.kind === "same") return <SameOriginImage src={image.src} alt={alt ?? ""} />;
                const label = <span className="md-image-placeholder">{placeholder(alt)}</span>;
                if (image.kind === "external" && insideLink) return label;
                if (image.kind === "external") {
                  return (
                    <>
                      {label}{" "}
                      <a href={image.href} target="_blank" rel="noopener noreferrer">
                        {image.href}
                      </a>
                    </>
                  );
                }
                return label;
              },
            }}
          >
            {f.summary}
          </Markdown>
        </div>
      )}
    </MarkdownBoundary>
  );
}
