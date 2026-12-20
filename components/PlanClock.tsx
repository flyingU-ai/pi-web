"use client";

import { useI18n } from "@/hooks/useI18n";

export interface PlanSlotView {
  id: string;
  text: string;
  at: string;
  status: "waiting" | "sent" | "missed" | "busy";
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

/** Time and the Plan switch, kept inside the composer. The text stays in the message box. */
export function PlanBar({
  date,
  time,
  onDate,
  onTime,
  onTurnOff,
  slots,
  onRemove,
  error,
  extraOn,
}: {
  date: string;
  time: string;
  onDate: (value: string) => void;
  onTime: (value: string) => void;
  onTurnOff: () => void;
  slots: PlanSlotView[];
  onRemove: (id: string) => void;
  error: string;
  extraOn: boolean;
}) {
  const { t } = useI18n();
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 8 }}>
      <input
        type="date"
        value={date}
        min={shanghaiToday()}
        aria-label={t("chat.planDate")}
        onChange={(event) => onDate(event.target.value)}
        style={fieldStyle}
      />
      <input
        type="time"
        value={time}
        step={60}
        aria-label={t("chat.planTime")}
        onChange={(event) => onTime(event.target.value)}
        style={fieldStyle}
      />
      <button
        type="button"
        role="switch"
        aria-checked
        title={t("chat.planClose")}
        onClick={onTurnOff}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          height: 28,
          padding: "0 8px 0 6px",
          borderRadius: 8,
          border: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)",
          background: "transparent",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: 12,
        }}
      >
        <span
          aria-hidden
          style={{
            width: 26,
            height: 14,
            borderRadius: 99,
            background: "var(--accent)",
            position: "relative",
            flexShrink: 0,
          }}
        >
          <span
            style={{
              position: "absolute",
              top: 2,
              right: 2,
              width: 10,
              height: 10,
              borderRadius: 99,
              background: "var(--bg)",
            }}
          />
        </span>
        {t("chat.plan")}
      </button>
      {slots.map((slot) => (
        <span key={slot.id} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, color: "var(--text-muted)" }}>
          <span style={{ width: 6, height: 6, borderRadius: 99, background: statusColor(slot.status) }} />
          {shanghaiClock(slot.at)} · {planStatusText(t, slot.status)}
          {slot.status === "waiting" && (
            <button type="button" onClick={() => onRemove(slot.id)} aria-label={t("chat.planRemove")} style={quietButton}>
              ×
            </button>
          )}
        </span>
      ))}
      {error && <span style={{ fontSize: 12, color: "var(--error, #c45c26)" }}>{error}</span>}
      {extraOn && <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("chat.planExtraOn")}</span>}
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
  padding: 0,
  fontSize: 14,
  lineHeight: 1,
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
  return t("chat.planError.time");
}

function statusColor(status: PlanSlotView["status"]): string {
  if (status === "sent") return "var(--success, #3d9a6a)";
  if (status === "busy") return "var(--warning, #c4892a)";
  if (status === "missed") return "var(--text-muted)";
  return "var(--accent)";
}
