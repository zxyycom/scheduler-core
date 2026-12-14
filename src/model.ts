export type StateOptions = {
  limits?: Readonly<Record<string, number>>;
  conditions?: Readonly<Record<string, boolean>>;
  maxParallel?: number | null;
};

export type Task = {
  id: string;
  priority?: number;
  dependsOn?: readonly string[];
  observes?: readonly string[];
  requires?: readonly string[];
  mutex?: readonly string[];
  uses?: Readonly<Record<string, number>>;
};

export type Edit = {
  add?: readonly Task[];
  update?: readonly Task[];
  remove?: readonly string[];
};

export const relations = Object.freeze(["dependsOn", "observes", "requires", "mutex", "uses"] as const);
export type Relation = typeof relations[number];
export type Definition = Readonly<Required<Task>>;
export type Status = "pending" | "paused" | "running" | "succeeded" | "failed" | "blocked" | "stopped";
export type Query = { status?: Status } & Partial<Record<Relation, string>>;
export type Entry = { task: Definition; order: number; status: Status; run: string | null };

export type Snapshot = Required<StateOptions> & {
  version: 1;
  lastRun: number;
  retired: string[];
  tasks: Entry[];
};

export type Reason =
  | { kind: "status"; status: Status }
  | { kind: "dependsOn" | "observes"; id: string; status: Status }
  | { kind: "condition"; name: string }
  | { kind: "mutex"; name: string; owner: string }
  | { kind: "global"; used: number; limit: number }
  | { kind: "quota"; name: string; used: number; limit: number; amount: number };

export function record(value: unknown, fields?: readonly string[], exact = false): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError("Expected a plain object");
  }
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !property?.enumerable || !("value" in property) ||
        (fields && !fields.includes(key))) {
      throw new TypeError(`Unexpected field ${String(key)}`);
    }
    result[key] = property.value;
  }
  if (exact && fields) {
    for (const key of fields) {
      if (result[key] === undefined) throw new TypeError(`Missing field ${key}`);
    }
  }
  return result;
}

export function items(value: unknown): unknown[] {
  if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) {
    throw new TypeError("Expected a dense array");
  }
  const copy: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = Object.getOwnPropertyDescriptor(value, i);
    if (!item?.enumerable || !("value" in item)) throw new TypeError(`Invalid array item ${i}`);
    copy.push(item.value);
  }
  return copy;
}

export function name(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("Expected a non-empty name");
  return value;
}

export function integer(value: unknown, field: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`Invalid ${field}: expected a safe integer >= ${minimum}`);
  }
  return value === 0 ? 0 : value;
}

function flag(value: unknown, key: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`Invalid boolean for ${key}`);
  return value;
}

function amounts(value: unknown, minimum: number): Record<string, number> {
  return Object.fromEntries(Object.entries(record(value)).map(([key, n]) => [
    name(key), integer(n, `quota ${key}`, minimum),
  ]));
}

export function options(value: unknown): Required<StateOptions> {
  const { limits = {}, conditions = {}, maxParallel = null } = record(value, ["limits", "conditions", "maxParallel"]);
  return {
    limits: amounts(limits, 0),
    conditions: Object.fromEntries(Object.entries(record(conditions)).map(([k, v]) => [name(k), flag(v, k)])),
    maxParallel: maxParallel === null ? null : integer(maxParallel, "maxParallel"),
  };
}

const taskFields = ["id", "priority", ...relations];

export function definition(input: unknown, base?: Definition, exact = false): Definition {
  const raw = record(input, taskFields, exact);
  const {
    id, priority = 0, dependsOn = [], observes = [], requires = [], mutex = [], uses = {},
  } = { ...base, ...raw };
  return Object.freeze({
    id: name(id),
    priority: integer(priority, "priority", Number.MIN_SAFE_INTEGER),
    dependsOn: Object.freeze(items(dependsOn).map(name)),
    observes: Object.freeze(items(observes).map(name)),
    requires: Object.freeze(items(requires).map(name)),
    mutex: Object.freeze(items(mutex).map(name)),
    uses: Object.freeze(amounts(uses, 1)),
  });
}

export function waiting(status: Status) {
  return status === "pending" || status === "paused";
}

export function unsuccessful(status: Status) {
  return status === "failed" || status === "stopped" || status === "blocked";
}

export function statusOf(value: unknown): Status {
  switch (value) {
    case "pending": case "paused": case "running": case "succeeded":
    case "failed": case "blocked": case "stopped": return value;
    default: throw new TypeError("Invalid task status");
  }
}

// Validate the changed paths against the final graph, including both edge kinds.
// For pure appends no old task can point back into the new group.
export function validateEdges(
  changes: Map<string, Definition>,
  current: Map<string, Entry>,
  removed: Set<string>,
) {
  const roots = new Set<string>();
  let editedEdges = false;
  for (const [id, task] of changes) {
    const previous = current.get(id)?.task;
    // Restore also needs isolated vertices in postorder to check their status.
    if (!previous) roots.add(id);
    const before = new Set(previous && [...previous.dependsOn, ...previous.observes]);
    for (const target of [...task.dependsOn, ...task.observes]) {
      if (removed.has(target) || (!changes.has(target) && !current.has(target))) {
        throw new RangeError(`${id} references missing task ${target}`);
      }
      if (!before.has(target)) {
        roots.add(id);
        if (previous) editedEdges = true;
      }
    }
  }
  const done = new Set<string>();
  const visiting = new Set<string>();
  for (const root of roots) {
    const stack = [{ id: root, exit: false }];
    while (stack.length) {
      const { id, exit } = stack.pop()!;
      if (exit) {
        visiting.delete(id);
        done.add(id);
        continue;
      }
      if (done.has(id) || (!editedEdges && !changes.has(id))) continue;
      if (visiting.has(id)) throw new RangeError(`Task cycle through ${id}`);
      visiting.add(id);
      stack.push({ id, exit: true });
      const task = changes.get(id) ?? current.get(id)!.task;
      for (const target of [...task.dependsOn, ...task.observes]) {
        stack.push({ id: target, exit: false });
      }
    }
  }
  return done;
}

// Ordering is local to a branch. Only the complete token identifies an execution.
const runPattern = /^[1-9][0-9]{0,15}:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function ordinal(run: string): number {
  return Number.parseInt(run, 10);
}

export function validateHistory(tasks: Map<string, Entry>, postorder: Set<string>) {
  // A stopped task has no run. A blocked task inherits the earliest possible
  // failure from its prerequisites, including transitive failures.
  const earliestRun = new Map<string, number>();
  const lastLockUse = new Map<string, number>();
  for (const id of postorder) {
    const { task, status, run } = tasks.get(id)!;
    if (status === "stopped") continue;
    let earliest = Infinity;
    for (const key of task.dependsOn) {
      const other = tasks.get(key)!;
      if (unsuccessful(other.status)) {
        earliest = Math.min(earliest, earliestRun.get(key) ?? 0);
      }
    }
    if ((status === "blocked") !== Number.isFinite(earliest)) {
      throw new Error(`Inconsistent dependency result for ${id}`);
    }
    if (status === "blocked") earliestRun.set(id, earliest);
    if (run === null) continue;
    const sequence = ordinal(run);
    earliestRun.set(id, sequence);
    for (const key of [...task.dependsOn, ...task.observes]) {
      const other = tasks.get(key)!;
      if (waiting(other.status) || other.status === "running" || (earliestRun.get(key) ?? 0) >= sequence) {
        throw new Error(`Execution ${id} cannot follow ${key}`);
      }
    }
    for (const key of task.mutex) {
      lastLockUse.set(key, Math.max(lastLockUse.get(key) ?? 0, sequence));
    }
  }
  // An in-flight holder must be the last user of each exclusive lock.
  // Current quota limits, unlike mutexes, need not match historical limits.
  for (const { task, status } of tasks.values()) {
    if (status !== "running") continue;
    for (const key of task.mutex) {
      if (lastLockUse.get(key) !== earliestRun.get(task.id)) {
        throw new Error(`Mutex ${key} used after ${task.id} acquired it`);
      }
    }
  }
}

export function readSnapshot(value: unknown): Snapshot {
  const raw = record(value, ["version", "lastRun", "maxParallel", "limits", "conditions", "retired", "tasks"], true);
  if (raw.version !== 1) throw new RangeError("Unsupported snapshot version");
  const { limits, conditions, maxParallel } = raw;
  const lastRun = integer(raw.lastRun, "lastRun");
  const retired = items(raw.retired).map(name);
  const ids = new Set(retired);
  if (ids.size !== retired.length) throw new Error("Duplicate retired ID");
  const runs = new Set<number>();
  let lastOrder = 0;
  const tasks = items(raw.tasks).map(item => {
    const row = record(item, ["task", "status", "run", "order"], true);
    const task = definition(row.task, undefined, true);
    if (ids.has(task.id)) throw new Error(`Duplicate or retired task ${task.id}`);
    ids.add(task.id);
    const status = statusOf(row.status);
    const order = integer(row.order, "order", lastOrder + 1);
    lastOrder = order;
    const run = row.run;
    const started = status === "running" || status === "succeeded" || status === "failed";
    if (started !== (run !== null) || (run !== null && (typeof run !== "string" || !runPattern.test(run)))) {
      throw new Error(`Invalid execution identity for ${task.id}`);
    }
    if (run !== null) {
      const sequence = integer(ordinal(run), "run ordinal", 1);
      if (sequence > lastRun || runs.has(sequence)) throw new Error(`Invalid run ordinal for ${task.id}`);
      runs.add(sequence);
    }
    return { task, order, status, run };
  });
  if (lastOrder > ids.size || lastRun < runs.size || lastRun > runs.size + retired.length) {
    throw new Error("Inconsistent snapshot counters");
  }
  return { version: 1, lastRun, retired, tasks, ...options({ limits, conditions, maxParallel }) };
}
