import {
  definition, integer, items, name, names, options, readSnapshot, readTask, record, relations,
  statusOf, unsuccessful, validateEdges, waiting,
  type Definition, type Edit, type Entry, type Query, type Reason, type Relation,
  type Snapshot, type StateOptions, type Status, type Task,
} from "./model.ts";

export type { Edit, Entry, Query, Reason, Snapshot, StateOptions, Status, Task } from "./model.ts";

export type Policy = (eligible: readonly string[]) => string | null;
export type Ticket = Readonly<{ id: string; run: string }>;

type Pool = { limit: number; used: number };
type Bucket = Map<string, number>;

function weights(task: Definition | undefined, kind: Relation): Bucket {
  if (!task) return new Map();
  if (kind === "uses") return new Map(Object.entries(task.uses));
  const counts: Bucket = new Map();
  for (const target of task[kind]) counts.set(target, (counts.get(target) ?? 0) + 1);
  return counts;
}

function rank(a: Entry, b: Entry) {
  return b.task.priority - a.task.priority || a.order - b.order;
}

function distinct(keys: readonly string[]) {
  return keys.length < 2 ? keys : new Set(keys);
}

export class State {
  #conditions = new Map<string, boolean>();
  #maxParallel: number | null = null;
  #pools = new Map<string, Pool>();
  #locks = new Map<string, string>();
  #tasks = new Map<string, Entry>();
  #retired = new Set<string>();
  #byStatus = new Map<Status, Set<string>>();
  #reverse = new Map<Relation, Map<string, Bucket>>();
  #running = new Map<string, Ticket>();
  #run = 0;
  #writing = false;

  constructor(input?: StateOptions) {
    if (input !== undefined) this.#configure(options(input));
    for (const kind of relations) this.#reverse.set(kind, new Map());
  }

  #configure({ limits, conditions, maxParallel }: Required<StateOptions>) {
    this.#maxParallel = maxParallel;
    for (const [key, enabled] of Object.entries(conditions)) this.#conditions.set(key, enabled);
    for (const [key, limit] of Object.entries(limits)) this.#pools.set(key, { limit, used: 0 });
  }

  // Input inspection can invoke proxy traps before any policy is called.
  #write<T>(operation: () => T): T {
    if (this.#writing) throw new Error("Cannot reenter a State mutation");
    this.#writing = true;
    try {
      return operation();
    } finally {
      this.#writing = false;
    }
  }

  setCondition(key: string, enabled: boolean): void {
    this.#write(() => {
      if (typeof enabled !== "boolean") throw new TypeError("Expected a boolean condition");
      this.#conditions.set(name(key, "setCondition.name"), enabled);
    });
  }

  setLimit(key: string, limit: number): void {
    this.#write(() => {
      this.#pools.set(name(key, "setLimit.name"), {
        limit: integer(limit, `limit for ${key}`), used: this.#pools.get(key)?.used ?? 0,
      });
    });
  }

  setMaxParallel(limit: number | null): void {
    this.#write(() => {
      this.#maxParallel = limit === null ? null : integer(limit, "maxParallel");
    });
  }

  #entry(id: string): Entry {
    const entry = this.#tasks.get(id);
    if (!entry) throw new RangeError(`Unknown task ${id}`);
    return entry;
  }

  #status(entry: Entry, status: Status) {
    const { id } = entry.task;
    this.#byStatus.get(entry.status)?.delete(id);
    let members = this.#byStatus.get(status);
    if (!members) this.#byStatus.set(status, members = new Set());
    members.add(id);
    entry.status = status;
  }

  #index(id: string, old?: Definition, next?: Definition) {
    for (const [kind, index] of this.#reverse) {
      if (old?.[kind] === next?.[kind]) continue;
      const before = weights(old, kind);
      const after = weights(next, kind);
      for (const target of before.keys()) {
        if (after.has(target)) continue;
        const bucket = index.get(target)!;
        bucket.delete(id);
        if (!bucket.size) index.delete(target);
      }
      for (const [target, count] of after) {
        if (before.get(target) === count) continue;
        let bucket = index.get(target);
        if (!bucket) index.set(target, bucket = new Map());
        bucket.set(id, count);
      }
    }
  }

  #checkQuotas(task: Definition) {
    for (const key of Object.keys(task.uses)) {
      if (!this.#pools.has(key)) throw new RangeError(`Unknown quota ${key} on ${task.id}`);
    }
  }

  #checkReferences(removed: Set<string>, changes?: Map<string, Definition>) {
    for (const id of removed) {
      const refs = new Set<string>();
      for (const kind of ["dependsOn", "observes"] as const) {
        for (const source of this.#reverse.get(kind)!.get(id)?.keys() ?? []) {
          if (!removed.has(source) && !changes?.has(source)) refs.add(source);
        }
      }
      if (refs.size) throw new Error(`${id} still referenced by ${[...refs].join(", ")}`);
    }
  }

  #drop(ids: Set<string>) {
    for (const id of ids) {
      const entry = this.#entry(id);
      this.#index(id, entry.task);
      this.#byStatus.get(entry.status)!.delete(id);
      this.#tasks.delete(id);
      this.#retired.add(id);
    }
  }

  add(task: Task) {
    return this.edit({ add: [task] });
  }

  edit(input: Edit) {
    return this.#write(() => this.#edit(input));
  }

  // A patch replaces only its supplied fields; a supplied list or quota table is complete.
  #edit(input: Edit) {
    const { add = [], update = [], remove = [] } = record(input, "edit", ["add", "update", "remove"]);
    const removed = this.#targets(remove, "edit.remove", true);
    const changes = new Map<string, Definition>();
    for (const [index, item] of items(add, "edit.add").entries()) {
      const task = definition(readTask(item, `edit.add[${index}]`, "add"));
      if (changes.has(task.id) || this.#tasks.has(task.id) || this.#retired.has(task.id)) {
        throw new Error(`Duplicate task ${task.id}`);
      }
      changes.set(task.id, task);
    }
    for (const [index, item] of items(update, "edit.update").entries()) {
      const patch = readTask(item, `edit.update[${index}]`, "update");
      const { id } = patch;
      const entry = this.#entry(id);
      if (removed.has(id) || changes.has(id)) throw new Error(`Conflicting edits for ${id}`);
      if (!waiting(entry.status)) throw new Error(`Cannot edit ${entry.status} task ${id}`);
      changes.set(id, definition(patch, entry.task));
    }
    for (const task of changes.values()) {
      if (task.uses !== this.#tasks.get(task.id)?.task.uses) this.#checkQuotas(task);
    }
    this.#checkReferences(removed, changes);
    validateEdges(changes, this.#tasks, removed);

    this.#drop(removed);
    const checkDependencies: string[] = [];
    for (const [id, task] of changes) {
      const previous = this.#tasks.get(id);
      if (task.dependsOn.length && task.dependsOn !== previous?.task.dependsOn) checkDependencies.push(id);
      this.#index(id, previous?.task, task);
      if (previous) previous.task = task;
      else {
        const order = this.#tasks.size + this.#retired.size + 1;
        const entry: Entry = { task, order, status: "pending", run: null };
        this.#tasks.set(id, entry);
        this.#status(entry, "pending");
      }
    }
    const blocked = this.#propagate(checkDependencies);
    return { changed: [...changes.keys()], removed: [...removed], blocked };
  }

  #targets(input: unknown, path: string, pendingOnly: boolean) {
    const ids = new Set<string>();
    for (const id of names(input, path)) {
      if (ids.has(id)) throw new Error(`${path}: duplicate target ${id}`);
      const { status } = this.#entry(id);
      if (pendingOnly && !waiting(status)) throw new Error(`${path}: cannot modify ${status} task ${id}`);
      ids.add(id);
    }
    return ids;
  }

  cleanup(ids: readonly string[]) {
    return this.#write(() => {
      const removed = this.#targets(ids, "cleanup", false);
      for (const id of removed) {
        const { status } = this.#entry(id);
        if (waiting(status) || status === "running") throw new Error(`Task ${id} is not terminal`);
      }
      this.#checkReferences(removed);
      this.#drop(removed);
      return [...removed];
    });
  }

  #pause(ids: readonly string[], status: "pending" | "paused") {
    return this.#write(() => {
      const changed: string[] = [];
      for (const id of this.#targets(ids, status === "paused" ? "pause" : "resume", true)) {
        const entry = this.#entry(id);
        if (entry.status === status) continue;
        this.#status(entry, status);
        changed.push(id);
      }
      return changed;
    });
  }

  pause(ids: readonly string[]) { return this.#pause(ids, "paused"); }
  resume(ids: readonly string[]) { return this.#pause(ids, "pending"); }

  stop(ids: readonly string[]) {
    return this.#write(() => {
      const stopped: string[] = [];
      const running: string[] = [];
      // Stop the entire target set before cascading into other dependants.
      for (const id of this.#targets(ids, "stop", false)) {
        const entry = this.#entry(id);
        if (entry.status === "running") running.push(id);
        if (!waiting(entry.status)) continue;
        this.#status(entry, "stopped");
        stopped.push(id);
      }
      return { stopped, running, blocked: this.#propagate(stopped) };
    });
  }

  #propagate(seeds: Iterable<string>) {
    const queue: string[] = [];
    const blocked: string[] = [];
    const block = (entry: Entry) => {
      this.#status(entry, "blocked");
      blocked.push(entry.task.id);
      queue.push(entry.task.id);
    };
    for (const id of seeds) {
      const entry = this.#entry(id);
      if (unsuccessful(entry.status)) queue.push(id);
      else if (waiting(entry.status) && entry.task.dependsOn.some(key => unsuccessful(this.#entry(key).status))) {
        block(entry);
      }
    }
    for (const id of queue) {
      const dependants = this.#reverse.get("dependsOn")!.get(id);
      if (!dependants) continue;
      // Edge insertion order changes after edits and index rebuilds; task order does not.
      const affected: Entry[] = [];
      for (const source of dependants.keys()) {
        const entry = this.#entry(source);
        if (waiting(entry.status)) affected.push(entry);
      }
      if (affected.length > 1) affected.sort((a, b) => a.order - b.order);
      for (const entry of affected) block(entry);
    }
    return blocked;
  }

  get(id: string): Entry | null {
    const entry = this.#tasks.get(id);
    return entry ? { ...entry } : null;
  }

  #matching(query: Query, entries?: Entry[]): number {
    const filters = record(query, "filter", ["status", ...relations]);
    const groups: (Set<string> | Bucket)[] = [];
    for (const [kind, index] of this.#reverse) {
      if (kind in filters) groups.push(index.get(name(filters[kind], `filter.${kind}`)) ?? new Set<string>());
    }
    if ("status" in filters) groups.push(this.#byStatus.get(statusOf(filters.status, "filter.status")) ?? new Set<string>());
    groups.sort((a, b) => a.size - b.size);
    const first = groups.shift() ?? this.#tasks;
    if (!entries && !groups.length) return first.size;
    let total = 0;
    for (const id of first.keys()) {
      if (groups.length && !groups.every(group => group.has(id))) continue;
      entries?.push(this.#entry(id));
      total++;
    }
    return total;
  }

  query(filter: Query = {}): string[] {
    const entries: Entry[] = [];
    this.#matching(filter, entries);
    return entries.sort(rank).map(entry => entry.task.id);
  }

  count(filter: Query = {}): number {
    return this.#matching(filter);
  }

  usage() {
    return {
      running: this.#running.size,
      maxParallel: this.#maxParallel,
      quotas: Object.fromEntries([...this.#pools].map(([key, pool]) => [key, { ...pool }] as const)),
      mutex: Object.fromEntries(this.#locks),
    };
  }

  *#reasons(entry: Entry): Generator<Reason> {
    const { task, status } = entry;
    if (status !== "pending") yield { kind: "status", status };
    if (!waiting(status) && status !== "blocked") return;
    for (const kind of ["dependsOn", "observes"] as const) {
      for (const id of distinct(task[kind])) {
        const other = this.#entry(id).status;
        if (waiting(other) || other === "running" || (kind === "dependsOn" && unsuccessful(other))) {
          yield { kind, id, status: other };
        }
      }
    }
    if (status === "blocked") return;
    for (const key of distinct(task.requires)) {
      if (!this.#conditions.get(key)) yield { kind: "condition", name: key };
    }
    if (this.#maxParallel !== null && this.#running.size >= this.#maxParallel) {
      yield { kind: "global", used: this.#running.size, limit: this.#maxParallel };
    }
    for (const key of distinct(task.mutex)) {
      const owner = this.#locks.get(key);
      if (owner !== undefined) yield { kind: "mutex", name: key, owner };
    }
    for (const [key, amount] of Object.entries(task.uses)) {
      const { limit, used } = this.#pools.get(key)!;
      if (amount > limit - used) yield { kind: "quota", name: key, used, limit, amount };
    }
  }

  diagnose(id: string): Reason[] {
    return [...this.#reasons(this.#entry(id))];
  }

  #candidates(firstOnly: boolean): Entry[] {
    const candidates: Entry[] = [];
    for (const id of this.#byStatus.get("pending") ?? []) {
      const entry = this.#entry(id);
      if (firstOnly && candidates[0] && rank(entry, candidates[0]) >= 0) continue;
      if (!this.#reasons(entry).next().done) continue;
      if (firstOnly) candidates[0] = entry;
      else candidates.push(entry);
    }
    return firstOnly ? candidates : candidates.sort(rank);
  }

  eligible(): string[] {
    return this.#candidates(false).map(entry => entry.task.id);
  }

  select(policy?: Policy): Ticket | null {
    return this.#write(() => {
      const candidates = this.#candidates(policy === undefined);
      let selected = candidates[0];
      if (!selected) return null;
      if (policy !== undefined) {
        const id = policy(Object.freeze(candidates.map(entry => entry.task.id)));
        if (id === null) return null;
        const choice = candidates.find(entry => entry.task.id === id);
        if (!choice) throw new RangeError("Policy must return an eligible ID or null");
        selected = choice;
      }
      const sequence = integer(this.#run + 1, "run", 1);
      const run = `${sequence}:${crypto.randomUUID()}`;
      this.#run = sequence;
      selected.run = run;
      this.#status(selected, "running");
      return this.#occupy(selected.task, run);
    });
  }

  #occupy(task: Definition, run: string): Ticket {
    const ticket = Object.freeze({ id: task.id, run });
    for (const key of distinct(task.mutex)) {
      if (this.#locks.has(key)) throw new Error(`Conflicting holders for mutex ${key}`);
      this.#locks.set(key, task.id);
    }
    for (const [key, amount] of Object.entries(task.uses)) {
      const pool = this.#pools.get(key)!;
      pool.used = integer(pool.used + amount, `occupancy of ${key}`);
    }
    this.#running.set(task.id, ticket);
    return ticket;
  }

  ticket(id: string, run: string): Ticket | null {
    const ticket = this.#running.get(id);
    return ticket && ticket.run === run ? ticket : null;
  }

  settle(ticket: Ticket, ok = true): boolean {
    return this.#write(() => {
      if (!ticket || this.#running.get(ticket.id) !== ticket) return false;
      if (typeof ok !== "boolean") throw new TypeError("Expected a boolean outcome");
      const entry = this.#entry(ticket.id);
      this.#running.delete(ticket.id);
      for (const key of entry.task.mutex) this.#locks.delete(key);
      for (const [key, amount] of Object.entries(entry.task.uses)) this.#pools.get(key)!.used -= amount;
      this.#status(entry, ok ? "succeeded" : "failed");
      if (!ok) this.#propagate([ticket.id]);
      return true;
    });
  }

  #snapshotHeader(): Omit<Snapshot, "tasks"> {
    return {
      version: 1,
      lastRun: this.#run,
      retired: [...this.#retired],
      maxParallel: this.#maxParallel,
      limits: Object.fromEntries([...this.#pools].map(([key, pool]) => [key, pool.limit])),
      conditions: Object.fromEntries(this.#conditions),
    };
  }

  snapshot(): Snapshot {
    return {
      ...this.#snapshotHeader(),
      tasks: structuredClone([...this.#tasks.values()]),
    };
  }

  static restore(input: unknown): State {
    return State.#rebuild(readSnapshot(input));
  }

  static #rebuild(snapshot: Snapshot): State {
    const state = new State();
    state.#configure(snapshot);
    state.#run = snapshot.lastRun;
    state.#retired = new Set(snapshot.retired);
    for (const entry of snapshot.tasks) {
      const { task, status } = entry;
      state.#checkQuotas(task);
      state.#tasks.set(task.id, entry);
      state.#index(task.id, undefined, task);
      state.#status(entry, status);
      // A later limit reduction may leave the graph over capacity.
      if (status === "running" && entry.run !== null) state.#occupy(task, entry.run);
    }
    return state;
  }

  fork(): State {
    // Definitions are deeply frozen. Only mutable entries and execution tickets need new identities.
    return State.#rebuild({
      ...this.#snapshotHeader(),
      tasks: Array.from(this.#tasks.values(), entry => ({ ...entry })),
    });
  }
}
