"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { adminFetchInit } from "@/lib/web-admin-client";
import s from "./SwarmDraftInline.module.css";

type Mode = { sessionId: string; enabled: boolean; maxConcurrency: number };
type Draft = { id: number; text: string; context: string; targets: string };

async function post(url: string, body: object) {
  const res = await fetch(url, adminFetchInit({
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "请求失败");
  return data;
}

export function useSwarmDraft(sessionId: string | undefined, clearInput: () => void, selection?: string) {
  const [max, setMax] = useState(0);
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState("");
  const generation = useRef(0);
  const reset = useCallback(() => {
    generation.current++;
    setDraft(undefined);
    setError("");
    setPending("");
  }, []);

  useLayoutEffect(() => {
    setMax(0);
    reset();
    if (!sessionId) return;
    function onMode(event: Event) {
      const mode = (event as CustomEvent<Mode>).detail;
      if (mode?.sessionId !== sessionId) return;
      if (!mode.enabled) reset();
      setMax(mode.enabled ? Math.max(1, Math.floor(mode.maxConcurrency || 1)) : 0);
    }
    window.addEventListener("pi:swarm-mode", onMode);
    return () => {
      generation.current++;
      window.removeEventListener("pi:swarm-mode", onMode);
    };
  }, [sessionId, reset]);

  useLayoutEffect(() => { reset(); }, [selection, reset]);
  const url = `/api/sessions/${encodeURIComponent(sessionId ?? "")}/swarm`;
  const generate = useCallback(async (text: string) => {
    const id = ++generation.current;
    setPending(text);
    setError("");
    try {
      const data = await post(`${url}/draft`, { text, selection });
      if (generation.current !== id) return;
      setDraft({ id, text, context: data.context, targets: data.targets.join("\n") });
      setPending("");
    } catch (e) {
      if (generation.current === id) setError((e as Error).message);
    }
  }, [url, selection]);
  const interceptSwarm = useCallback((msg: string, images: number) => {
    if (!max || !/^\/swarm(?:\s|$)/.test(msg)) return false;
    if (pending && !error) return true;
    if (draft || pending) {
      setError("请先处理或关闭当前分工单，新要求已保留在输入框。");
      return true;
    }
    if (selection !== undefined && (!selection.trim() || selection.length > 12000)) {
      setError('选区为空或超过 12000 字，请重新选择。');
      return true;
    }
    const text = msg.slice(6).trim();
    if (images || !text || text.length > 6000) {
      setError(images ? "拟单仅支持文字，请先移除图片。" : "请在 /swarm 后输入 1–6000 字的分工要求。");
      return true;
    }
    // Consume only this submission, never the value present when the model replies.
    clearInput();
    void generate(text);
    return true;
  }, [max, draft, pending, error, clearInput, generate, selection]);
  const swarmInline = sessionId && max > 0 && (draft || pending || error) ? (
    <section className={s.inline} aria-label="Swarm 分工单" onKeyDown={e => e.stopPropagation()}>
      {draft ? <SwarmDraftInline key={draft.id} draft={draft} max={max} sessionId={sessionId} url={url}
        close={() => { if (generation.current === draft.id) reset(); }} /> : (
        <header>
          <span role="status" title={pending}>{pending && !error ? "父模型拟单中…" : pending || "Swarm"}</span>
          {pending && error && <button type="button" onClick={() => void generate(pending)}>重试</button>}
          <Close onClick={reset} />
        </header>
      )}
      {error && <div role="alert">{error}</div>}
    </section>
  ) : null;
  return { interceptSwarm, swarmInline, swarmEnabled: max > 0 };
}

function Close({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return <button type="button" disabled={disabled} title="关闭分工单" aria-label="关闭分工单" onClick={onClick}><X size={14} /></button>;
}

type Props = { draft: Draft; max: number; sessionId: string; url: string; close: () => void };

function SwarmDraftInline({ draft, max, sessionId, url, close }: Props) {
  const [context, setContext] = useState(draft.context);
  const [targets, setTargets] = useState(draft.targets);
  const [limit, setLimit] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef({ signature: "", key: "" });
  const concurrency = Math.min(limit, max);
  const tasks = targets.split("\n").map(t => t.trim()).filter(Boolean);
  const valid = context.trim() && context.length <= 16000 && tasks.length > 0 && tasks.length <= 100
    && tasks.every(t => t.length <= 4000) && new Set(tasks).size === tasks.length;

  async function dispatch(trial: boolean) {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    try {
      const payload = { action: "create", title: draft.text.split("\n")[0].slice(0, 54), context, tasks, concurrency, confirmed: true, trial };
      const signature = JSON.stringify(payload);
      if (request.current.signature !== signature) request.current = { signature, key: crypto.randomUUID() };
      await post(url, { ...payload, key: request.current.key });
      close();
      window.dispatchEvent(new CustomEvent("pi:swarm-refresh", { detail: { sessionId } }));
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return <>
    <header><span title={draft.text}>分工单 · {draft.text}</span><Close disabled={busy} onClick={close} /></header>
    <details>
      <summary title={context}>核对分工 · {tasks.length} 项 · {tasks.slice(0,2).join('、') || '未指定范围'}{tasks.length>2?'…':''}</summary>
      <label>共享上下文<textarea rows={2} disabled={busy} maxLength={16000} value={context} onChange={e => setContext(e.target.value)} /></label>
    <label>目标 · 每行一个会话（{tasks.length}/100）<textarea rows={3} disabled={busy} value={targets} onChange={e => setTargets(e.target.value)} /></label>
    </details>
    <small>{context.length > 16000 ? '共享上下文超过 16000 字，请缩短后再分派。' : valid ? "普通会话权限，可能修改文件。试跑仅启动首项。" : "请填写共享上下文和 1–100 个不同目标，每项不超过 4000 字。"}</small>
    {error && <div role="alert">{error}</div>}
    <footer>
      <label>并发 <select disabled={busy} value={concurrency} onChange={e => setLimit(Number(e.target.value))}>
        {Array.from({ length: max }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
      </select></label>
      {tasks.length > 1 && <button type="button" disabled={busy || !valid} onClick={() => void dispatch(true)}>先试一个</button>}
      <button type="button" className={s.primary} disabled={busy || !valid} onClick={() => void dispatch(false)}>{busy ? "派发中…" : "确认分派"}</button>
    </footer>
  </>;
}
