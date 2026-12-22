import { isRateLimited, type subagentTarget } from "./subagent-scheduler";

export type SubagentQueueState = "queued" | "running";
type Run<T> = (reportError: (error: unknown) => void) => Promise<T>;

interface Pool {
  active: number;
  limit: number;
  lastParent?: string;
  backoff: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface QueueItem {
  pool: Pool;
  start(): void;
}

interface ParentQueue {
  limit: number;
  active: number;
  items: QueueItem[];
}

export interface EnqueuedSubagent<T> {
  promise: Promise<T>;
  cancel(): boolean;
}

/** Acquire both slots together. Each endpoint rotates through eligible parent FIFOs. */
export class SubagentQueue<T> {
  private readonly parents = new Map<string, ParentQueue>();
  private readonly pools = new Map<string, Pool>();
  private pumping = false;

  enqueue(
    parentId: string,
    limit: number,
    run: Run<T>,
    onState: (state: SubagentQueueState) => void,
    onCancel?: () => void | Promise<void>,
    target: ReturnType<typeof subagentTarget> = { key: "", limit: Infinity },
  ): EnqueuedSubagent<T> {
    onState("queued");
    const parent: ParentQueue = this.parents.get(parentId) ?? { limit, active: 0, items: [] };
    parent.limit = Math.max(1, Math.floor(limit) || 1);
    this.parents.set(parentId, parent);
    const pool: Pool = this.pools.get(target.key) ?? { active: 0, limit: target.limit, backoff: 0 };
    pool.limit = Math.min(pool.limit, target.limit);
    this.pools.set(target.key, pool);

    let item!: QueueItem;
    let cancel!: () => boolean;
    const promise = new Promise<T>((resolve, reject) => {
      item = {
        pool,
        start: () => {
          parent.active++;
          pool.active++;
          this.execute(pool, run, onState).finally(() => {
            parent.active--;
            pool.active--;
            this.pump();
          }).then(resolve, reject);
        },
      };
      cancel = () => {
        const index = parent.items.indexOf(item);
        if (index < 0) return false;
        parent.items.splice(index, 1);
        (async () => onCancel?.())().then(() => resolve(undefined as T), reject);
        this.pump();
        return true;
      };
    });
    parent.items.push(item);
    this.pump();
    return { promise, cancel };
  }

  private async execute(pool: Pool, run: Run<T>, onState: (state: SubagentQueueState) => void): Promise<T> {
    let limited = false;
    const reportError = (error: unknown) => {
      if (limited || !isRateLimited(error)) return;
      limited = true;
      // Delay new work only. A failed run may already have performed writes.
      pool.backoff = Math.min(30_000, pool.backoff * 2 || 1000);
      clearTimeout(pool.timer);
      pool.timer = setTimeout(() => {
        pool.timer = undefined;
        this.pump();
      }, pool.backoff);
    };
    try {
      onState("running");
      const result = await run(reportError);
      if (!limited && !pool.timer) pool.backoff = 0;
      return result;
    } catch (error) {
      reportError(error);
      throw error;
    }
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      let started;
      do {
        started = false;
        const ids = [...this.parents.keys()];
        for (const pool of this.pools.values()) {
          if (pool.timer || pool.active >= pool.limit) continue;
          const last = pool.lastParent === undefined ? -1 : ids.indexOf(pool.lastParent);
          for (let i = 1; i <= ids.length; i++) {
            const id = ids[(last + i) % ids.length];
            const parent = this.parents.get(id)!;
            if (parent.active >= parent.limit || parent.items[0]?.pool !== pool) continue;
            pool.lastParent = id;
            started = true;
            parent.items.shift()!.start();
            break;
          }
        }
      } while (started);
      const waiting = new Set<Pool>();
      for (const [id, parent] of this.parents) {
        if (!parent.active && !parent.items.length) this.parents.delete(id);
        for (const item of parent.items) waiting.add(item.pool);
      }
      for (const [key, pool] of this.pools) {
        if (!pool.active && !waiting.has(pool) && !pool.timer) this.pools.delete(key);
      }
    } finally {
      this.pumping = false;
    }
  }
}
