"use client";

import { createContext, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";

export const ImageMentionContext = createContext<((path: string, isDir: boolean) => void) | undefined>(undefined);

interface ImagePreviewProps {
  onMention?: () => void;
  toolbarMention?: boolean;
  src: string;
  alt?: string;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

export function ImagePreview({ src, alt = "", children, className, style, onMention, toolbarMention }: ImagePreviewProps) {
  const { t } = useI18n();
  const previewLabel = t("chat.previewImage");
  const triggerLabel = alt.trim() ? `${previewLabel}: ${alt}` : previewLabel;
  const [open, setOpen] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const mentioning = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const trigger = triggerRef.current;
    mentioning.current = false;
    const previousOverflow = document.body.style.overflow;
    setPreviewFailed(false);
    document.body.style.overflow = "hidden";
    dialog.showModal();
    closeButtonRef.current?.focus({ preventScroll: true });

    return () => {
      document.body.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
      if (!mentioning.current && trigger?.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [open]);

  const closePreview = () => {
    if (dialogRef.current?.open) dialogRef.current.close();
    setOpen(false);
  };

  const mentionButton = (fullscreen: boolean) => onMention && (
    <button
      type="button"
      className="image-preview-close"
      style={fullscreen ? { right: "calc(max(12px, env(safe-area-inset-right)) + 52px)" } : { right: 4, top: 4 }}
      title={t("files.insertPath")}
      aria-label={t("files.mention")}
      onPointerDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation();
        if (fullscreen) {
          mentioning.current = true;
          closePreview();
        }
        onMention();
      }}
    >@</button>
  );

  const trigger = (
      <button
        ref={triggerRef}
        type="button"
        className={className}
        style={{
          display: "block",
          padding: 0,
          border: "none",
          background: "none",
          color: "inherit",
          cursor: "zoom-in",
          ...style,
        }}
        onClick={() => setOpen(true)}
        aria-label={triggerLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={previewLabel}
      >
        {children}
      </button>
  );
  return (
    <>
      {onMention && !toolbarMention ? (
        <span style={{ display: "block", position: "relative", width: "fit-content", maxWidth: "100%" }}>
          {trigger}
          {mentionButton(false)}
        </span>
      ) : trigger}
      {open && (
        <dialog
          ref={dialogRef}
          className="image-preview-dialog"
          aria-label={t("chat.previewImage")}
          onCancel={(event) => {
            event.preventDefault();
            event.stopPropagation();
            closePreview();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closePreview();
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) closePreview();
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            className="image-preview-image"
            src={src}
            alt={alt}
            onError={() => setPreviewFailed(true)}
          />
          {previewFailed && (
            <p className="image-preview-error" role="status">{t("chat.imageNotLoaded")}</p>
          )}
          {mentionButton(true)}
          <button
            ref={closeButtonRef}
            type="button"
            className="image-preview-close"
            onClick={closePreview}
            aria-label={t("chat.close")}
            title={t("chat.close")}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </dialog>
      )}
    </>
  );
}
