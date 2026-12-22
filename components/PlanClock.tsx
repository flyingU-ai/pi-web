"use client";

import { useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";

export interface PlanSlotView {
  id: string;
  title?: string;
  text: string;
  at: string;
  status: "waiting" | "sent" | "missed" | "busy";
}

export interface PlanEditorPatch {
  title: string;
  text: string;
  at: string;
}

const SHANGHAI = "Asia/Shanghai";

export function shanghaiToday(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: SHANGHAI,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function shanghaiClock(iso: string | Date): string {
  const date = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: SHANGHAI,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

/** Beijing wall time as an ISO instant. China has no daylight saving, so +08:00 is the zone. */
export function shanghaiInstant(date: string, time: string): string {
  const parsed = new Date(`${date}T${time}:00+08:00`);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString();
}

/** The next full hour in Beijing, so a new Plan is not already past. */
export function shanghaiNextHour(now = new Date()): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: SHANGHAI,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  let hour = Number(get("hour"));
  if (Number(get("minute")) > 0) hour += 1;
  if (hour >= 24) {
    const next = new Date(now.getTime() + 60 * 60 * 1000);
    return { date: shanghaiToday(next), time: "00:00" };
  }
  return { date: shanghaiToday(now), time: `${String(hour).padStart(2, "0")}:00` };
}

/** Split an ISO instant back into Beijing wall date/time inputs for editing. */
export function shanghaiParts(iso: string | Date): { date: string; time: string } {
  const date = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(date.getTime())) return shanghaiNextHour();
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: SHANGHAI,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    time: `${get("hour")}:${get("minute")}`,
  };
}

export function derivePlanTitle(text: string): string {
  const line = text.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!line) return "";
  return line.length > 36 ? `${line.slice(0, 36)}…` : line;
}

function slotTitle(slot: PlanSlotView): string {
  return slot.title?.trim() || derivePlanTitle(slot.text) || "…";
}

interface EditorDraft {
  id: string | null;
  title: string;
  text: string;
  date: string;
  time: string;
}

/**
 * Saved plans, one per row. The last row is the "+" action. Selecting a row
 * opens its inline editor with subject, content, and Beijing send time.
 */
export function PlanBar({
  slots,
  onRemove,
  onAdd,
  onUpdate,
  error,
  extraOn,
}: {
  slots: PlanSlotView[];
  onRemove: (id: string) => void;
  onAdd: (text: string, at: string, title?: string) => Promise<string | null>;
  onUpdate?: (id: string, patch: PlanEditorPatch) => Promise<string | null>;
  error: string;
  extraOn: boolean;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState<EditorDraft | null>(null);
  const [editorError, setEditorError] = useState("");
  const [busy, setBusy] = useState(false);

  const orderedSlots = useMemo(() => {
    const waiting = slots.filter((slot) => slot.status === "waiting")
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const finished = slots.filter((slot) => slot.status !== "waiting")
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return [...waiting, ...finished];
  }, [slots]);

  const openSlot = (slot: PlanSlotView) => {
    if (editing?.id === slot.id) {
      setEditing(null);
      setEditorError("");
      return;
    }
    const parts = shanghaiParts(slot.at);
    setEditing({
      id: slot.id,
      title: slot.title?.trim() || derivePlanTitle(slot.text),
      text: slot.text,
      date: parts.date,
      time: parts.time,
    });
    setEditorError("");
  };

  const openNew = () => {
    const when = shanghaiNextHour();
    setEditing({
      id: null,
      title: "",
      text: "",
      date: when.date,
      time: when.time,
    });
    setEditorError("");
  };

  const closeEditor = () => {
    setEditing(null);
    setEditorError("");
  };

  const saveEditor = async () => {
    if (!editing || busy) return;
    const text = editing.text.trim();
    if (!text) {
      setEditorError(t("chat.planError.empty"));
      return;
    }
    const at = shanghaiInstant(editing.date, editing.time);
    if (!at) {
      setEditorError(t("chat.planError.time"));
      return;
    }
    const title = editing.title.trim().slice(0, 120) || derivePlanTitle(text);
    setBusy(true);
    try {
      const code = editing.id && onUpdate
        ? await onUpdate(editing.id, { title, text, at })
        : await onAdd(text, at, title);
      if (code) {
        setEditorError(planErrorText(t, code));
        return;
      }
      setEditing(null);
      setEditorError("");
    } finally {
      setBusy(false);
    }
  };

  const renderEditor = (key: string) => {
    if (!editing) return null;
    const isNew = editing.id === null;
    return (
      <div
        key={key}
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 6,
          padding: 9,
          borderRadius: 10,
          border: "1px solid color-mix(in srgb, var(--accent) 45%, var(--border))",
          background: "color-mix(in srgb, var(--accent) 5%, var(--bg))",
        }}
      >
        <input
          value={editing.title}
          onChange={(event) => { setEditing({ ...editing, title: event.target.value }); setEditorError(""); }}
          onKeyDown={(event) => {
            if (event.key === "Escape") closeEditor();
          }}
          maxLength={120}
          placeholder={t("chat.planSubjectPlaceholder")}
          aria-label={t("chat.planSubject")}
          style={{ ...fieldStyle, height: 30, width: "100%", boxSizing: "border-box", fontWeight: 600 }}
        />
        <textarea
          value={editing.text}
          onChange={(event) => { setEditing({ ...editing, text: event.target.value }); setEditorError(""); }}
          onKeyDown={(event) => {
            if (event.key === "Escape") closeEditor();
          }}
          rows={2}
          placeholder={t("chat.planContentPlaceholder")}
          aria-label={t("chat.planContent")}
          style={{
            ...fieldStyle,
            width: "100%",
            boxSizing: "border-box",
            height: "auto",
            minHeight: 56,
            padding: "6px 8px",
            lineHeight: 1.5,
            resize: "vertical",
            fontFamily: "inherit",
          }}
        />
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <input
            type="date"
            value={editing.date}
            min={shanghaiToday()}
            aria-label={t("chat.planDate")}
            onChange={(event) => { setEditing({ ...editing, date: event.target.value }); setEditorError(""); }}
            style={fieldStyle}
          />
          <input
            type="time"
            value={editing.time}
            step={60}
            aria-label={t("chat.planTime")}
            onChange={(event) => { setEditing({ ...editing, time: event.target.value }); setEditorError(""); }}
            style={fieldStyle}
          />
          {editorError && (
            <span style={{ fontSize: 11, color: "var(--error, #c45c26)" }}>{editorError}</span>
          )}
          <span style={{ flex: 1 }} />
          <button
            type="button"
            onClick={closeEditor}
            disabled={busy}
            style={{
              height: 28,
              padding: "0 10px",
              borderRadius: 7,
              border: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              cursor: "pointer",
              fontSize: 12,
            }}
          >
            {t("chat.planCancel")}
          </button>
          <button
            type="button"
            onClick={() => { void saveEditor(); }}
            disabled={busy || !editing.text.trim()}
            style={{
              height: 28,
              padding: "0 12px",
              borderRadius: 7,
              border: "none",
              background: busy || !editing.text.trim() ? "var(--bg-panel)" : "var(--accent)",
              color: busy || !editing.text.trim() ? "var(--text-dim)" : "var(--accent-contrast)",
              cursor: busy || !editing.text.trim() ? "not-allowed" : "pointer",
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            {isNew ? t("chat.planAdd") : t("chat.planUpdate")}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
      {extraOn && (
        <div style={{ fontSize: 11.5, color: "var(--text-muted)", padding: "0 2px" }}>
          {t("chat.planExtraOn")}
        </div>
      )}
      {error && (
        <div style={{ fontSize: 12, color: "var(--error, #c45c26)", padding: "0 2px" }}>{error}</div>
      )}
      {orderedSlots.map((slot) => {
        const active = editing?.id === slot.id;
        return (
          <div key={slot.id} style={{ display: "flex", flexDirection: "column", gap: 0 }}>
            <div
              className="plan-row"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                minWidth: 0,
                padding: "6px 8px 6px 10px",
                borderRadius: 10,
                border: active
                  ? "1px solid color-mix(in srgb, var(--accent) 55%, transparent)"
                  : "1px solid var(--border)",
                background: active
                  ? "color-mix(in srgb, var(--accent) 9%, var(--bg))"
                  : "var(--bg)",
              }}
            >
              <button
                type="button"
                onClick={() => openSlot(slot)}
                title={slot.text}
                style={{
                  flex: "1 1 auto",
                  minWidth: 0,
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  padding: 0,
                  border: "none",
                  background: "transparent",
                  color: "var(--text)",
                  cursor: "pointer",
                  textAlign: "left",
                  fontSize: 12,
                }}
              >
                <span style={{ width: 7, height: 7, borderRadius: 99, flexShrink: 0, background: statusColor(slot.status) }} />
                <span
                  style={{
                    flexShrink: 0,
                    maxWidth: "42%",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontSize: 12,
                    fontWeight: 600,
                    color: "var(--text)",
                  }}
                >
                  {slotTitle(slot)}
                </span>
                <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)" }}>
                  {shanghaiClock(slot.at)}
                </span>
                <span style={{ flexShrink: 0, fontSize: 10, color: "var(--text-dim)" }}>
                  {planStatusText(t, slot.status)}
                </span>
                <span
                  style={{
                    flex: "1 1 auto",
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontSize: 11.5,
                    color: "var(--text-muted)",
                  }}
                >
                  {slot.text}
                </span>
              </button>
              {slot.status === "waiting" && (
                <button
                  type="button"
                  onClick={() => onRemove(slot.id)}
                  aria-label={t("chat.planRemove")}
                  title={t("chat.planRemove")}
                  style={quietButton}
                >
                  ×
                </button>
              )}
            </div>
            {active && <div style={{ marginTop: 4 }}>{renderEditor(`edit-${slot.id}`)}</div>}
          </div>
        );
      })}
      {editing?.id === null && renderEditor("edit-new")}
      {editing?.id !== null && (
        <button
          type="button"
          onClick={openNew}
          className="plan-add-row"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            width: "100%",
            padding: "7px 10px",
            borderRadius: 10,
            border: "1px dashed var(--border)",
            background: "transparent",
            color: "var(--text-muted)",
            cursor: "pointer",
            fontSize: 12,
            textAlign: "left",
          }}
        >
          <span style={{ fontSize: 15, lineHeight: 1, fontWeight: 500 }}>+</span>
          {t("chat.planNew")}
        </button>
      )}
    </div>
  );
}

const fieldStyle = {
  height: 28,
  borderRadius: 8,
  border: "1px solid var(--border)",
  background: "var(--bg)",
  color: "var(--text)",
  padding: "0 8px",
  fontSize: 12,
  fontFamily: "inherit",
} as const;

const quietButton = {
  border: "none",
  background: "transparent",
  color: "var(--text-muted)",
  cursor: "pointer",
  padding: "0 2px",
  fontSize: 15,
  lineHeight: 1,
  flexShrink: 0,
} as const;

function planStatusText(t: (key: string) => string, status: PlanSlotView["status"]): string {
  if (status === "sent") return t("chat.planStatus.sent");
  if (status === "busy") return t("chat.planStatus.busy");
  if (status === "missed") return t("chat.planStatus.missed");
  return t("chat.planStatus.waiting");
}

export function planErrorText(t: (key: string) => string, code: string): string {
  if (code === "empty") return t("chat.planError.empty");
  if (code === "long") return t("chat.planError.long");
  if (code === "full") return t("chat.planError.full");
  if (code === "time") return t("chat.planError.time");
  if (code === "past") return t("chat.planError.past");
  if (code === "missing") return t("chat.planError.missing");
  return t("chat.planError.time");
}

function statusColor(status: PlanSlotView["status"]): string {
  if (status === "sent") return "var(--success, #3d9a6a)";
  if (status === "busy") return "var(--warning, #c4892a)";
  if (status === "missed") return "var(--text-muted)";
  return "var(--accent)";
}
