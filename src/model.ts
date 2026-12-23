export type StateOptions = {
  limits?: Readonly<Record<string, number>>;
  conditions?: Readonly<Record<string, boolean>>;
};

export type Uses = Readonly<Record<string, number>>;

export type Task = {
  id: string;
  dependsOn?: readonly string[];
  observes?: readonly string[];
  requires?: readonly string[];
  mutex?: readonly string[];
  uses?: Uses;
};

type Edge = "dependsOn" | "observes";
export type EdgeDiff = Readonly<{ add?: readonly string[]; remove?: readonly string[] }>;
export type TaskPatch = Omit<Task, Edge> & Partial<Record<Edge, readonly string[] | EdgeDiff>>;

export type QueueRef = Readonly<
  | { kind: "start"; id: string }
  | { kind: "usage"; id: string; run: string; requestId: string }
>;
export type Placement = Readonly<{ before: QueueRef } | { after: QueueRef }>;
export type QueueMove = Placement & { readonly target: QueueRef };
export type QueueEntry = QueueRef & { status: "pending" | "paused"; reasons: Reason[] };

export type WorkControl = Readonly<{ pause?: readonly string[]; resume?: readonly string[] }>;

export type Edit = {
  revision?: number;
  control?: WorkControl;
  move?: readonly QueueMove[];
  add?: readonly Task[];
  update?: readonly TaskPatch[];
  remove?: readonly string[];
};

const lists = ["dependsOn", "observes", "requires", "mutex"] as const;
export const relations = Object.freeze([...lists, "uses"] as const);
export type Relation = typeof relations[number];
export type Definition = Readonly<Required<Task>>;
export type Status = "pending" | "paused" | "running" | "succeeded" | "failed" | "blocked" | "stopped";
export type Query = { status?: Status } & Partial<Record<Relation, string>>;
export type Entry = { task: Definition; order: number; status: Status; run: string | null };

export type QueuedUsage = Readonly<{
  requestId: string; id: string; run: string; uses: Uses;
  status: "pending" | "paused" | "granted" | "cancelled" | "exceeded" | "deadlock";
}>;

export type Registration = {
  queuedAt: number; request: QueuedUsage;
  statusAt: number; replacedAt?: number;
};
export type QueueData = { requests: Registration[]; retired: string[]; residents: string[] };
export type InitialCapacity = "auto" | "strict" | "host";

export type SnapshotData = Required<StateOptions> & {
  lastRun: number;
  retired: string[];
  tasks: Entry[];
  admission: QueueRef[];
  queue?: QueueData;
  initialCapacity?: InitialCapacity;
  initialExceeded?: string[];
  suspended?: string[];
};

export type Snapshot = SnapshotData & {
  version: 2;
  revision: number;
  identity: string;
  checksum: string;
};

export type QuotaReason<Amount extends number | string = number> = {
  kind: "quota"; name: string; used: number; limit: number; amount: Amount; queued?: number;
};

export type Reason =
  | { kind: "delivery" }
  | { kind: "status"; status: Status }
  | { kind: "dependsOn" | "observes"; id: string; status: Status }
  | { kind: "condition"; name: string }
  | { kind: "mutex"; name: string; owner: string }
  | QuotaReason;

export function record(
  value: unknown, path: string, fields?: readonly string[], exact = false,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${path}: expected a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${path}: expected a plain object`);
  }
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !property?.enumerable || !("value" in property) ||
        (fields && !fields.includes(key))) {
      throw new TypeError(`${path}: unexpected field or non-data property ${String(key)}`);
    }
    result[key] = property.value;
  }
  if (exact && fields) {
    for (const key of fields) {
      if (result[key] === undefined) throw new TypeError(`${path}.${key}: required field missing`);
    }
  }
  return result;
}

export function items(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${path}: expected an array`);
  // Read the same data-property view as the elements, not a proxy's length getter.
  const length = integer(Object.getOwnPropertyDescriptor(value, "length")?.value, `${path}.length`);
  if (Reflect.ownKeys(value).length !== length + 1) {
    throw new TypeError(`${path}: expected a dense array without extra properties`);
  }
  const copy: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const item = Object.getOwnPropertyDescriptor(value, i);
    if (!item?.enumerable || !("value" in item)) throw new TypeError(`${path}[${i}]: expected a data property`);
    copy.push(item.value);
  }
  return copy;
}

export function name(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${path}: expected a non-empty name`);
  return value;
}

export function names(value: unknown, path: string): string[] {
  return items(value, path).map((item, index) => name(item, `${path}[${index}]`));
}

export function integer(value: unknown, field: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`Invalid ${field}: expected a safe integer >= ${minimum}`);
  }
  return value === 0 ? 0 : value;
}

export function flag(value: unknown, key: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`Invalid boolean for ${key}`);
  return value;
}

function amounts(value: unknown, path: string, minimum: number): Record<string, number> {
  return Object.fromEntries(Object.entries(record(value, path)).map(([key, n]) => [
    name(key, `${path} key`), integer(n, `${path}.${key}`, minimum),
  ]));
}

export function readUses(value: unknown, path: string): Uses {
  return Object.freeze(amounts(value, path, 1));
}

export function options(value: unknown, path = "options"): Required<StateOptions> {
  const { limits = {}, conditions = {} } = record(value, path, ["limits", "conditions"]);
  return {
    limits: amounts(limits, `${path}.limits`, 0),
    conditions: Object.fromEntries(Object.entries(record(conditions, `${path}.conditions`)).map(([k, v]) => [
      name(k, `${path}.conditions key`), flag(v, `${path}.conditions.${k}`),
    ])),
  };
}

const taskFields = ["id", ...relations];
const emptyList: readonly string[] = Object.freeze([]);
const defaults = {
  dependsOn: emptyList, observes: emptyList, requires: emptyList, mutex: emptyList,
  uses: Object.freeze({}),
};

export function edgeDiff(field: TaskPatch[Edge]): field is EdgeDiff {
  return field !== undefined && !Array.isArray(field);
}

function readDiff(input: unknown, path: string): EdgeDiff {
  const row = record(input, path, ["add", "remove"]);
  const add = "add" in row ? names(row.add, path + ".add") : [];
  const remove = "remove" in row ? names(row.remove, path + ".remove") : [];
  if (add.length && remove.length) {
    const added = new Set(add);
    for (const id of remove) if (added.has(id)) throw new Error(`${path}: conflicting changes for ${id}`);
  }
  return Object.freeze({
    ...(add.length && { add: Object.freeze(add) }),
    ...(remove.length && { remove: Object.freeze(remove) }),
  });
}

// Only supplied fields cross the input boundary. Omitted patch fields reuse frozen values.
export function readTask(input: unknown, path: string, mode: "add" | "snapshot"): Task;
export function readTask(input: unknown, path: string, mode: "update"): TaskPatch;
export function readTask(input: unknown, path: string, mode: "add" | "update" | "snapshot"): TaskPatch {
  const raw = record(input, path, taskFields, mode === "snapshot");
  if (mode === "update") {
    for (const key of Object.keys(raw)) {
      if (raw[key] === undefined) {
        throw new TypeError(`${path}.${key}: undefined is not a patch value; omit the field to keep it`);
      }
    }
  }
  const task: TaskPatch = { id: name(raw.id, `${path}.id`) };
  for (const key of lists) {
    if (raw[key] === undefined) continue;
    if (mode === "update" && (key === "dependsOn" || key === "observes") && !Array.isArray(raw[key])) {
      task[key] = readDiff(raw[key], `${path}.${key}`);
    } else task[key] = Object.freeze(names(raw[key], `${path}.${key}`));
  }
  if (raw.uses !== undefined) task.uses = readUses(raw.uses, `${path}.uses`);
  return task;
}

export function definition(task: Task, base?: Definition): Definition {
  const { id, ...fields } = task;
  return Object.freeze({ id, ...(base ?? defaults), ...fields });
}

export function sameUses(a: Uses, b: Uses): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && a[key] === b[key]);
}

function applyEdges(base: Definition, key: Edge, { add, remove }: EdgeDiff) {
  if (!remove) return add ? Object.freeze(base[key].concat(add)) : base[key];
  const counts = new Map<string, number>();
  for (const id of remove) counts.set(id, (counts.get(id) ?? 0) + 1);
  const edges = base[key].filter(id => {
    const count = counts.get(id);
    if (!count) return true;
    if (count === 1) counts.delete(id);
    else counts.set(id, count - 1);
    return false;
  });
  if (counts.size) throw new Error(`${base.id}.${key}: missing reference to ${counts.keys().next().value}`);
  if (add) for (const id of add) edges.push(id);
  return Object.freeze(edges);
}

export function changedFields(task: TaskPatch, base: Definition) {
  const patch: TaskPatch = { id: task.id };
  const fields: Task = { id: task.id };
  for (const key of lists) {
    const list = task[key];
    if (edgeDiff(list)) {
      if ((key === "dependsOn" || key === "observes") && (list.add || list.remove)) {
        patch[key] = list;
        fields[key] = applyEdges(base, key, list);
      }
    } else if (list && (list.length !== base[key].length || list.some((v, i) => v !== base[key][i]))) {
      fields[key] = patch[key] = list;
    }
  }
  if (task.uses && !sameUses(task.uses, base.uses)) fields.uses = patch.uses = task.uses;
  return Object.keys(patch).length === 1 ? null : { patch: Object.freeze(patch), task: definition(fields, base) };
}

function readRef(input: unknown, path: string): QueueRef {
  const raw = record(input, path, ["kind", "id", "run", "requestId"]);
  const id = name(raw.id, `${path}.id`);
  const { kind } = raw;
  if (kind === "start") {
    if ("run" in raw || "requestId" in raw) {
      throw new TypeError(`${path}: run and requestId belong only to usage requests`);
    }
    return Object.freeze({ kind, id });
  }
  if (kind !== "usage") throw new TypeError(`${path}.kind: expected start or usage`);
  const run = readRun(raw.run, `${path}.run`);
  return Object.freeze({ kind, id, run, requestId: name(raw.requestId, `${path}.requestId`) });
}

export function readPlacement(raw: Record<string, unknown>, path: string): Placement {
  if (("before" in raw) === ("after" in raw)) throw new TypeError(`${path}: expected either before or after`);
  return Object.freeze("before" in raw
    ? { before: readRef(raw.before, `${path}.before`) }
    : { after: readRef(raw.after, `${path}.after`) });
}

export function readMoves(value: unknown, path: string) {
  return items(value, path).map((item, i) => {
    const key = `${path}[${i}]`;
    const raw = record(item, key, ["target", "before", "after"]);
    return Object.freeze({ target: readRef(raw.target, `${key}.target`), ...readPlacement(raw, key) });
  });
}

export function readControl(input: unknown, path: string): Required<WorkControl> {
  const raw = record(input, path, ["pause", "resume"]);
  return {
    pause: Object.freeze("pause" in raw ? names(raw.pause, path + ".pause") : []),
    resume: Object.freeze("resume" in raw ? names(raw.resume, path + ".resume") : []),
  };
}

export function readEdit(input: unknown, path = "edit") {
  const raw = record(input, path, ["add", "update", "remove", "move", "revision", "control"]);
  const { add = [], update = [], remove = [], move = [], revision } = raw;
  const moves = readMoves(move, `${path}.move`);
  return {
    revision: revision === undefined && !moves.length ? undefined : integer(revision, `${path}.revision`),
    move: moves,
    control: "control" in raw ? readControl(raw.control, path + ".control") : undefined,
    add: items(add, `${path}.add`).map((item, i) => definition(readTask(item, `${path}.add[${i}]`, "add"))),
    update: items(update, `${path}.update`).map((item, i) => readTask(item, `${path}.update[${i}]`, "update")),
    remove: names(remove, `${path}.remove`),
  };
}

export function waiting(status: Status | QueuedUsage["status"]) {
  return status === "pending" || status === "paused";
}

export function unsuccessful(status: Status) {
  return status === "failed" || status === "stopped" || status === "blocked";
}

export function statusOf(value: unknown, path: string): Status {
  switch (value) {
    case "pending": case "paused": case "running": case "succeeded":
    case "failed": case "blocked": case "stopped": return value;
    default: throw new TypeError(`${path}: invalid task status`);
  }
}

// A missing adjacency list excludes a vertex outside the changed subgraph.
export function postorder(
  graph: "Task" | "Relation", roots: Iterable<string>, edges: (id: string) => Iterable<string> | undefined,
) {
  const done = new Set<string>();
  const visiting = new Set<string>();
  for (const root of roots) {
    if (done.has(root)) continue;
    const stack = [{ id: root, exit: false }];
    while (stack.length) {
      const { id, exit } = stack.pop()!;
      if (exit) {
        visiting.delete(id);
        done.add(id);
        continue;
      }
      if (done.has(id)) continue;
      if (visiting.has(id)) throw new RangeError(`${graph} cycle through ${id}`);
      const targets = edges(id);
      if (!targets) continue;
      visiting.add(id);
      stack.push({ id, exit: true });
      for (const target of targets) stack.push({ id: target, exit: false });
    }
  }
  return done;
}

// Validate the changed paths against the final graph, including both edge kinds.
// For pure appends no old task can point back into the new group.
export function validateEdges(
  changes: Map<string, Definition>,
  current: Map<string, Entry>,
  removed: Set<string>,
  patches?: ReadonlyMap<string, TaskPatch>,
) {
  const roots = new Set<string>();
  let editedEdges = false;
  for (const [id, task] of changes) {
    const previous = current.get(id)?.task;
    // An unchanged edge can still become dangling if its target is removed in this edit.
    if (!removed.size && previous?.dependsOn === task.dependsOn && previous.observes === task.observes) continue;
    // Any new cycle must pass through a newly added target. A common
    // prerequisite only needs one traversal, not one per edited row.
    const patch = patches?.get(id);
    if (!removed.size && patch && (!patch.dependsOn || edgeDiff(patch.dependsOn)) &&
        (!patch.observes || edgeDiff(patch.observes))) {
      for (const field of [patch.dependsOn, patch.observes]) for (const target of field?.add ?? []) {
        if (!changes.has(target) && !current.has(target)) throw new RangeError(`${id} references missing task ${target}`);
        roots.add(target);
        editedEdges = true;
      }
      continue;
    }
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
  return postorder("Task", roots, id => {
    if (!editedEdges && !changes.has(id)) return;
    const { dependsOn, observes } = changes.get(id) ?? current.get(id)!.task;
    if (!observes.length) return dependsOn;
    return dependsOn.length ? dependsOn.concat(observes) : observes;
  });
}

// Ordering is local to a branch. Only the complete token identifies an execution.
const runPattern = /^[1-9][0-9]{0,15}:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function readRun(value: unknown, path: string): string {
  if (typeof value !== "string" || !runPattern.test(value)) {
    throw new Error(`${path}: invalid execution identity`);
  }
  return value;
}

// Queue receipts and both kinds of usage delta carry the same ticket target.
// The enclosing record owns the exact field list (including kind/status).
export function readUsageTarget(raw: Record<string, unknown>, path: string) {
  return {
    id: name(raw.id, `${path}.id`), run: readRun(raw.run, `${path}.run`), uses: readUses(raw.uses, `${path}.uses`),
  };
}

function validateHistory(tasks: Map<string, Entry>, postorder: Set<string>, earliestRun: Map<string, number>) {
  // A stopped task has no run. A blocked task inherits the earliest possible
  // failure from its prerequisites, including transitive failures.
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
    const sequence = earliestRun.get(id)!;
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

function readQueue(value: unknown): QueueData {
  const raw = record(value, "snapshot.queue", ["requests", "retired", "residents"], true);
  const requests = items(raw.requests, "snapshot.queue.requests").map((item, i): Registration => {
    const path = `snapshot.queue.requests[${i}]`;
    const row = record(item, path, ["queuedAt", "request", "statusAt", "replacedAt"]);
    const input = record(row.request, path + ".request", ["requestId", "id", "run", "uses", "status"], true);
    const { status } = input;
    if (status !== "pending" && status !== "paused" && status !== "granted" &&
        status !== "cancelled" && status !== "exceeded") {
      throw new Error(`${path}: invalid request status`);
    }
    return {
      queuedAt: integer(row.queuedAt, path + ".queuedAt", 1),
      request: Object.freeze({
        requestId: name(input.requestId, path + ".request.requestId"), ...readUsageTarget(input, path + ".request"), status,
      }),
      statusAt: integer(row.statusAt, path + ".statusAt", 1),
      ...("replacedAt" in row && { replacedAt: integer(row.replacedAt, path + ".replacedAt", 1) }),
    };
  });
  return {
    requests, retired: names(raw.retired, "snapshot.queue.retired"), residents: names(raw.residents, "snapshot.queue.residents"),
  };
}

export function readSnapshot(value: unknown): Snapshot {
  const fields = ["version", "revision", "identity", "checksum", "lastRun", "limits", "conditions", "retired", "tasks"];
  const raw = record(value, "snapshot", [...fields, "admission", "queue", "initialCapacity", "initialExceeded", "suspended"]);
  for (const key of fields) {
    if (raw[key] === undefined) throw new TypeError(`snapshot.${key}: required field missing`);
  }
  if (raw.version !== 2) throw new RangeError("snapshot.version: expected 2");
  const admission = items(raw.admission, "snapshot.admission").map((ref, i) => readRef(ref, `snapshot.admission[${i}]`));
  const revision = integer(raw.revision, "snapshot.revision");
  const identity = name(raw.identity, "snapshot.identity");
  const checksum = name(raw.checksum, "snapshot.checksum");
  const { limits, conditions, initialCapacity } = raw;
  if ("initialCapacity" in raw && initialCapacity !== "strict" && initialCapacity !== "host") {
    throw new Error("snapshot.initialCapacity: expected strict or host");
  }
  const config = options({ limits, conditions }, "snapshot");
  const lastRun = integer(raw.lastRun, "snapshot.lastRun");
  const retired = names(raw.retired, "snapshot.retired");
  const retiredIds = new Set(retired);
  if (retiredIds.size !== retired.length) throw new Error("snapshot.retired: duplicate ID");
  const tasks = new Map<string, Entry>();
  const definitions = new Map<string, Definition>();
  const sequences = new Map<string, number>();
  const runs = new Set<number>();
  let lastOrder = 0;
  for (const [i, item] of items(raw.tasks, "snapshot.tasks").entries()) {
    const path = `snapshot.tasks[${i}]`;
    const row = record(item, path, ["task", "status", "run", "order"], true);
    const task = definition(readTask(row.task, `${path}.task`, "snapshot"));
    if (retiredIds.has(task.id) || tasks.has(task.id)) throw new Error(`${path}: duplicate or retired task ${task.id}`);
    const status = statusOf(row.status, `${path}.status`);
    const order = integer(row.order, `${path}.order`, lastOrder + 1);
    lastOrder = order;
    const run = row.run === null ? null : readRun(row.run, `${path}.run`);
    const started = status === "running" || status === "succeeded" || status === "failed";
    if (started !== (run !== null)) {
      throw new Error(`${path}.run: invalid execution identity for ${status} task ${task.id}`);
    }
    if (run !== null) {
      const sequence = integer(Number.parseInt(run, 10), `${path}.run ordinal`, 1);
      if (sequence > lastRun || runs.has(sequence)) throw new Error(`${path}.run: duplicate or out-of-range ordinal`);
      runs.add(sequence);
      sequences.set(task.id, sequence);
      // Closing a condition is legal, but it cannot disappear after a task used it.
      for (const key of task.requires) {
        if (!Object.hasOwn(config.conditions, key)) {
          throw new Error(`${path}.task.requires: executed task ${task.id} references missing condition ${key}`);
        }
      }
    }
    definitions.set(task.id, task);
    tasks.set(task.id, { task, order, status, run });
  }
  if (lastOrder > tasks.size + retired.length) throw new Error("snapshot.tasks: order exceeds issued task count");
  if (lastRun > runs.size + retired.length) throw new Error("snapshot.lastRun exceeds possible execution count");
  const postorder = validateEdges(definitions, new Map(), new Set());
  validateHistory(tasks, postorder, sequences);
  const suspended = "suspended" in raw ? names(raw.suspended, "snapshot.suspended") : undefined;
  if (suspended) {
    if (new Set(suspended).size !== suspended.length) throw new Error("snapshot.suspended: duplicate ID");
    for (const id of suspended) {
      const entry = tasks.get(id);
      if (!entry || (!waiting(entry.status) && entry.status !== "running")) throw new Error(`Invalid suspended task ${id}`);
    }
  }
  return {
    version: raw.version, revision, identity, checksum, lastRun, retired, tasks: [...tasks.values()], admission, ...config,
    ...("queue" in raw ? { queue: readQueue(raw.queue) } : {}),
    ...(initialCapacity === "strict" || initialCapacity === "host" ? { initialCapacity } : {}),
    ...("initialExceeded" in raw && { initialExceeded: names(raw.initialExceeded, "snapshot.initialExceeded") }),
    ...(suspended && { suspended }),
  };
}
