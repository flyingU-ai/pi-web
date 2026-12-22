"use client";

import { useState } from "react";
import { CalendarClock, Check, ChevronDown, Clock3, History, Pause, Pencil, Play, Plus, Trash2, X } from "lucide-react";
import { useI18n } from "@/hooks/useI18n";

export interface PlanSlotView {
  id: string;
  title?: string;
  titleSource?: "manual" | "auto" | "fallback";
  text: string;
  at: string;
  status: "waiting" | "sent" | "missed" | "busy" | "sending" | "uncertain";
  attemptId?: string;
}

export interface PlanEditorPatch {
  title: string;
  titleSource: NonNullable<PlanSlotView["titleSource"]>;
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
  const hour = Number(get("hour")) + 1;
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

type Draft = { original?: PlanSlotView; title: string; text: string; date: string; time: string };
type Result = Promise<string | null>;
export interface PlanActions {
  onPlanAdd?: (patch: PlanEditorPatch) => Result;
  onPlanUpdate?: (id: string, patch: PlanEditorPatch) => Result;
  onPlanToggle?: (on: boolean) => Result;
  onPlanRemove?: (id: string) => Result;
  onPlanClear?: () => Result;
  onPlanResolve?: (id: string, attemptId: string, result: "sent" | "missed") => Result;
}

export function PlanBar({ slots, on, extraOn, onPlanAdd, onPlanUpdate, onPlanToggle, onPlanRemove, onPlanClear, onPlanResolve }:
  Required<Omit<PlanActions, "onPlanResolve">> & Pick<PlanActions, "onPlanResolve"> & {
  slots: PlanSlotView[]; on: boolean; extraOn?: boolean;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [rename, setRename] = useState(false);
  const [picker, setPicker] = useState(false);
  const [history, setHistory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const waiting = slots.filter(s => s.status === "waiting").sort((a,b) => Date.parse(a.at) - Date.parse(b.at));
  const pending = slots.filter(s => s.status === "sending" || s.status === "uncertain");
  const past = slots.filter(s => s.status === "sent" || s.status === "missed" || s.status === "busy").reverse();
  const original = draft?.original;
  const editing = original?.status === "waiting";
  function open(slot?: PlanSlotView) {
    const when = slot?.status === "waiting" ? shanghaiParts(slot.at) : shanghaiNextHour();
    setDraft({ original: slot, title: slot ? slotTitle(slot) : "", text: slot?.text ?? "", ...when });
    setRename(false); setPicker(false); setError("");
  }
  async function run(action: () => Result) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const code = await action();
      if (code) setError(planErrorText(t, code));
      else setDraft(null);
    } catch { setError(t("chat.planNetwork")); }
    finally { setBusy(false); }
  }
  function save() {
    if (!draft || busy || !draft.text.trim()) return;
    const at = shanghaiInstant(draft.date, draft.time);
    if (!at || Date.parse(at) <= Date.now()) return setError(t("chat.planError.past"));
    const text = draft.text.trim();
    const title = draft.title.trim();
    const manual = title && (title !== original?.title || (original?.titleSource ?? "manual") === "manual");
    const keep = title && original?.text === text && original?.titleSource === "auto";
    const patch: PlanEditorPatch = { at, text, title: manual || keep ? title : derivePlanTitle(text),
      titleSource: manual ? "manual" : keep ? "auto" : "fallback" };
    void run(() => editing ? onPlanUpdate(original.id, patch) : onPlanAdd(patch));
  }
  const time = draft && shanghaiInstant(draft.date, draft.time);
  const today = shanghaiToday();
  const tomorrow = shanghaiToday(new Date(Date.now() + 86400000));
  const paused = !on && waiting.length > 0;
  return <fieldset className="plan-v3" disabled={busy} aria-label={t("chat.plan")}>
    <div className="pv-head">
      <CalendarClock size={15}/><strong>{draft ? (editing ? t("chat.planUpdate") : t("chat.planNew")) : t("chat.plan")}</strong>
      <span>{waiting.length}/8</span>
      {paused && <span className="pv-warn">{t("chat.planPaused")}</span>}
      <span className="pv-grow"/>
      {!draft && <>
        {!!past.length && <button aria-pressed={history} onClick={() => setHistory(!history)} title={t("chat.planHistory")}><History size={15}/>{past.length}</button>}
        {!!waiting.length && <>
          <button onClick={() => void run(() => onPlanToggle(!on))}>{on ? <Pause size={14}/> : <Play size={14}/>}{t(on ? "chat.planPause" : "chat.planResume")}</button>
          <button title={t("chat.planClear")} onClick={() => { if (window.confirm(t("chat.planClearConfirm"))) void run(onPlanClear); }}><Trash2 size={14}/></button>
        </>}
      </>}
      {draft && <button title={t("chat.planSubject")} aria-pressed={rename} onClick={() => setRename(!rename)}><Pencil size={14}/>{t("chat.planSubject")}</button>}
    </div>
    {pending.map(s => <div key={s.id} role="status">
      <details>
        <summary className="pv-warn">{planStatusText(t, s.status)} · {shanghaiClock(s.at)} · {slotTitle(s)}</summary>
        <div style={{whiteSpace:"pre-wrap", overflowWrap:"anywhere"}}>{s.text}</div>
      </details>
      {!draft && s.status === "uncertain" && onPlanResolve && s.attemptId &&
        (["sent", "missed"] as const).map(result => {
          const label = t(result === "sent" ? "chat.planConfirmSent" : "chat.planConfirmMissed");
          return <button key={result} type="button" onClick={() => {
            if (window.confirm(`${label}\n${shanghaiClock(s.at)} · ${slotTitle(s)}`)) {
              void run(() => onPlanResolve(s.id, s.attemptId!, result));
            }
          }}>{label}</button>;
        })}
    </div>)}
    {draft ? <div className="pv-editor" onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
      if (e.key === "Escape") { e.stopPropagation(); if (picker) setPicker(false); else { setDraft(null); setError(""); } }
    }}>
      {rename && <input maxLength={120} className="pv-name" aria-label={t("chat.planSubject")} placeholder={t("chat.planAuto")} value={draft.title} onChange={e => setDraft({...draft, title:e.target.value})}/>}
      <textarea autoFocus rows={3} aria-label={t("chat.planContent")} placeholder={t("chat.planContentPlaceholder")} value={draft.text} onChange={e => setDraft({...draft, text:e.target.value})}/>
      {picker && <div className="pv-picker">
        {[30,60].map(m => <button key={m} onClick={() => {setDraft({...draft,...shanghaiParts(new Date(Date.now()+m*60000))}); setPicker(false);}}>+{m} min</button>)}
        {[[today,"18:00","chat.planToday"],[tomorrow,"09:00","chat.planTomorrow"]].map(([date,clock,label]) =>
          <button key={date} disabled={Date.parse(shanghaiInstant(date,clock)) <= Date.now()} onClick={() => {setDraft({...draft,date,time:clock}); setPicker(false);}}>{t(label)} {clock}</button>)}
        <input type="date" aria-label={t("chat.planDate")} min={today} value={draft.date} onChange={e => setDraft({...draft,date:e.target.value})}/>
        <input type="time" aria-label={t("chat.planTime")} value={draft.time} onChange={e => setDraft({...draft,time:e.target.value})}/>
      </div>}
      <div className="pv-actions">
        <button aria-expanded={picker} onClick={() => setPicker(!picker)}><Clock3 size={14}/>{time ? shanghaiClock(time) : t("chat.planTime")} · {t("chat.planNow")}<ChevronDown size={13}/></button>
        <span className="pv-grow"/>
        <button onClick={() => {setDraft(null); setError("");}}>{t("chat.planCancel")}</button>
        <button className="pv-save" disabled={!draft.text.trim()} onClick={save}><Check size={14}/>{t(editing ? "chat.planUpdate" : "chat.planAdd")}</button>
      </div>
      {extraOn && <small>{t("chat.planExtraOn")}</small>}
    </div> : <>
      <div className="pv-list">
        {(history ? past : waiting).map(s => <div key={s.id} className="pv-row">
          <button className="pv-main" title={s.text} onClick={() => open(s)}>
            <i style={{background:paused && !history ? "var(--text-muted)" : statusColor(s.status)}}/>
            <time>{shanghaiClock(s.at)}</time><strong>{slotTitle(s)}</strong>
            {history && <span>{planStatusText(t,s.status)}</span>}
          </button>
          {!history && <button title={t("chat.planRemove")} onClick={() => void run(() => onPlanRemove(s.id))}><X size={14}/></button>}
        </div>)}
      </div>
      <button className="pv-add" disabled={waiting.length>=8} onClick={() => {setHistory(false);open();}}><Plus size={15}/>{t("chat.planNew")}</button>
    </>}
    {error && <div role="alert">{error}</div>}
  </fieldset>;
}

function planStatusText(t: (key: string) => string, status: PlanSlotView["status"]): string {
  if (status === "sending") return t("chat.planStatus.sending");
  if (status === "uncertain") return t("chat.planStatus.uncertain");
  if (status === "sent") return t("chat.planStatus.sent");
  if (status === "busy") return t("chat.planStatus.busy");
  if (status === "missed") return t("chat.planStatus.missed");
  return t("chat.planStatus.waiting");
}

export function planErrorText(t: (key: string) => string, code: string): string {
  if (code === "changed") return t("chat.planError.changed");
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
