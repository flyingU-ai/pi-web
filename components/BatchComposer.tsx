"use client";

import { useState, type FormEvent } from "react";
import { Clock3, FilePenLine, Layers, ListChecks, Play } from "lucide-react";
import { beijingStart, taskBatches } from "../lib/task-batches";
import s from "./BatchComposer.module.css";

type Props = {
  busy: boolean;
  onCreate: (p: { title: string; tasks: string[]; concurrency: number; at?: string }) => Promise<boolean>;
};

const initial = {
  title: "", instruction: "", paths: "", lines: "", size: "5", concurrency: "1", scheduled: false, time: "",
};

export function BatchComposer({ busy, onCreate }: Props) {
  const [batch, setBatch] = useState(true);
  const [draft, setDraft] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const { title, instruction, paths, lines, size, scheduled, time } = draft;
  const concurrency = Number(draft.concurrency);
  const plan = taskBatches(batch ? { instruction, paths, size: Number(size) } : { lines });
  const validLimit = Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 3;
  const ready = title.trim() && (!batch || instruction.trim()) && plan.tasks.length && validLimit && (!scheduled || time);

  function update(change: Partial<typeof initial>) {
    setError("");
    setDraft({ ...draft, ...change });
  }

  function example() {
    update(batch ? {
      title: "样本完整性复核", instruction: "检查必填字段和日期格式，列出异常项。",
      paths: "samples/01.json\nsamples/02.json\nsamples/03.json\nsamples/04.json\nsamples/05.json",
      size: "2", concurrency: "2",
    } : { title: "文档复核", lines: "核对 README 中的安装步骤\n检查 docs 目录中的失效链接" });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || busy || pending) return;
    const at = scheduled ? beijingStart(time) : undefined;
    if (scheduled && !at) return setError("请选择未来的北京时间");
    setPending(true);
    setError("");
    try {
      if (await onCreate({ title: title.trim(), tasks: plan.tasks, concurrency, ...(at && { at }) })) {
        setDraft(initial);
      } else setError("调度未启动，请重试");
    } catch {
      setError("调度未启动，请重试");
    } finally {
      setPending(false);
    }
  }

  return <form className={s.form} onSubmit={submit}>
    <fieldset disabled={busy || pending}>
      <div className={s.modes}>
        <button type="button" aria-pressed={batch} onClick={() => { setBatch(true); setError(""); }}>
          <Layers size={15} />按清单分批
        </button>
        <button type="button" aria-pressed={!batch} onClick={() => { setBatch(false); setError(""); }}>
          <ListChecks size={15} />逐行独立任务
        </button>
      </div>
      <div className={s.row}>
        <span>调度名称</span>
        <button type="button" onClick={example}><FilePenLine size={14} />填入示例</button>
      </div>
      <input aria-label="调度名称" maxLength={120} required placeholder="例如：样本完整性复核"
        value={title} onChange={e => update({ title: e.target.value })} />
      {batch ? <>
        <label>共同指令<textarea required rows={2} value={instruction} placeholder="每批需要复核什么？"
          onChange={e => update({ instruction: e.target.value })} /></label>
        <label>样本路径<textarea required rows={4} spellCheck={false} value={paths} placeholder="每行一个路径，自动去重"
          onChange={e => update({ paths: e.target.value })} /></label>
      </> : <label>独立任务<textarea required rows={6} value={lines} placeholder="每行一条任务，最多 200 条"
        onChange={e => update({ lines: e.target.value })} /></label>}
      <div className={s.row}>
        {batch && <label>每批数量<input type="number" required min={1} value={size}
          onChange={e => update({ size: e.target.value })} /></label>}
        <label>并发上限<input type="number" required min={1} max={3} value={draft.concurrency}
          onChange={e => update({ concurrency: e.target.value })} /></label>
      </div>
      <output className={s.summary}>
        {batch ? `${plan.count} 个样本${plan.duplicates ? `（去重 ${plan.duplicates} 条）` : ""} · ${plan.tasks.length} 批` : `${plan.tasks.length} 条任务`}
        {` · 并发上限 ${validLimit ? concurrency : "1–3"}`}
      </output>
      <label className={s.schedule}><input type="checkbox" checked={scheduled}
        onChange={e => update({ scheduled: e.target.checked })} /><Clock3 size={14} />定时启动</label>
      {scheduled && <label>北京时间<input type="datetime-local" required value={time}
        onChange={e => update({ time: e.target.value })} /></label>}
      {(plan.error || !validLimit || error) && <div role="alert" className={s.error}>
        {plan.error || (!validLimit ? "并发上限须为 1–3 的整数" : error)}
      </div>}
      <button className={s.start} type="submit" disabled={!ready}><Play size={15} />启动调度</button>
    </fieldset>
  </form>;
}
