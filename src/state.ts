import {
  changedFields, definition, flag, integer, items, name, names, options, readEdit, readSnapshot, readUses, record,
  relations, sameUses, statusOf, unsuccessful, validateEdges, waiting,
  type Definition, type Edit, type Entry, type Query, type QuotaReason, type Reason, type Relation,
  type Snapshot, type SnapshotData, type StateOptions, type Status, type Task, type Uses,
} from "./model.ts";
import {
  checkpoint, checksum, deltaFor, readDelta,
  type Change, type Commit, type Configuration, type Delta, type Mutation, type Preview, type UsageUpdate,
} from "./delta.ts";
import { rank, Ready, type Blocker } from "./ready.ts";

export type { Edit, Entry, Query, Reason, Snapshot, StateOptions, Status, Task, Uses } from "./model.ts";
export type { Change, Commit, Delta, Mutation, Preview } from "./delta.ts";

export type Policy = (eligible: readonly string[]) => string | null;
export type Ticket = Readonly<{ id: string; run: string }>;
export type UsageRequest = Readonly<{ ticket: Ticket; uses: Uses }>;
type Shortage = QuotaReason<number | string>;
export type UsageResult = { ok: true } | { ok: false; reasons: Shortage[] };

type Pool = { limit: number; used: number };
type Bucket = Map<string, number>;
type Mode = Preview | undefined;
type SingleUsage<P extends Mode> = [ticket: Ticket, uses: Uses, mode?: P];
type BatchUsage<P extends Mode> = [requests: readonly UsageRequest[], mode?: P];
type Pending<T> = { change: Change; publish: () => T };
type Plan<T> = Pending<T> | { change: null; result: T };
type Graph = Pick<Extract<Change, { kind: "graph" }>, "add" | "update" | "remove">;

function isUsageBatch(args: SingleUsage<Mode> | BatchUsage<Mode>): args is BatchUsage<Mode> {
  return Array.isArray(args[0]);
}

function weights(task: Definition | undefined, kind: Relation): Bucket {
  if (!task) return new Map();
  if (kind === "uses") return new Map(Object.entries(task.uses));
  const counts: Bucket = new Map();
  for (const target of task[kind]) counts.set(target, (counts.get(target) ?? 0) + 1);
  return counts;
}

function distinct(keys: readonly string[]) {
  return keys.length < 2 ? keys : new Set(keys);
}

export class State {
  #conditions = new Map<string, boolean>();
  #pools = new Map<string, Pool>();
  #locks = new Map<string, string>();
  #tasks = new Map<string, Entry>();
  #retired = new Set<string>();
  #byStatus = new Map<Status, Set<string>>();
  #reverse = new Map<Relation, Map<string, Bucket>>();
  #running = new Map<string, Ticket>();
  #ready = new Ready(id => this.#entry(id));
  #run = 0;
  #revision = 0;
  #identity: string;
  #previews: WeakMap<Delta, Pending<unknown>> | undefined;
  #writing = false;

  constructor(input?: StateOptions) {
    const config = options(input === undefined ? {} : input);
    this.#configure(config);
    this.#identity = checksum({ ...config, lastRun: 0, retired: [], tasks: [] }, 0, "");
    for (const kind of relations) this.#reverse.set(kind, new Map());
  }

  get revision() { return this.#revision; }

  #configure({ limits, conditions }: Required<StateOptions>) {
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

  #mutate<T, P extends Mode>(mode: P | undefined, prepare: () => Plan<T>): Mutation<T, P>;
  #mutate<T>(mode: Mode, prepare: () => Plan<T>): Commit<T> | Delta<T> | null {
    return this.#write(() => {
      const preview = mode !== undefined;
      if (preview && record(mode, "options", ["preview"], true).preview !== true) {
        throw new TypeError("options.preview: expected true");
      }
      const plan = prepare();
      if (!plan.change) return preview ? null : { result: plan.result, delta: null };
      if (!preview) return this.#commit(plan);
      const delta = deltaFor<T>(this.#revision, this.#identity, plan.change, true);
      this.#previews ??= new WeakMap();
      this.#previews.set(delta, plan);
      return delta;
    });
  }

  #commit<T>(plan: Pending<T>, expected?: { identity: string; path: string }) {
    const delta = deltaFor<T>(this.#revision, this.#identity, plan.change, false);
    if (expected && delta.identity !== expected.identity) {
      throw new Error(`${expected.path}: inconsistent state transition`);
    }
    const result = plan.publish();
    this.#revision = delta.revision;
    this.#identity = delta.identity!;
    this.#previews = undefined;
    return { result, delta };
  }

  apply<T>(preview: Delta<T>) {
    return this.#write(() => {
      // Only #mutate can pair a live preview with its typed publication.
      const plan = this.#previews?.get(preview) as Pending<T> | undefined;
      if (!plan) throw new Error("apply: expected an unused preview of this instance and revision");
      return this.#commit(plan);
    });
  }

  #configuration(change: Configuration): Plan<void> {
    const unchanged = { change: null, result: undefined };
    switch (change.kind) {
      case "condition":
        if (this.#conditions.get(change.name) === change.enabled) return unchanged;
        return {
          change,
          publish: () => {
            this.#conditions.set(change.name, change.enabled);
            if (change.enabled) this.#ready.notify("condition", change.name);
          },
        };
      case "limit": {
        const pool = this.#pools.get(change.name);
        if (pool?.limit === change.limit) return unchanged;
        return {
          change,
          publish: () => {
            this.#pools.set(change.name, { limit: change.limit, used: pool?.used ?? 0 });
            if (pool && change.limit > pool.limit) this.#ready.notify("quota", change.name);
          },
        };
      }
    }
  }

  setCondition<P extends Mode = undefined>(key: string, enabled: boolean, mode?: P) {
    return this.#mutate(mode, () => this.#configuration({
      kind: "condition", name: name(key, "setCondition.name"), enabled: flag(enabled, "setCondition.enabled"),
    }));
  }

  setLimit<P extends Mode = undefined>(key: string, limit: number, mode?: P) {
    return this.#mutate(mode, () => this.#configuration({
      kind: "limit", name: name(key, "setLimit.name"), limit: integer(limit, `limit for ${key}`),
    }));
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

  #checkQuotas({ id, uses }: Pick<Definition, "id" | "uses">, path?: string) {
    for (const key of Object.keys(uses)) {
      if (!this.#pools.has(key)) {
        const location = path ? `${path}.uses: ` : "";
        throw new RangeError(`${location}Unknown quota ${key} on ${id}`);
      }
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
      this.#ready.remove(id);
      this.#index(id, entry.task);
      this.#byStatus.get(entry.status)!.delete(id);
      this.#tasks.delete(id);
      this.#retired.add(id);
    }
  }

  add<P extends Mode = undefined>(task: Task, mode?: P) {
    return this.edit<P>({ add: [task] }, mode);
  }

  edit<P extends Mode = undefined>(input: Edit, mode?: P) {
    return this.#mutate(mode, () => this.#edit(readEdit(input)));
  }

  #edit({ add, update, remove }: Graph): Plan<{ changed: string[]; removed: string[]; blocked: string[] }> {
    const removed = this.#targets(remove, "edit.remove", true);
    const changes = new Map<string, Definition>();
    const patches: Readonly<Task>[] = [];
    for (const task of add) {
      if (changes.has(task.id) || this.#tasks.has(task.id) || this.#retired.has(task.id)) {
        throw new Error(`Duplicate task ${task.id}`);
      }
      changes.set(task.id, task);
    }
    const changed = new Set(changes.keys());
    for (const patch of update) {
      const { id } = patch;
      const entry = this.#entry(id);
      if (removed.has(id) || changed.has(id)) throw new Error(`Conflicting edits for ${id}`);
      if (!waiting(entry.status)) throw new Error(`Cannot edit ${entry.status} task ${id}`);
      changed.add(id);
      const fields = changedFields(patch, entry.task);
      if (!fields) continue;
      patches.push(fields);
      changes.set(id, definition(fields, entry.task));
    }
    if (!changes.size && !removed.size) {
      return { change: null, result: { changed: [...changed], removed: [], blocked: [] } };
    }
    for (const task of changes.values()) {
      if (task.uses !== this.#tasks.get(task.id)?.task.uses) this.#checkQuotas(task);
    }
    this.#checkReferences(removed, changes);
    validateEdges(changes, this.#tasks, removed);

    const refresh = new Set<string>();
    const replaced = new Set<string>();
    const orders = new Map<string, number>();
    const seeds = new Set<string>();
    let order = this.#tasks.size + this.#retired.size;
    for (const [id, task] of changes) {
      const previous = this.#tasks.get(id)?.task;
      if (!previous) orders.set(id, ++order);
      if (previous?.dependsOn === task.dependsOn) {
        if (previous.observes !== task.observes) refresh.add(id);
        continue;
      }
      refresh.add(id);
      replaced.add(id);
      if (task.dependsOn.some(key => seeds.has(key) || unsuccessful(this.#tasks.get(key)?.status ?? "pending"))) {
        seeds.add(id);
      }
    }

    // Only a failure cascade needs the proposed reverse edges before publication.
    const incoming = new Map<string, Set<string>>();
    if (seeds.size) for (const id of replaced) {
      for (const target of changes.get(id)!.dependsOn) {
        let bucket = incoming.get(target);
        if (!bucket) incoming.set(target, bucket = new Set());
        bucket.add(id);
      }
    }
    const blocked = seeds.size ? this.#blocked([], seeds, { removed, replaced, incoming, orders }) : [];
    return {
      change: {
        kind: "graph", add: Object.freeze(add), update: Object.freeze(patches),
        remove: Object.freeze(remove), blocked: Object.freeze(blocked),
      },
      publish: () => {
        this.#drop(removed);
        for (const [id, task] of changes) {
          const previous = this.#tasks.get(id);
          this.#index(id, previous?.task, task);
          if (previous) {
            // Keep the old heap key stable until this candidate leaves its slot.
            const entry = { ...previous, task };
            this.#tasks.set(id, entry);
            if (!refresh.has(id)) this.#ready.retarget(entry);
          } else {
            const entry: Entry = { task, order: orders.get(id)!, status: "pending", run: null };
            this.#tasks.set(id, entry);
            this.#status(entry, "pending");
          }
        }
        this.#finish([], blocked, refresh);
        for (const id of refresh) this.#ready.refresh(this.#entry(id));
        return { changed: [...changed], removed: [...removed], blocked: [...blocked] };
      },
    };
  }

  #targets(input: readonly string[], path: string, pendingOnly: boolean) {
    const ids = new Set<string>();
    for (const id of input) {
      if (ids.has(id)) throw new Error(`${path}: duplicate target ${id}`);
      const { status } = this.#entry(id);
      if (pendingOnly && !waiting(status)) throw new Error(`${path}: cannot modify ${status} task ${id}`);
      ids.add(id);
    }
    return ids;
  }

  cleanup<P extends Mode = undefined>(ids: readonly string[], mode?: P) {
    return this.#mutate(mode, () => this.#cleanup(names(ids, "cleanup")));
  }

  #cleanup(ids: readonly string[]): Plan<string[]> {
    if (!ids.length) return { change: null, result: [] };
    const removed = this.#targets(ids, "cleanup", false);
    for (const id of removed) {
      const { status } = this.#entry(id);
      if (waiting(status) || status === "running") throw new Error(`Task ${id} is not terminal`);
    }
    this.#checkReferences(removed);
    return {
      change: { kind: "retired", ids: Object.freeze(ids) },
      publish: () => { this.#drop(removed); return [...removed]; },
    };
  }

  #pause(ids: readonly string[], status: "pending" | "paused"): Plan<string[]> {
    const targets = this.#targets(ids, status === "paused" ? "pause" : "resume", true);
    const changed = [...targets].filter(id => this.#entry(id).status !== status);
    if (!changed.length) return { change: null, result: [] };
    return {
      change: { kind: status, ids: Object.freeze(changed) },
      publish: () => {
        for (const id of changed) {
          const entry = this.#entry(id);
          this.#status(entry, status);
          this.#ready.refresh(entry);
        }
        return [...changed];
      },
    };
  }

  pause<P extends Mode = undefined>(ids: readonly string[], mode?: P) {
    return this.#mutate(mode, () => this.#pause(names(ids, "pause"), "paused"));
  }

  resume<P extends Mode = undefined>(ids: readonly string[], mode?: P) {
    return this.#mutate(mode, () => this.#pause(names(ids, "resume"), "pending"));
  }

  stop<P extends Mode = undefined>(ids: readonly string[], mode?: P) {
    return this.#mutate(mode, () => this.#stop(names(ids, "stop")));
  }

  #stop(ids: readonly string[]): Plan<{ stopped: string[]; running: string[]; blocked: string[] }> {
    const stopped: string[] = [];
    const running: string[] = [];
    for (const id of this.#targets(ids, "stop", false)) {
      const { status } = this.#entry(id);
      if (status === "running") running.push(id);
      if (waiting(status)) stopped.push(id);
    }
    if (!stopped.length) return { change: null, result: { stopped, running, blocked: [] } };
    const blocked = this.#blocked(stopped);
    return {
      change: { kind: "stopped", ids: Object.freeze(stopped), blocked: Object.freeze(blocked) },
      publish: () => {
        for (const id of stopped) this.#status(this.#entry(id), "stopped");
        this.#finish(stopped, blocked);
        return { stopped: [...stopped], running, blocked: [...blocked] };
      },
    };
  }

  #blocked(roots: string[], seeds = new Set<string>(), edit?: {
    removed: Set<string>; replaced: Set<string>; incoming: Map<string, Set<string>>; orders: Map<string, number>;
  }) {
    const queue = new Set([...roots, ...seeds]);
    const order = (id: string) => edit?.orders.get(id) ?? this.#entry(id).order;
    for (const id of queue) {
      const affected: string[] = [];
      for (const source of this.#reverse.get("dependsOn")!.get(id)?.keys() ?? []) {
        if (queue.has(source) || edit?.removed.has(source) || edit?.replaced.has(source)) continue;
        if (waiting(this.#entry(source).status)) affected.push(source);
      }
      for (const source of edit?.incoming.get(id) ?? []) {
        if (!queue.has(source)) affected.push(source);
      }
      if (affected.length > 1) affected.sort((a, b) => order(a) - order(b));
      for (const source of affected) queue.add(source);
    }
    return [...queue].slice(roots.length);
  }

  #finish(roots: string[], blocked: string[], refreshed?: Set<string>) {
    for (const id of blocked) this.#status(this.#entry(id), "blocked");
    for (const id of [...roots, ...blocked]) {
      this.#ready.remove(id);
      for (const kind of ["dependsOn", "observes"] as const) {
        if (kind === "dependsOn" && this.#entry(id).status !== "succeeded") continue;
        for (const [source, count] of this.#reverse.get(kind)!.get(id) ?? []) {
          if (!refreshed?.has(source) && this.#entry(source).status === "pending") {
            this.#ready.release(source, count);
          }
        }
      }
    }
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

  #quotaBalance(name: string) {
    const { limit, used } = this.#pools.get(name)!;
    return limit - used;
  }

  #blocker({ task }: Entry): Blocker | null {
    for (const name of task.requires) if (!this.#conditions.get(name)) return { kind: "condition", name };
    for (const name of task.mutex) if (this.#locks.has(name)) return { kind: "mutex", name };
    for (const [name, amount] of Object.entries(task.uses)) {
      if (amount > this.#quotaBalance(name)) return { kind: "quota", name, amount };
    }
    return null;
  }

  #eligible(): string[] {
    const candidates: Entry[] = [];
    for (const entry of this.#ready.entries()) {
      if (!this.#blocker(entry)) candidates.push(entry);
    }
    return candidates.sort(rank).map(entry => entry.task.id);
  }

  eligible(): string[] {
    return this.#eligible();
  }

  select<P extends Mode = undefined>(policy?: Policy, mode?: P) {
    return this.#mutate(mode, (): Plan<Ticket | null> => {
      const empty = { change: null, result: null };
      let selected: Entry | undefined;
      if (policy === undefined) {
        selected = this.#ready.first(entry => this.#blocker(entry), name => this.#quotaBalance(name));
      } else {
        const candidates = this.#eligible();
        if (!candidates.length) return empty;
        const id = policy(Object.freeze(candidates));
        if (id === null) return empty;
        if (!candidates.includes(id)) throw new RangeError("Policy must return an eligible ID or null");
        selected = this.#entry(id);
      }
      if (!selected) return empty;
      return this.#start(selected, `${this.#run + 1}:${crypto.randomUUID()}`);
    });
  }

  #start(entry: Entry, run: string): Plan<Ticket> {
    const sequence = integer(this.#run + 1, "run", 1);
    if (!run.startsWith(`${sequence}:`)) throw new Error(`Expected run ordinal ${sequence} for ${entry.task.id}`);
    return {
      change: { kind: "running", id: entry.task.id, run },
      publish: () => {
        this.#ready.remove(entry.task.id);
        this.#run = sequence;
        entry.run = run;
        this.#status(entry, "running");
        return this.#occupy(entry.task, run);
      },
    };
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

  setUsage<P extends Mode = undefined>(...args: SingleUsage<P>): Mutation<UsageResult, P>;
  setUsage<P extends Mode = undefined>(...args: BatchUsage<P>): Mutation<UsageResult, P>;
  setUsage(...args: SingleUsage<Mode> | BatchUsage<Mode>) {
    const batch = isUsageBatch(args);
    if (args.length > (batch ? 2 : 3)) throw new TypeError("setUsage: unexpected argument");
    return this.#mutate(batch ? args[1] : args[2], () => {
      if (!batch) return this.#setUsage([this.#usageUpdate(args[0], args[1], "setUsage")]);
      const updates = items(args[0], "setUsage").map((item, i) => {
        const path = `setUsage[${i}]`;
        const { ticket, uses } = record(item, path, ["ticket", "uses"], true);
        return this.#usageUpdate(ticket, uses, path);
      });
      return this.#setUsage(updates, "setUsage");
    });
  }

  #usageUpdate(ticket: unknown, uses: unknown, path: string): UsageUpdate {
    const raw = record(ticket, `${path}.ticket`, ["id", "run"], true);
    const current = this.#running.get(name(raw.id, `${path}.ticket.id`));
    if (!current || current !== ticket) throw new Error(`${path}.ticket: expected original running ticket`);
    return { id: current.id, run: current.run, uses: readUses(uses, `${path}.uses`) };
  }

  #setUsage(requests: readonly UsageUpdate[], batchPath?: string): Plan<UsageResult> {
    const seen = new Set<string>();
    const update: UsageUpdate[] = [];
    // A transfer may exceed the safe integer range midway, even when its net change is zero.
    const net = new Map<string, bigint>();
    for (const [i, row] of requests.entries()) {
      const { id, uses } = row;
      const path = batchPath ? `${batchPath}[${i}]` : "setUsage";
      if (seen.has(id)) throw new Error(`${path}: duplicate target ${id}`);
      seen.add(id);
      const before = this.#entry(id).task.uses;
      if (sameUses(before, uses)) continue;
      this.#checkQuotas(row, path);
      update.push(Object.freeze(row));
      for (const [key, n] of Object.entries(before)) net.set(key, (net.get(key) ?? 0n) - BigInt(n));
      for (const [key, n] of Object.entries(uses)) net.set(key, (net.get(key) ?? 0n) + BigInt(n));
    }
    if (!update.length) return { change: null, result: { ok: true } };

    const reasons: Shortage[] = [];
    for (const [name, amount] of net) {
      if (amount <= 0n) continue;
      const { used, limit } = this.#pools.get(name)!;
      if (amount > limit - used) {
        reasons.push({
          kind: "quota", name, used, limit,
          amount: amount <= Number.MAX_SAFE_INTEGER ? Number(amount) : amount.toString(),
        });
      }
    }
    if (reasons.length) return { change: null, result: { ok: false, reasons } };
    return {
      change: { kind: "usage", update: Object.freeze(update) },
      publish: () => {
        for (const { id, uses } of update) {
          const entry = this.#entry(id);
          const next = definition({ id, uses }, entry.task);
          this.#index(id, entry.task, next);
          entry.task = next;
        }
        for (const [key, amount] of net) {
          if (amount === 0n) continue;
          this.#pools.get(key)!.used += Number(amount);
          if (amount < 0n) this.#ready.notify("quota", key);
        }
        return { ok: true };
      },
    };
  }

  settle<P extends Mode = undefined>(ticket: Ticket, ok = true, mode?: P) {
    return this.#mutate(mode, (): Plan<boolean> => {
      if (!ticket || this.#running.get(ticket.id) !== ticket) return { change: null, result: false };
      return this.#settle(ticket.id, flag(ok, "settle.ok") ? "succeeded" : "failed");
    });
  }

  #settle(id: string, kind: "succeeded" | "failed"): Plan<boolean> {
    const entry = this.#entry(id);
    if (entry.status !== "running") throw new Error(`Cannot settle ${entry.status} task ${id}`);
    const blocked = kind === "failed" ? this.#blocked([id]) : [];
    return {
      change: { kind, id, blocked: Object.freeze(blocked) },
      publish: () => {
        this.#running.delete(id);
        for (const key of distinct(entry.task.mutex)) {
          this.#locks.delete(key);
          this.#ready.notify("mutex", key);
        }
        for (const [key, amount] of Object.entries(entry.task.uses)) {
          this.#pools.get(key)!.used -= amount;
          this.#ready.notify("quota", key);
        }
        this.#status(entry, kind);
        this.#finish([id], blocked);
        return true;
      },
    };
  }

  #snapshotHeader(): Omit<SnapshotData, "tasks"> {
    return {
      lastRun: this.#run,
      retired: [...this.#retired],
      limits: Object.fromEntries([...this.#pools].map(([key, pool]) => [key, pool.limit])),
      conditions: Object.fromEntries(this.#conditions),
    };
  }

  snapshot(): Snapshot {
    return checkpoint({
      ...this.#snapshotHeader(),
      tasks: structuredClone([...this.#tasks.values()]),
    }, this.#revision, this.#identity);
  }

  static restore(input: unknown, deltas: unknown = []): State {
    const snapshot = readSnapshot(input);
    const { revision, identity } = snapshot;
    if (checksum(snapshot, revision, identity) !== snapshot.checksum) {
      throw new Error("snapshot.checksum: contents do not match this revision and identity");
    }
    const state = State.#rebuild(snapshot, revision, identity);
    for (const [i, value] of items(deltas, "deltas").entries()) {
      const path = `deltas[${i}]`;
      const delta = readDelta(value, path, state.#revision, state.#identity);
      const plan = state.#replay(delta.change, `${path}.change`);
      // A syntactically valid record must also be the exact change forced by
      // this graph, including every newly blocked descendant and no no-ops.
      if (!plan.change) throw new Error(`${path}: empty state transition`);
      state.#commit(plan, { identity: delta.identity!, path });
    }
    return state;
  }

  #replay(change: Change, path: string): Plan<unknown> {
    switch (change.kind) {
      case "condition": case "limit": return this.#configuration(change);
      case "usage": {
        const target = `${path}.update`;
        for (const [i, { id, run }] of change.update.entries()) {
          if (!this.ticket(id, run)) {
            throw new Error(`${target}[${i}].run: invalid running execution for ${id}`);
          }
        }
        const plan = this.#setUsage(change.update, target);
        if (!plan.change && !plan.result.ok) {
          const quotas = plan.result.reasons.map(reason => reason.name);
          throw new Error(`${target}: insufficient quota for net increase: ${quotas.join(", ")}`);
        }
        return plan;
      }
      case "graph": return this.#edit(change);
      case "retired": return this.#cleanup(change.ids);
      case "paused": case "pending": return this.#pause(change.ids, change.kind);
      case "stopped": return this.#stop(change.ids);
      case "running": {
        const entry = this.#entry(change.id);
        if (!this.#reasons(entry).next().done) throw new Error(`Cannot replay ineligible run for ${change.id}`);
        return this.#start(entry, change.run);
      }
      case "succeeded": case "failed": return this.#settle(change.id, change.kind);
    }
  }

  static #rebuild(snapshot: SnapshotData, revision: number, identity: string): State {
    const state = new State();
    state.#configure(snapshot);
    state.#revision = revision;
    state.#identity = identity;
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
    for (const entry of snapshot.tasks) state.#ready.refresh(entry);
    return state;
  }

  fork(): State {
    // Definitions are deeply frozen. Only mutable entries and execution tickets need new identities.
    return State.#rebuild({
      ...this.#snapshotHeader(),
      tasks: Array.from(this.#tasks.values(), entry => ({ ...entry })),
    }, this.#revision, this.#identity);
  }
}
