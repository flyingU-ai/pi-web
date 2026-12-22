"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type MouseEvent } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import { indexInlineFileMentions, inlineCodeFilePath, parsePdfPageFragment, resolveLocalFileHref, shouldOpenLocalFileInApp } from "@/lib/file-links";
import { encodeFilePathForApi, getRelativeFilePath } from "@/lib/file-paths";
import { markdownRehypePlugins, markdownRemarkPlugins, markdownUrlTransform, markdownUserRemarkPlugins, normalizeDisplayMath } from "@/lib/markdown";
import { useI18n } from "@/hooks/useI18n";
import { useThrottledValue } from "@/hooks/useThrottledValue";
import { ImageMentionContext, ImagePreview } from "./ImagePreview";
import { MermaidBlock, CodeBlock } from "./MermaidBlock";

const MarkdownLinkContext = createContext(false);

/** Inline figure width. One step below the viewer's, so a row costs little. */
const INLINE_IMAGE_WIDTH = 1600;
/** Viewer width. Still a resize: a 6000px screenshot is not shown at 6000px. */
const PREVIEW_IMAGE_WIDTH = 2400;

interface MarkdownBodyProps {
  children: string;
  className?: string;
  isStreaming?: boolean;
  cwd?: string;
  /** Session whose transcript cites local files; authorizes an otherwise unreadable path. */
  sessionId?: string;
  onOpenFile?: (filePath: string, page?: number) => void;
  /** Render every line ending as a line break, for text the user typed. */
  keepLineBreaks?: boolean;
}

function isDisplayablePath(filePath: string | null): string {
  if (!filePath) return "";
  return filePath.length > 120 ? `...${filePath.slice(-117)}` : filePath;
}

/** A figure that will not load: say which file, and let the person reach it. */
function ImageLoadFailure({
  filePath,
  fallbackHref,
  alt,
  onOpen,
}: {
  filePath: string | null;
  fallbackHref?: string;
  alt?: string;
  onOpen?: () => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const label = alt?.trim() || (filePath ? filePath.split(/[\\/]/).pop() ?? "" : "");
  const copyTarget = filePath || fallbackHref || "";
  const downloadHref = filePath
    ? `/api/files/${encodeFilePathForApi(filePath)}?type=download`
    : fallbackHref;
  return (
    <div className="markdown-image-failure" role="group" aria-label={t("chat.imageNotLoaded")}>
      <div className="markdown-image-failure-head">
        <span aria-hidden="true">🖼</span>
        <span className="markdown-image-failure-title">
          {label || t("chat.imageNotLoaded")}
        </span>
        <span className="markdown-image-failure-note">{t("chat.imageNotLoaded")}</span>
      </div>
      {copyTarget && <code className="markdown-image-failure-path">{isDisplayablePath(copyTarget)}</code>}
      <div className="markdown-image-failure-actions">
        {onOpen && (
          <button type="button" onClick={onOpen}>{t("chat.imageOpenInViewer")}</button>
        )}
        {downloadHref && (
          <a href={downloadHref} target="_blank" rel="noopener noreferrer">
            {t("chat.imageDownload")}
          </a>
        )}
        {copyTarget && (
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(copyTarget);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? t("chat.copied") : t("chat.copyPath")}
          </button>
        )}
      </div>
    </div>
  );
}

function MarkdownImage({
  src,
  alt,
  cwd,
  sessionId,
  onOpenFile,
  ...props
}: ComponentProps<"img"> & ExtraProps & {
  cwd?: string;
  sessionId?: string;
  onOpenFile?: (filePath: string, page?: number) => void;
}) {
  const insideLink = useContext(MarkdownLinkContext);
  const onAtMention = useContext(ImageMentionContext);
  delete props.node;
  const href = typeof src === "string" ? src : undefined;
  const filePath = href ? resolveLocalFileHref(href, cwd) : null;
  // The transcript names the file, so the file route may read a path outside the
  // browser's roots (`/tmp/...`) when the session is passed along.
  const fileUrl = (width: number | null) => {
    if (!filePath) return href;
    const query = new URLSearchParams({ type: width ? "thumb" : "read" });
    if (width) query.set("w", String(width));
    if (sessionId) query.set("sessionId", sessionId);
    return `/api/files/${encodeFilePathForApi(filePath)}?${query.toString()}`;
  };
  // Inline rows get a downscaled WebP; the viewer below gets the original.
  const directSrc = fileUrl(INLINE_IMAGE_WIDTH);
  const directFullSrc = fileUrl(null);
  const [attempt, setAttempt] = useState<"direct" | "snapshot" | "failed">("direct");
  const [snapshotSrc, setSnapshotSrc] = useState<string | null>(null);

  useEffect(() => {
    setAttempt("direct");
    setSnapshotSrc(null);
  }, [directSrc]);

  const handleError = () => {
    if (attempt === "direct" && filePath && sessionId) {
      // A scratch path is temporary and may sit outside every root: copy it once
      // into the admin's media folder so this figure survives a cleanup.
      setAttempt("snapshot");
      void (async () => {
        try {
          const res = await fetch("/api/session-media", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: filePath, sessionId }),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json() as { url?: unknown };
          if (typeof data.url !== "string" || !data.url) throw new Error("no url");
          setSnapshotSrc(data.url);
        } catch {
          setAttempt("failed");
        }
      })();
      return;
    }
    setAttempt("failed");
  };

  if (attempt === "failed") {
    const open = filePath && onOpenFile ? () => onOpenFile(filePath) : undefined;
    return (
      <ImageLoadFailure
        filePath={filePath}
        fallbackHref={filePath ? undefined : href}
        alt={alt ?? ""}
        onOpen={open}
      />
    );
  }

  const withWidth = (url: string | null | undefined, width: number) => {
    if (!url) return url;
    const separator = url.includes("?") ? "&" : "?";
    return `${url}${separator}w=${width}`;
  };
  const imageSrc = attempt === "snapshot" ? withWidth(snapshotSrc, INLINE_IMAGE_WIDTH) : directSrc;
  const previewSrc = attempt === "snapshot" ? withWidth(snapshotSrc, PREVIEW_IMAGE_WIDTH) : directFullSrc;
  const image = imageSrc
    // Dynamic local paths are served directly by the file API.
    // eslint-disable-next-line @next/next/no-img-element
    ? <img src={imageSrc} alt={alt ?? ""} loading="lazy" onError={handleError} {...props} />
    : null;
  if (!image || !imageSrc || insideLink) return image;
  return (
    <ImagePreview src={previewSrc || imageSrc} alt={alt ?? ""} className="markdown-image"
      style={{ maxWidth: "100%" }}
      onMention={filePath && onAtMention ? () => onAtMention(getRelativeFilePath(filePath, cwd), false) : undefined}
    >
      {image}
    </ImagePreview>
  );
}

const STREAM_PAINT_MS = 50;

export function MarkdownBody({ children, className, isStreaming, cwd, sessionId, onOpenFile, keepLineBreaks }: MarkdownBodyProps) {
  const normalizedMarkdown = useMemo(() => normalizeDisplayMath(children), [children]);
  const paintedMarkdown = useThrottledValue(normalizedMarkdown, STREAM_PAINT_MS, !isStreaming);
  const fileMentions = useMemo(
    () => (isStreaming ? new Map<string, string>() : indexInlineFileMentions(normalizedMarkdown, cwd)),
    [cwd, isStreaming, normalizedMarkdown],
  );
  const fileMentionsRef = useRef(fileMentions);
  fileMentionsRef.current = fileMentions;
  // Stable renderer identities keep stateful blocks mounted across message hover updates.
  const components = useMemo<Components>(() => ({
    code({ className, children, ...props }) {
      const insideLink = useContext(MarkdownLinkContext);
      const lang = className?.replace("language-", "").toLowerCase() ?? "";
      const raw = String(children);
      const isBlock = className?.includes("language-") || raw.includes("\n");
      if (isBlock) {
        if (lang === "mermaid") {
          return (
            <MermaidBlock
              code={raw.replace(/\n$/, "")}
              isStreaming={isStreaming}
              defaultPreview
            />
          );
        }
        return <CodeBlock code={raw.replace(/\n$/, "")} lang={lang} isStreaming={isStreaming} />;
      }
      delete props.node;
      const filePath = !isStreaming && !insideLink && onOpenFile
        ? inlineCodeFilePath(raw, cwd, fileMentionsRef.current)
        : null;
      if (filePath && onOpenFile) {
        return (
          <button
            type="button"
            className="markdown-inline-code markdown-inline-file"
            title={filePath}
            onClick={() => onOpenFile(filePath)}
          >
            {children}
          </button>
        );
      }
      return (
        <code
          className="markdown-inline-code"
          {...props}
        >
          {children}
        </code>
      );
    },
    pre({ children }) {
      return <>{children}</>;
    },
    a({ href, children, ...props }) {
      // `node` is react-markdown metadata, not a DOM attribute.
      delete props.node;
      const filePath = onOpenFile ? resolveLocalFileHref(href, cwd) : null;
      const openFile = onOpenFile;
      if (!filePath || !openFile) {
        return (
          <MarkdownLinkContext.Provider value={true}>
            <a href={href} {...props} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          </MarkdownLinkContext.Provider>
        );
      }

      const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
        if (!shouldOpenLocalFileInApp(event)) return;
        const target = event.currentTarget.getAttribute("target");
        if (target && target !== "_self") return;
        event.preventDefault();
        openFile(filePath, parsePdfPageFragment(href) ?? undefined);
      };

      return (
        <MarkdownLinkContext.Provider value={true}>
          <a href={href} {...props} onClick={handleClick}>
            {children}
          </a>
        </MarkdownLinkContext.Provider>
      );
    },
    img(props) {
      return <MarkdownImage cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile} {...props} />;
    },
    table({ children }) {
      return (
        <div className="markdown-table-wrap">
          <table>{children}</table>
        </div>
      );
    },
  }), [cwd, isStreaming, onOpenFile, sessionId]);

  return (
    <div className={["markdown-body", className].filter(Boolean).join(" ")}>
      <ReactMarkdown
        remarkPlugins={keepLineBreaks ? markdownUserRemarkPlugins : markdownRemarkPlugins}
        rehypePlugins={markdownRehypePlugins}
        urlTransform={onOpenFile ? markdownUrlTransform : undefined}
        components={components}
      >
        {paintedMarkdown}
      </ReactMarkdown>
    </div>
  );
}
