// Fake Cloud Tasks enqueuer for tests (functions/src/lib/tasks.ts setTaskEnqueuer).
import { db } from "../src/lib/firebase";
import { setTaskEnqueuer, TaskAlreadyExistsError, type QueueName } from "../src/lib/tasks";

export interface FakeTask {
  queue: QueueName;
  payload: Record<string, any>;
  id: string;
  scheduleTime?: Date;
  /** The doc's intent gen as read at enqueue time (proves the intent was committed BEFORE the enqueue). */
  docIntentGenAtEnqueue?: number | null;
}

export const tasks: FakeTask[] = [];
const usedIds = new Set<string>();
let failing = false;

export function useFakeTasks() {
  tasks.length = 0;
  usedIds.clear();
  failing = false;
  setTaskEnqueuer({
    async enqueue(queue, payload, opts) {
      if (failing) throw new Error("tasks unavailable");
      if (usedIds.has(opts.id)) throw new TaskAlreadyExistsError(opts.id);
      usedIds.add(opts.id);
      let gen: number | null = null;
      if (typeof payload.path === "string") gen = ((await db.doc(payload.path).get()).get("intent.gen") as number | undefined) ?? null;
      tasks.push({ queue, payload, id: opts.id, scheduleTime: opts.scheduleTime, docIntentGenAtEnqueue: gen });
    },
  });
}

/** Mark a task id as already used (Cloud Tasks remembers ids for ~24h). */
export const markUsed = (id: string) => usedIds.add(id);
export const setTasksFailing = (v: boolean) => {
  failing = v;
};
export const tasksOf = (kind: string) => tasks.filter((t) => t.payload.kind === kind);
