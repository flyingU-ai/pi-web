import { createHmac } from "node:crypto";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ticketSecret } from "./admin-ticket";
import { currentWebAdmin, currentWebAdminBinding } from "./web-admin-scope";

const ENDPOINT = "http://127.0.0.1:8800/api/annotation-workspace/vision-tasks";
const RUN_ID = /^[0-9a-f]{32}$/;
const MODES = ["blank", "rdet", "repair"];
const STATES = ["PLANNING", "PLANNED", "RUNNING", "PAUSED", "BLOCKED", "FINISHED", "FINISHED_WITH_REVIEW"];
const objectId = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const target = Type.Object({
  task_id: Type.String({ minLength: 1, maxLength: 180, pattern: "\\S" }),
  sample_ids: Type.Optional(Type.Array(Type.String({ minLength: 1, pattern: "\\S" }), {
    minItems: 1, uniqueItems: true, description: "完整板号 task_id:板名。仅明确授权整个任务时才能省略。",
  })),
  ids: Type.Optional(Type.Array(objectId, { minItems: 1, uniqueItems: true })),
  exclude_ids: Type.Optional(Type.Array(objectId, { uniqueItems: true })),
}, { additionalProperties: false });
const parameters = Type.Object({
  action: Type.String({ enum: ["plan", "start", "status", "pause", "resume"] }),
  targets: Type.Optional(Type.Array(target, { minItems: 1, maxItems: 1000 })),
  modes: Type.Optional(Type.Array(Type.String({ enum: MODES }), { minItems: 1, uniqueItems: true })),
  workers: Type.Optional(Type.Integer({ minimum: 1, maximum: 6 })),
  run_id: Type.Optional(Type.String({ pattern: RUN_ID.source, description: "本会话 plan 返回的原始 run_id。" })),
}, { additionalProperties: false });

type Input = Static<typeof parameters>;

function validInput(input: unknown): input is Input {
  if (!Value.Check(parameters, input)) return false;
  const { action, targets, modes, workers, run_id } = input;
  if (action !== "plan") return !!run_id && !targets && !modes && workers === undefined;
  return !run_id && !!targets && !!modes && workers !== undefined && targets.every(({ sample_ids, ids, exclude_ids }) =>
    (!ids && !exclude_ids) || sample_ids?.length === 1);
}

function taskArgs(input: Input, toolCallId: string) {
  const { action, targets, modes, workers, run_id } = input;
  if (action !== "plan") return { action, run_id };
  if (!toolCallId || [...toolCallId].length > 512 || /[\p{C}\p{Z}]/u.test(toolCallId.replaceAll(" ", ""))) return;
  return {
    action,
    targets: targets?.map(({ task_id, sample_ids, ids, exclude_ids }) => ({ task_id, sample_ids, ids, exclude_ids })),
    modes, workers, request_id: toolCallId,
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Hold reasons can contain arbitrary text. Count unknown categories without echoing their names.
function counters(values: Record<string, unknown>, allowed: string[]) {
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(values)) {
    if (!count(value)) continue;
    const name = allowed.includes(key) ? key : "OTHER";
    result[name] = (result[name] ?? 0) + value;
  }
  return result;
}

function publicResult(data: unknown, expectedId?: string) {
  if (!record(data) || typeof data.run_id !== "string" || !RUN_ID.test(data.run_id)
    || (expectedId && data.run_id !== expectedId) || typeof data.state !== "string" || !STATES.includes(data.state)
    || !record(data.summary)) return;
  const source = data.summary;
  const summary: Record<string, unknown> = {};
  for (const key of ["total", "board_count", "workers", "verified", "sampled", "attempts", "needs_review", "remaining"]) {
    if (count(source[key])) summary[key] = source[key];
  }
  if (data.state === "PLANNED" && !count(summary.total)) return;
  if (Array.isArray(source.modes) && source.modes.length <= MODES.length && source.modes.every(m => MODES.includes(m))) {
    summary.modes = source.modes;
  }
  const reason = source.error_code || source.error;
  if (typeof reason === 'string' && ['WORKER_EXITED','READBACK_PENDING','READBACK_MISMATCH','VISUAL_REJECTED',
    'TASK_NOT_WRITABLE','VERSION_CHANGED','OBJECT_NOT_FOUND','DUPLICATE_BOARD','EXECUTOR_BUSY',
    'CROSS_BOARD_DISABLED','RELEASE_CHANGED','PLAN_CHANGED','BOARD_REQUIRED'].includes(reason)) summary.error = reason;
  if (record(source.counts)) summary.counts = counters(source.counts, [
    "PENDING", "RETRY_WAIT", "VISUAL", "APPROVED", "SENDING", "VERIFIED", "NEEDS_REVIEW", "INCOMPLETE",
  ]);
  if (record(source.skipped)) summary.skipped = counters(source.skipped, [
    "EXPLICIT_EXCLUSION", "PROTECTED", "HUMAN_OR_UNKNOWN", "UNKNOWN_SOURCE", "NOT_REQUESTED", "INVALID_CROP",
    "BOARD_SUBMITTED_OR_CLAIMED", "BOARD_UNRESOLVED_TRANSACTION", "NEEDS_RECROP", "L0_MISMATCH",
    "L2_NORMALIZATION_REQUIRED", "HUMAN_RECROP", "PAD_REVIEW", "EXCLUDED", "PAUSED_LEGACY", "INPUT_LIMIT",
  ]);
  return { run_id: data.run_id, state: data.state, revision: count(data.revision) ? data.revision : undefined, summary };
}

async function readResult(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 64 * 1024) {
      await reader.cancel();
      return;
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function failure(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

const INVALID = "参数无效。plan 只传 targets、modes、workers；其他动作只传原 run_id。";

export function createVisionTaskExtension(getSessionId: () => string, getOwner: () => string): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "vision_task",
      label: "PCBA OBB",
      exposure: "model-only",
      executionMode: "sequential",
      promptSnippet: "按用户的自然语言意图规划、执行或查询 PCBA OBB 任务。",
      description: "按用户自然语言意图下达 PCBA OBB 任务。plan 必传 targets、modes（blank 空白、rdet 预标、repair 修复 AI 标注）、workers（1–6）；ids 和 exclude_ids 只能指定单板。"
        + "plan 返回 PLANNING 后，用返回的原 run_id 短查 status，未完成时隔一段时间继续查，不要重复 plan。"
        + "只有用户明确要求执行，且 status 返回 PLANNED，核对 summary 数量、范围、模式和排除项与授权相符后，才可用原 ID 自动 start。仅预览则停在计划；范围不明、数量不符或为零时不得启动。"
        + "start、status、pause、resume 仅传 action 和 run_id，从本会话取得，无需用户手填 ID。RUNNING 未完成，继续用 status 查进度。仅按用户明确要求恢复，禁止自动扩大授权、覆盖人工/GT 或直接写标注。",
      parameters,
      prepareArguments(args) {
        // Pi otherwise drops optional nulls before validation, potentially widening a selection.
        if (!validInput(args)) throw new Error(INVALID);
        return args;
      },
      async execute(toolCallId, input, signal) {
        try {
          const binding = currentWebAdminBinding();
          if (!binding || currentWebAdmin() !== "flyingu" || getOwner() !== "flyingu") {
            return failure("当前会话未获授权，请从标注平台重新登录。");
          }
          const chat = getSessionId();
          const secret = ticketSecret();
          if (!secret || typeof chat !== "string" || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(chat)) {
            return failure("会话不可用。");
          }
          // tool_call hooks can mutate arguments after Pi's schema check.
          const args = validInput(input) && taskArgs(input, toolCallId);
          if (!args) return failure(INVALID);
          const body = Buffer.from(JSON.stringify({ binding, chat, timestamp: Math.floor(Date.now() / 1000), ...args }), "utf8");
          if (body.length > 1024 * 1024) return failure("请求过大，请核对范围。");
          const signature = createHmac("sha256", secret).update("vision-task-v1\n").update(body).digest("hex");
          const timeout = AbortSignal.timeout(10_000);
          signal?.throwIfAborted();
          const response = await fetch(ENDPOINT, {
            method: "POST", redirect: "error", credentials: "omit", cache: "no-store",
            headers: { "Content-Type": "application/json", "X-Vision-Signature": signature },
            body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          });
          if (!response.ok) {
            await response.body?.cancel();
            return failure(`平台拒绝任务请求（HTTP ${response.status}），请核对授权、范围及任务状态。`);
          }
          const result = publicResult(await readResult(response), input.run_id);
          if (!result) return failure("任务响应无效，请勿自动执行。");
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: undefined };
        } catch {
          // Never pass through transport errors, response bodies, or abort reasons.
          return failure("任务请求未确认，请核对原任务状态，勿重复下达。");
        }
      },
    });
  };
}
