import {
  changedFields, definition, edgeDiff, flag, integer, items, name, names, options, readEdit, readPlacement, readSnapshot, readUses, record,
  relations, sameUses, statusOf, unsuccessful, validateEdges, waiting,
  type Definition, type Edit, type Entry, type InitialCapacity, type Query, type QueuedUsage, type QuotaReason, type Reason, type Relation,
  type Placement, type QueueEntry, type QueueRef, type Snapshot, type SnapshotData, type StateOptions, type Status, type Task, type TaskPatch, type Uses, type WorkControl,
} from "./model.ts";
import {
  checkpoint, checksum, deltaFor, readDelta,
  type Change, type Commit, type Configuration, type Delta, type Mutation, type Preview, type UsageControl, type UsageUpdate,
} from "./delta.ts";
import { rank, Ready, type Blocker, type Candidate } from "./ready.ts";
import { UsageQueue, type RegistrationChange } from "./queue.ts";
import { checkOrder, relocate, topological } from "./order.ts";

export type {
  EdgeDiff, Edit, Entry, InitialCapacity, Placement, Query, QueueEntry, QueueMove, QueueRef,
  QueuedUsage, Reason, Snapshot, StateOptions, Status, Task, TaskPatch, Uses, WorkControl,
} from "./model.ts";
export type { Change, Commit, Delta, Mutation, Preview } from "./delta.ts";
export type { UsageStall } from "./queue.ts";

export type Policy = (eligible: readonly string[]) => string | null;
export type Ticket = Readonly<{ id: string; run: string }>;
export type UsageRequest = Readonly<{ ticket: Ticket; uses: Uses }>;
type Shortage = QuotaReason<number | string>;
export type UsageResult = { ok: true } | { ok: false; paused?: true; reasons: Shortage[] };
// One blocked pool's contributors. Other pools can share the same frozen lists of invalidation keys.
export type UsageRetry = readonly (readonly string[])[];

type Pool = { limit: number; used: number };
type Bucket = Map<string, number>;
type Claims = number | { total: number; contributors: Candidate[] } | { total: number; retry: UsageRetry };
type Delivery = { unavailable: Map<string, string>; deferred: string[]; claims: Bucket };
type Mode = Preview | undefined;
type SingleUsage<P extends Mode> = [ticket: Ticket, uses: Uses, mode?: P];
type BatchUsage<P extends Mode> = [requests: readonly UsageRequest[], mode?: P];
type Pending<T> = { change: Change; publish: () => T };
type Plan<T> = Pending<T> | { change: null; result: T };
type GraphChange = Extract<Change, { kind: "graph" }>;
type Graph = Pick<GraphChange, "add" | "update" | "remove" | "move" | "control">;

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
  #suspended = new Set<string>();
  #ready = new Ready(id => this.#entry(id));
  #queue = new UsageQueue(this.#ready, this.#tasks, this.#pools, this.#suspended);
  #initial: InitialCapacity;
  #overCapacity = new Set<string>();
  #claims = new Map<string, Claims>();
  #retryFacts?: WeakMap<Candidate, { task: Candidate["task"]; keys: UsageRetry[number] }>;
  #admissionChecks = 0;
  #run = 0;
  #revision = 0;
  #identity: string;
  #previews: WeakMap<Delta, Pending<unknown>> | undefined;
  #writing = false;

  // "host" delegates initial failures (including grandfathered tasks) to
  // the adapter. "auto" preserves select-only graphs until their first queue.
  constructor(input?: StateOptions, initial: InitialCapacity = "auto") {
    if (initial !== "auto" && initial !== "strict" && initial !== "host") {
      throw new TypeError("Expected initial capacity mode auto, strict or host");
    }
    this.#initial = initial;
    const config = options(input === undefined ? {} : input);
    this.#configure(config);
    this.#identity = checksum({ ...config, lastRun: 0, retired: [], tasks: [], admission: [] }, 0, "");
    for (const kind of relations) this.#reverse.set(kind, new Map());
  }

  get revision() { return this.#revision; }
  get admissionChecks() { return this.#admissionChecks; }
  get pendingUsageCount() { return this.#queue.size; }

  #strict() {
    return this.#initial === "strict" || (this.#initial === "auto" && this.#queue.used);
  }

  #overLimit(task: Definition) {
    return Object.keys(task.uses).find(key => task.uses[key]! > this.#pools.get(key)!.limit);
  }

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
    this.#claims.clear();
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
        const { name, limit } = change;
        const pool = this.#pools.get(name);
        if (pool?.limit === limit) return unchanged;
        const cut = pool && limit < pool.limit;
        const exceeded = cut ? this.#queue.exceeding(name, limit) : [];
        const initial: string[] = [];
        if (cut && this.#initial !== "host") {
          for (const id of this.#initialUsers(name, true)) {
            if (this.#entry(id).task.uses[name]! > limit) initial.push(id);
          }
        }
        const stop = initial.length && this.#strict() ? this.#stopWaiting(initial.sort(this.#byOrder)) : undefined;
        return {
          change: {
            kind: "limit", name, limit,
            ...(exceeded.length ? { exceeded: Object.freeze(exceeded) } : {}),
            ...(stop && { initialExceeded: stop.ids, blocked: stop.blocked }),
          },
          publish: () => {
            this.#pools.set(name, { limit, used: pool?.used ?? 0 });
            for (const requestId of exceeded) this.#queue.transition(requestId, "exceeded", this.#revision + 1);
            if (stop) stop.publish();
            else for (const id of initial) this.#overCapacity.add(id);
            if (pool && limit > pool.limit) this.#ready.notify("quota", name);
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

  #byOrder = (a: string, b: string) => this.#entry(a).order - this.#entry(b).order;

  // The reverse index includes final and running tasks. Intersect with the
  // smaller set so that a short live queue need not scan a pool's history.
  *#initialUsers(name: string, includePaused: boolean) {
    const users = this.#reverse.get("uses")!.get(name);
    if (!users) return;
    const pending = this.#byStatus.get("pending");
    const paused = includePaused ? this.#byStatus.get("paused") : undefined;
    if (users.size < (pending?.size ?? 0) + (paused?.size ?? 0)) {
      for (const id of users.keys()) if (pending?.has(id) || paused?.has(id)) yield id;
    } else {
      for (const group of [pending, paused]) {
        if (!group) continue;
        for (const id of group) if (users.has(id)) yield id;
      }
    }
  }

  // Store only the start's own status in the entry. The status index, Ready
  // and public views all observe the combination of both pause sources.
  #effective(entry: Entry): Entry {
    return entry.status === "pending" && this.#suspended.has(entry.task.id) ? { ...entry, status: "paused" } : entry;
  }

  #indexStatus(id: string, status: Status) {
    let members = this.#byStatus.get(status);
    if (!members) this.#byStatus.set(status, members = new Set());
    members.add(id);
  }

  #status(entry: Entry, status: Status) {
    const { id } = entry.task;
    this.#byStatus.get(this.#effective(entry).status)?.delete(id);
    if (!waiting(status)) {
      this.#overCapacity.delete(id);
      if (status !== "running") this.#suspended.delete(id);
    }
    entry.status = status;
    this.#indexStatus(id, this.#effective(entry).status);
  }

  #index(id: string, old?: Definition, next?: Definition, patch?: TaskPatch) {
    for (const [kind, index] of this.#reverse) {
      if (old?.[kind] === next?.[kind]) continue;
      const field = kind === "dependsOn" || kind === "observes" ? patch?.[kind] : undefined;
      if (edgeDiff(field)) {
        for (const target of field.remove ?? []) {
          const bucket = index.get(target)!;
          const count = bucket.get(id)!;
          if (count === 1) bucket.delete(id);
          else bucket.set(id, count - 1);
          if (!bucket.size) index.delete(target);
        }
        for (const target of field.add ?? []) {
          let bucket = index.get(target);
          if (!bucket) index.set(target, bucket = new Map());
          bucket.set(id, (bucket.get(id) ?? 0) + 1);
        }
        continue;
      }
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
      this.#ready.leave(id);
      this.#queue.drop(id);
      this.#overCapacity.delete(id);
      this.#index(id, entry.task);
      this.#byStatus.get(this.#effective(entry).status)!.delete(id);
      this.#suspended.delete(id);
      this.#tasks.delete(id);
      this.#retired.add(id);
    }
  }

  add<P extends Mode = undefined>(task: Task, mode?: P) {
    return this.edit<P>({ add: [task] }, mode);
  }

  edit<P extends Mode = undefined>(input: Edit, mode?: P) {
    return this.#mutate(mode, () => {
      const edit = readEdit(input);
      if (edit.revision !== undefined) this.#checkRevision(edit.revision);
      return this.#edit(edit);
    });
  }

  #checkRevision(revision: number) {
    if (revision !== this.#revision) throw new Error(`Stale admission revision ${revision}; expected ${this.#revision}`);
  }

  #checkRef(ref: QueueRef) {
    const request = this.#queue.pending(ref.id);
    if (ref.kind === "start") {
      if (!request) return;
    } else if (request?.run === ref.run && request.requestId === ref.requestId) {
      return;
    }
    throw new Error(`Invalid admission request for ${ref.id}`);
  }

  #planOrder({ add, update, move }: GraphChange, changes: Map<string, Definition>, excluded: Set<string>) {
    const start = (id: string) => this.#queue.pending(id) ? undefined : changes.get(id) ?? this.#entry(id).task;
    const added = add.map(task => task.id).filter(id => !excluded.has(id));
    const current = () => Array.from(this.#ready.ids()).filter(id => !excluded.has(id));

    if (move.length) {
      const kept = current();
      const order = relocate(kept.concat(topological(added, start)), move, ref => this.#checkRef(ref));
      checkOrder(order, start);
      if (!added.length && order.every((id, i) => kept[i] === id)) return null;
      return () => this.#ready.reorder(order);
    }

    // Only a changed edge to a later start can invalidate the existing prefix.
    // Of the predecessors without a slot, only new additions need a position.
    for (const patch of update) {
      if ((!patch.dependsOn && !patch.observes) || excluded.has(patch.id)) continue;
      const position = this.#ready.position(patch.id)!;
      const later = (id: string) => {
        if (excluded.has(id) || this.#queue.pending(id)) return false;
        const at = this.#ready.position(id);
        return at === undefined ? changes.has(id) : at > position;
      };
      if (![patch.dependsOn, patch.observes].some(field => (edgeDiff(field) ? field.add : field)?.some(later))) continue;
      const order = topological(current().concat(added), start);
      return () => this.#ready.reorder(order);
    }
    if (!added.length) return null;
    const tail = topological(added, start);
    return () => { for (const id of tail) this.#ready.append(id); };
  }

  isPaused(id: string) { return this.#suspended.has(id); }

  control<P extends Mode = undefined>(input: WorkControl, mode?: P) {
    return this.edit<P>({ control: input }, mode);
  }

  #controlChanges(input: Required<WorkControl>, changes: Map<string, Definition>, excluded: Set<string>) {
    const seen = new Set<string>();
    const select = (ids: readonly string[], pause: boolean) => Object.freeze(ids.filter(id => {
      if (seen.has(id)) throw new Error(`control: duplicate target ${id}`);
      seen.add(id);
      const status = this.#tasks.get(id)?.status;
      if (excluded.has(id) || (status ? !waiting(status) && status !== "running" : !changes.has(id))) {
        throw new Error(`control: invalid target ${id}`);
      }
      return this.#suspended.has(id) !== pause;
    }));
    const pause = select(input.pause, true);
    const resume = select(input.resume, false);
    return pause.length || resume.length ? Object.freeze({ pause, resume }) : undefined;
  }

  #control(ids: readonly string[], pause: boolean, refresh: Set<string>) {
    for (const id of ids) {
      if (pause) this.#suspended.add(id);
      else this.#suspended.delete(id);
      const entry = this.#entry(id);
      if (entry.status === "pending") {
        this.#byStatus.get(pause ? "pending" : "paused")!.delete(id);
        this.#indexStatus(id, pause ? "paused" : "pending");
        refresh.add(id);
      } else if (entry.status === "running") {
        const row = this.#queue.pending(id);
        if (row) this.#queue.refresh(row.requestId);
      }
    }
  }

  #edit({ add, update, remove, move, control: input }: Graph): Plan<{ changed: string[]; removed: string[]; blocked: string[] }> {
    const removed = this.#targets(remove, "edit.remove", true);
    const changes = new Map<string, Definition>();
    const patches = new Map<string, Readonly<TaskPatch>>();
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
      patches.set(id, fields.patch);
      changes.set(id, fields.task);
    }
    const overCapacity = new Set<string>();
    for (const task of changes.values()) {
      if (task.uses === this.#tasks.get(task.id)?.task.uses) continue;
      this.#checkQuotas(task);
      if (this.#initial === "host") continue;
      const name = this.#overLimit(task);
      if (name === undefined) continue;
      if (this.#strict()) throw new RangeError(`Initial quota ${name} exceeded on ${task.id}`);
      overCapacity.add(task.id);
    }
    this.#checkReferences(removed, changes);
    validateEdges(changes, this.#tasks, removed, patches);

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
    const excluded = new Set([...blocked, ...removed]);
    const control = input && this.#controlChanges(input, changes, excluded);
    if (control) {
      for (const id of control.pause) changed.add(id);
      for (const id of control.resume) changed.add(id);
    }
    const change: GraphChange = {
      kind: "graph", add: Object.freeze(add), update: Object.freeze([...patches.values()]),
      remove: Object.freeze(remove), blocked: Object.freeze(blocked), move: Object.freeze(move),
      ...(control && { control }),
    };
    const publishOrder = this.#planOrder(change, changes, excluded);
    if (!changes.size && !removed.size && !publishOrder && !control) {
      return { change: null, result: { changed: [...changed], removed: [], blocked: [] } };
    }
    return {
      // A combined control preview must distinguish a real move from
      // a control-only change. Preserve the original format for old edits.
      change: control && !publishOrder && move.length ? { ...change, move: Object.freeze([]) } : change,
      publish: () => {
        this.#drop(removed);
        for (const [id, task] of changes) {
          const previous = this.#tasks.get(id);
          if (overCapacity.has(id)) this.#overCapacity.add(id);
          else if (task.uses !== previous?.task.uses) this.#overCapacity.delete(id);
          this.#index(id, previous?.task, task, patches.get(id));
          if (previous) {
            previous.task = task;
            if (!refresh.has(id)) this.#ready.retarget(previous);
          } else {
            const entry: Entry = { task, order: orders.get(id)!, status: "pending", run: null };
            this.#tasks.set(id, entry);
            this.#status(entry, "pending");
          }
        }
        this.#finish([], blocked, refresh);
        publishOrder?.();
        if (control) {
          this.#control(control.pause, true, refresh);
          this.#control(control.resume, false, refresh);
        }
        for (const id of refresh) this.#ready.refresh(this.#effective(this.#entry(id)));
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

  cleanup<P extends Mode = undefined>(
    input: readonly string[] | { ids: readonly string[]; limits: readonly string[] }, mode?: P,
  ) {
    return this.#mutate(mode, () => {
      if (Array.isArray(input)) return this.#cleanup(names(input, "cleanup"));
      const raw = record(input, "cleanup", ["ids", "limits"], true);
      return this.#cleanup(names(raw.ids, "cleanup.ids"), names(raw.limits, "cleanup.limits"));
    });
  }

  #cleanup(ids: readonly string[], limits: readonly string[] = []): Plan<string[]> {
    if (!ids.length && !limits.length) return { change: null, result: [] };
    const removed = this.#targets(ids, "cleanup", false);
    for (const id of removed) {
      const { status } = this.#entry(id);
      if (waiting(status) || status === "running") throw new Error(`Task ${id} is not terminal`);
    }
    this.#checkReferences(removed);
    if (limits.length) {
      const seen = new Set<string>();
      for (const key of limits) {
        if (seen.has(key)) throw new Error(`cleanup.limits: duplicate quota ${key}`);
        seen.add(key);
        if (!this.#pools.has(key)) throw new RangeError(`cleanup.limits: unknown quota ${key}`);
        for (const id of this.#reverse.get("uses")!.get(key)?.keys() ?? []) {
          if (!removed.has(id)) throw new Error(`Quota ${key} still referenced by task ${id}`);
        }
      }
      this.#queue.checkLimitRemoval(limits, removed);
    }
    return {
      change: { kind: "retired", ids: Object.freeze(ids), ...(limits.length ? { limits: Object.freeze(limits) } : {}) },
      publish: () => {
        this.#drop(removed);
        for (const key of limits) this.#pools.delete(key);
        return [...removed];
      },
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
          this.#ready.refresh(this.#effective(entry));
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
    const stop = this.#stopWaiting(stopped);
    return {
      change: { kind: "stopped", ids: stop.ids, blocked: stop.blocked },
      publish: () => {
        stop.publish();
        return { stopped: [...stopped], running, blocked: [...stop.blocked] };
      },
    };
  }

  #stopWaiting(stopped: string[]) {
    const blocked = this.#blocked(stopped);
    return {
      ids: Object.freeze(stopped), blocked: Object.freeze(blocked),
      publish: () => {
        for (const id of stopped) this.#status(this.#entry(id), "stopped");
        this.#finish(stopped, blocked);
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
      this.#ready.leave(id);
      for (const kind of ["dependsOn", "observes"] as const) {
        if (kind === "dependsOn" && this.#entry(id).status !== "succeeded") continue;
        for (const [source, count] of this.#reverse.get(kind)!.get(id) ?? []) {
          if (!refreshed?.has(source) && this.#byStatus.get("pending")?.has(source)) {
            this.#ready.release(source, count);
          }
        }
      }
    }
  }

  get(id: string): Entry | null {
    const entry = this.#tasks.get(id);
    return entry ? { ...this.#effective(entry) } : null;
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
    return entries.sort((a, b) => a.order - b.order).map(entry => entry.task.id);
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

  *#reasons(entry: Entry, claims?: Bucket): Generator<Reason> {
    const { task, status } = entry;
    if (status !== "pending") yield { kind: "status", status };
    if (!waiting(status) && status !== "blocked") return;
    for (const kind of ["dependsOn", "observes"] as const) {
      for (const id of distinct(task[kind])) {
        const other = this.#effective(this.#entry(id)).status;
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
    yield* this.#shortages(task.uses, claims);
  }

  *#shortages(uses: Uses, claims?: Bucket): Generator<QuotaReason> {
    for (const [key, amount] of Object.entries(uses)) {
      const { limit, used } = this.#pools.get(key)!;
      const queued = claims?.get(key) ?? 0;
      if (amount > limit - used - queued) yield { kind: "quota", name: key, used, limit, amount, ...(queued && { queued }) };
    }
  }

  #ref(id: string, request = this.#queue.pending(id)): QueueRef {
    return request ? { kind: "usage", id, run: request.run, requestId: request.requestId } : { kind: "start", id };
  }

  // Delivery is an input to a single admission, not a pause or a holding.
  // Only a request that would actually fit may protect its positive delta.
  #delivery(deferred?: readonly string[]): Delivery | undefined {
    if (deferred === undefined) return;
    const unavailable = new Map<string, string>();
    for (const requestId of names(deferred, "deferred")) {
      const row = this.#queue.get(requestId);
      if (!row || !waiting(row.status) || unavailable.has(row.id)) {
        throw new Error(`Invalid deferred usage request ${requestId}`);
      }
      unavailable.set(row.id, requestId);
    }
    return { unavailable, deferred: [], claims: new Map() };
  }

  #defer(delivery: Delivery, requestId: string, need: Uses) {
    delivery.deferred.push(requestId);
    for (const [name, amount] of Object.entries(need)) {
      delivery.claims.set(name, (delivery.claims.get(name) ?? 0) + amount);
    }
  }

  admissionQueue(deferred?: readonly string[]) {
    const delivery = this.#delivery(deferred);
    const entries: QueueEntry[] = [];
    for (const id of this.#ready.ids()) {
      const entry = this.#effective(this.#entry(id));
      const request = this.#queue.pending(id);
      const status = request?.status ?? entry.status;
      if (status !== "pending" && status !== "paused") throw new Error(`Invalid admission status for ${id}`);
      const ref = this.#ref(id, request);
      if (!request) {
        entries.push({ ...ref, status, reasons: [...this.#reasons(entry, delivery?.claims)] });
        continue;
      }
      const need = this.#queue.pendingNeed(request);
      const reasons: Reason[] = [...this.#shortages(need, delivery?.claims)];
      if (status === "paused") reasons.unshift({ kind: "status", status });
      if (delivery?.unavailable.has(id)) {
        if (!reasons.length) this.#defer(delivery, request.requestId, need);
        reasons.push({ kind: "delivery" });
      }
      entries.push({ ...ref, status, reasons });
    }
    return { revision: this.#revision, entries };
  }

  diagnose(id: string): Reason[] {
    return [...this.#reasons(this.#effective(this.#entry(id)))];
  }

  #quotaBalance(name: string) {
    const { limit, used } = this.#pools.get(name)!;
    return limit - used;
  }

  #blocker({ task }: Candidate, claims?: Bucket): Blocker | null {
    for (const name of task.requires) if (!this.#conditions.get(name)) return { kind: "condition", name };
    for (const name of task.mutex) if (this.#locks.has(name)) return { kind: "mutex", name };
    for (const [name, amount] of Object.entries(task.uses)) {
      if (amount > this.#quotaBalance(name) - (claims?.get(name) ?? 0)) return { kind: "quota", name, amount };
    }
    return null;
  }

  #eligible(): string[] {
    const candidates: Candidate[] = [];
    let replacement: Candidate | undefined;
    for (const entry of this.#ready.entries()) {
      if (replacement && rank(entry, replacement) >= 0) continue;
      if (this.#blocker(entry)) continue;
      if (entry.kind === "start") candidates.push(entry);
      else replacement = entry;
    }
    // A policy can choose among starts only up to the first eligible replacement.
    const starts = replacement ? candidates.filter(entry => rank(entry, replacement) < 0) : candidates;
    return starts.sort(rank).map(entry => entry.task.id);
  }

  eligible(): string[] {
    return this.#eligible();
  }

  #first(delivery?: Delivery) {
    const first = this.#ready.first(entry => {
      this.#admissionChecks++;
      const blocker = this.#blocker(entry, delivery?.claims);
      if (blocker || !delivery) return blocker;
      const requestId = delivery.unavailable.get(entry.task.id);
      if (!requestId) return null;
      this.#defer(delivery, requestId, entry.task.uses);
      return { kind: "delivery", name: requestId };
    }, name => this.#quotaBalance(name));
    // Recheck only affected buckets on the next probe. The caller might
    // deliver, cancel or move a request before selecting again.
    if (delivery) {
      for (const id of delivery.deferred) this.#ready.notify("delivery", id);
      for (const name of delivery.claims.keys()) this.#ready.notify("quota", name);
    }
    return first;
  }

  #firstStartId() {
    const first = this.#first();
    return first?.kind === "start" ? first.task.id : undefined;
  }

  // In auto mode select() can wait for expansion; admit() stops these starts.
  #expireInitial(): Plan<null> {
    if (!this.#overCapacity.size) return { change: null, result: null };
    const stop = this.#stopWaiting([...this.#overCapacity].sort(this.#byOrder));
    return {
      change: { kind: "initialExceeded", ids: stop.ids, blocked: stop.blocked },
      publish: () => { stop.publish(); return null; },
    };
  }

  // Unlike select(), this may grant a running ticket's queued replacement.
  // Both paths stop at the very same candidate.
  admit<P extends Mode = undefined>(mode?: P, deferred?: readonly string[]) {
    return this.#mutate(mode, () => this.#admit(deferred));
  }

  #admit(deferred?: readonly string[], run?: string): Plan<Ticket | QueuedUsage | null> {
    const delivery = this.#delivery(deferred);
    if (this.#overCapacity.size) return this.#expireInitial();
    const first = this.#first(delivery);
    if (!first) return { change: null, result: null };
    const { id } = first.task;
    const skipped = delivery?.deferred.length ? Object.freeze(delivery.deferred) : undefined;
    if (first.kind === "usage") return this.#grant(this.#queue.pending(id)!, skipped);
    return this.#start(this.#entry(id), { run, deferred: skipped });
  }

  select<P extends Mode = undefined>(policy?: Policy, mode?: P) {
    return this.#mutate(mode, (): Plan<Ticket | null> => {
      const empty = { change: null, result: null };
      if (policy === undefined) {
        const id = this.#firstStartId();
        return id === undefined ? empty : this.#start(this.#entry(id));
      }
      const candidates = this.#eligible();
      if (!candidates.length) return empty;
      const id = policy(Object.freeze(candidates));
      if (id === null) return empty;
      if (!candidates.includes(id)) throw new RangeError("Policy must return an eligible ID or null");
      return this.#start(this.#entry(id), { policy: true });
    });
  }

  #start(entry: Entry, options: { run?: string; policy?: true; deferred?: readonly string[] } = {}): Plan<Ticket> {
    const sequence = integer(this.#run + 1, "run", 1);
    const { run = `${sequence}:${crypto.randomUUID()}`, policy, deferred } = options;
    if (!run.startsWith(`${sequence}:`)) throw new Error(`Expected run ordinal ${sequence} for ${entry.task.id}`);
    return {
      change: { kind: "running", id: entry.task.id, run, ...(policy && { policy }), ...(deferred && { deferred }) },
      publish: () => {
        this.#ready.leave(entry.task.id);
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

  queuedUsage(requestId: string) { return this.#queue.get(requestId); }
  queuedUsages() { return this.#queue.all(); }
  pendingUsage(id: string) { return this.#queue.pending(id); }
  pendingUsageIds(name: string) { return Array.from(this.#queue.increasing(name)); }

  // Resource stalls are diagnostics, not instructions to cancel old requests.
  stalledUsages() { return this.#queue.stalled(); }

  setResident<P extends Mode = undefined>(ticket: Ticket, resident: boolean, mode?: P) {
    return this.#mutate(mode, () => {
      const { id, run } = this.#original(ticket, "setResident");
      return this.#resident(id, run, flag(resident, "setResident.resident"));
    });
  }

  #resident(id: string, run: string, resident: boolean): Plan<void> {
    if (!this.ticket(id, run)) throw new Error(`Invalid resident execution for ${id}`);
    if (this.#queue.isResident(id) === resident) return { change: null, result: undefined };
    if (this.#queue.pending(id)) throw new Error(`Cancel the pending usage request on ${id} first`);
    return {
      change: { kind: "resident", id, run, resident },
      publish: () => this.#queue.setResident(id, resident),
    };
  }

  queueUsage<P extends Mode = undefined>(
    ticket: Ticket, uses: Uses, request: string | (Placement & { requestId: string; revision: number }), mode?: P,
  ) {
    return this.#mutate(mode, () => {
      const row = this.#usageUpdate(ticket, uses, "queueUsage");
      if (typeof request === "string") {
        return this.#enqueue({ kind: "queued", requestId: name(request, "queueUsage.requestId"), ...row });
      }
      const raw = record(request, "queueUsage", ["requestId", "revision", "before", "after"]);
      this.#checkRevision(integer(raw.revision, "queueUsage.revision"));
      return this.#enqueue({
        kind: "queued", requestId: name(raw.requestId, "queueUsage.requestId"), ...row, position: readPlacement(raw, "queueUsage"),
      });
    });
  }

  recordCancellation<P extends Mode = undefined>(ticket: Ticket, uses: Uses, requestId: string, mode?: P) {
    return this.#mutate(mode, () => this.#enqueue({
      kind: "preCancelled", requestId: name(requestId, "recordCancellation.requestId"),
      ...this.#usageUpdate(ticket, uses, "recordCancellation"),
    }));
  }

  #enqueue(change: RegistrationChange, source: "live" | "replay" = "live"): Plan<QueuedUsage> {
    const { requestId, id, run, uses } = change;
    if (!this.ticket(id, run)) throw new Error(`Invalid queued execution for ${id}`);
    this.#checkQuotas({ id, uses }, "queueUsage");
    let order: string[] | undefined;
    if (change.kind === "queued" && change.position) {
      const { position } = change;
      const anchor = "before" in position ? position.before : position.after;
      this.#checkRef(anchor);
      order = [...this.#ready.ids()];
      const index = order.indexOf(anchor.id);
      if (index < 0) throw new RangeError(`Not in admission queue: ${anchor.id}`);
      order.splice(index + ("after" in position ? 1 : 0), 0, id);
    }
    const { status, need } = this.#queue.checkRegistration(change, source);
    const request = Object.freeze({ requestId, id, run, uses, status });
    if (status === "deadlock" || status === "exceeded") return { change: null, result: request };
    const queuedAt = this.#revision + 1;
    return {
      change,
      publish: () => {
        if (order) this.#ready.reorder(order);
        else if (need) this.#ready.append(id);
        return this.#queue.register({ queuedAt, request, statusAt: queuedAt }, need);
      },
    };
  }

  pauseUsage<P extends Mode = undefined>(requestId: string, mode?: P) {
    return this.#mutate(mode, () => this.#controlUsage("usagePaused", name(requestId, "pauseUsage.requestId")));
  }

  resumeUsage<P extends Mode = undefined>(requestId: string, mode?: P) {
    return this.#mutate(mode, () => this.#controlUsage("usageResumed", name(requestId, "resumeUsage.requestId")));
  }

  cancelUsage<P extends Mode = undefined>(requestId: string, mode?: P) {
    return this.#mutate(mode, () => this.#controlUsage("cancelled", name(requestId, "cancelUsage.requestId")));
  }

  #controlUsage(kind: UsageControl, requestId: string): Plan<QueuedUsage | null> {
    const current = this.#queue.get(requestId);
    const status = kind === "usagePaused" ? "paused" : kind === "usageResumed" ? "pending" : "cancelled";
    if (!current || !waiting(current.status) ||
        (status !== "cancelled" && this.#queue.requestPaused(requestId) === (status === "paused"))) {
      return { change: null, result: current };
    }
    return {
      change: { kind, requestId },
      publish: () => this.#queue.transition(requestId, status, this.#revision + 1),
    };
  }

  #grant({ requestId, id, run, uses }: QueuedUsage, deferred?: readonly string[]): Plan<QueuedUsage> {
    const plan = this.#setUsage([{ id, run, uses }], { granting: requestId });
    if (!plan.change && !plan.result.ok) throw new Error(`Insufficient quota for queued request ${requestId}`);
    return {
      change: { kind: "granted", requestId, id, run, uses, ...(deferred && { deferred }) },
      publish: () => {
        // Remove the old holdings from the wait index before replacing them.
        const granted = this.#queue.transition(requestId, "granted", this.#revision + 1);
        if (plan.change) plan.publish();
        return granted;
      },
    };
  }

  // Protect immediately eligible claims without dispatching a task from
  // setUsage. Cache the contenders' total for this pool and revision. A host
  // can drain admit() to resolve mutually exclusive claims and use any slack.
  #claimed(name: string, balance: number, checked?: Map<Candidate, boolean>, retryAbove?: number) {
    const cached = this.#claims.get(name);
    if (typeof cached === "object") return cached.total;
    // A prior plain setUsage cached just the amount. Only revisit it if
    // that amount actually denies a caller asking for retry evidence.
    if (cached !== undefined && (retryAbove === undefined || cached <= retryAbove)) return cached;
    const contributors: Candidate[] | undefined = retryAbove === undefined ? undefined : [];
    let total = 0;
    const count = (id: string) => {
      const entry = this.#ready.candidate(id);
      if (!entry) return;
      let fits = checked?.get(entry);
      if (fits === undefined) {
        this.#admissionChecks++;
        fits = !this.#blocker(entry);
        checked?.set(entry, fits);
      }
      if (fits) {
        contributors?.push(entry);
        total = Math.min(balance, total + entry.task.uses[name]);
      }
    };
    for (const id of this.#queue.increasing(name)) {
      count(id);
      if (total === balance) break;
    }
    if (total < balance) for (const id of this.#initialUsers(name, false)) {
      count(id);
      if (total === balance) break;
    }
    // A multi-pool attempt may share one eligibility check across all
    // pools. Keep each list, even if only the first denial needs keys now.
    this.#claims.set(name, contributors && total ? { total, contributors } : total);
    return total;
  }

  // Only the keys survive a commit, never a claim or eligibility decision.
  // Ready.retarget can replace a live candidate's declaration in place.
  // Key by the candidate so finished tasks do not keep these lists alive.
  #retryKeys(candidate: Candidate) {
    const { task } = candidate;
    this.#retryFacts ??= new WeakMap();
    const cached = this.#retryFacts.get(candidate);
    if (cached?.task === task) return cached.keys;
    const keys = [`task:${task.id}`];
    for (const name of Object.keys(task.uses)) keys.push(`quota:${name}`);
    for (const name of distinct(task.requires)) keys.push(`condition:${name}`);
    for (const name of distinct(task.mutex)) keys.push(`mutex:${name}`);
    this.#retryFacts.set(candidate, { task, keys: Object.freeze(keys) });
    return keys;
  }

  #retryProof(name: string) {
    const claim = this.#claims.get(name);
    if (typeof claim !== "object") throw new Error(`Missing retry evidence for quota ${name}`);
    if ("retry" in claim) return claim.retry;
    const retry = Object.freeze(claim.contributors.map(candidate => this.#retryKeys(candidate)));
    this.#claims.set(name, { total: claim.total, retry });
    return retry;
  }

  // The host still watches every reported pool and the caller's own
  // suspension. If any real balance is short, no additional proof is needed.
  setUsageWithRetry(ticket: Ticket, uses: Uses): Commit<UsageResult> & { retry?: UsageRetry } {
    if (arguments.length > 2) throw new TypeError("setUsageWithRetry: unexpected argument");
    const commit = this.#mutate(undefined, () =>
      this.#setUsage([this.#usageUpdate(ticket, uses, "setUsageWithRetry")], { retry: true }));
    const { result } = commit;
    if (result.ok || !result.reasons.length || result.reasons.some(reason => !reason.queued)) return commit;

    return { ...commit, retry: this.#retryProof(result.reasons[0].name) };
  }

  // Consume a live commit before cleaning up its tasks or request history.
  // The host already records the pools whose actual usage changed. Only
  // withdrawals and losses of eligibility can invalidate prior contributors.
  *usageRetryChanges(delta: Delta, changedPools: readonly string[]) {
    if (!delta.identity) return;
    const { change } = delta;
    const { kind } = change;
    if (kind === "limit") {
      yield `quota:${change.name}`;
      return;
    }
    for (const name of changedPools) yield `quota:${name}`;
    switch (kind) {
      case "condition":
        if (!change.enabled) yield `condition:${change.name}`;
        break;
      case "graph":
        for (const { id } of change.update) yield `task:${id}`;
        for (const id of change.remove) yield `task:${id}`;
        for (const id of change.control?.pause ?? []) yield `task:${id}`;
        break;
      case "paused": case "stopped": case "initialExceeded":
        for (const id of change.ids) yield `task:${id}`;
        break;
      case "cancelled": case "usagePaused": {
        const request = this.#queue.get(change.requestId);
        if (!request) throw new Error(`usageRetryChanges: missing request ${change.requestId}; read before cleanup`);
        yield `task:${request.id}`;
        break;
      }
      case "running":
        for (const name of this.#entry(change.id).task.mutex) yield `mutex:${name}`;
        yield `task:${change.id}`;
        break;
      case "granted": case "succeeded": case "failed":
        yield `task:${change.id}`;
        break;
      case "usage": // Covered by changedPools.
      case "retired": case "pending": case "resident":
      case "queued": case "preCancelled": case "usageResumed":
        break;
      default: throw new Error("Unknown retry change: " + (kind satisfies never));
    }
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
      return this.#setUsage(updates, { batchPath: "setUsage" });
    });
  }

  #original(ticket: unknown, path: string) {
    const raw = record(ticket, `${path}.ticket`, ["id", "run"], true);
    const current = this.#running.get(name(raw.id, `${path}.ticket.id`));
    if (!current || current !== ticket) throw new Error(`${path}.ticket: expected original running ticket`);
    return current;
  }

  #usageUpdate(ticket: unknown, uses: unknown, path: string): UsageUpdate {
    const current = this.#original(ticket, path);
    return { id: current.id, run: current.run, uses: readUses(uses, `${path}.uses`) };
  }

  #setUsage(
    requests: readonly UsageUpdate[], { batchPath, granting, retry }: { batchPath?: string; granting?: string; retry?: boolean } = {},
  ): Plan<UsageResult> {
    const seen = new Set<string>();
    const update: UsageUpdate[] = [];
    let paused = false;
    // A transfer may exceed the safe integer range midway, even when its net change is zero.
    const net = new Map<string, bigint>();
    const singlePath = retry ? "setUsageWithRetry" : "setUsage";
    for (const [i, row] of requests.entries()) {
      const { id, uses } = row;
      const path = batchPath ? `${batchPath}[${i}]` : singlePath;
      if (seen.has(id)) throw new Error(`${path}: duplicate target ${id}`);
      seen.add(id);
      const before = this.#entry(id).task.uses;
      if (sameUses(before, uses)) continue;
      const pending = this.#queue.pending(id);
      if (pending && pending.requestId !== granting) throw new Error(`Cancel the pending usage request on ${id} first`);
      this.#checkQuotas(row, path);
      update.push(Object.freeze(row));
      const suspended = this.#suspended.has(id);
      for (const [key, n] of Object.entries(before)) net.set(key, (net.get(key) ?? 0n) - BigInt(n));
      for (const [key, n] of Object.entries(uses)) {
        if (suspended && (!Object.hasOwn(before, key) || n > before[key]!)) paused = true;
        net.set(key, (net.get(key) ?? 0n) + BigInt(n));
      }
    }
    if (paused) return { change: null, result: { ok: false, paused: true, reasons: [] } };
    if (!update.length) return { change: null, result: { ok: true } };

    const reasons: Shortage[] = [];
    // A single composite contender may appear in every pool being changed.
    // Check its constraints once for this operation, not once per pool.
    const protect = !granting && this.#ready.maySelect;
    const checked = protect && net.size > 1 ? new Map<Candidate, boolean>() : undefined;
    for (const [name, amount] of net) {
      if (amount <= 0n) continue;
      const { used, limit } = this.#pools.get(name)!;
      const balance = limit - used;
      const queued = protect && amount <= balance
        ? this.#claimed(name, balance, checked, retry ? balance - Number(amount) : undefined)
        : 0;
      if (amount > balance - queued) {
        reasons.push({
          kind: "quota", name, used, limit,
          ...(queued && { queued }),
          amount: amount <= Number.MAX_SAFE_INTEGER ? Number(amount) : amount.toString(),
        });
      }
    }
    if (reasons.length) return { change: null, result: { ok: false, reasons } };
    return {
      change: { kind: "usage", update: Object.freeze(update) },
      publish: () => {
        if (!granting) this.#queue.replaceUsage(update, this.#revision + 1);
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
        const pending = this.#queue.pending(id);
        if (pending) this.#queue.transition(pending.requestId, "cancelled", this.#revision + 1);
        this.#queue.setResident(id, false);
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
    const queue = this.#queue.snapshot();
    // The order of a reverse index can change when a graph is rebuilt.
    // Serialize failures in task order, independent of that derived index.
    const initialExceeded: string[] = [];
    if (this.#overCapacity.size) {
      for (const id of this.#tasks.keys()) if (this.#overCapacity.has(id)) initialExceeded.push(id);
    }
    return {
      lastRun: this.#run,
      retired: [...this.#retired],
      admission: Array.from(this.#ready.ids(), id => this.#ref(id)),
      limits: Object.fromEntries([...this.#pools].map(([key, pool]) => [key, pool.limit])),
      conditions: Object.fromEntries(this.#conditions),
      ...(queue && { queue }),
      ...(this.#initial !== "auto" && { initialCapacity: this.#initial }),
      ...(initialExceeded.length && { initialExceeded }),
      ...(this.#suspended.size && { suspended: [...this.#suspended] }),
    };
  }

  snapshot(): Snapshot {
    const header = this.#snapshotHeader();
    if (header.queue) header.queue = structuredClone(header.queue);
    return checkpoint({
      ...header,
      tasks: structuredClone([...this.#tasks.values()]),
    }, this.#revision, this.#identity);
  }

  static restore(input: unknown, deltas: unknown = [], initial?: InitialCapacity): State {
    const snapshot = readSnapshot(input);
    const { revision, identity } = snapshot;
    if (checksum(snapshot, revision, identity) !== snapshot.checksum) {
      throw new Error("snapshot.checksum: contents do not match this revision and identity");
    }
    const state = State.#rebuild(snapshot, revision, identity, initial ?? snapshot.initialCapacity ?? "auto");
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
      case "resident": return this.#resident(change.id, change.run, change.resident);
      case "queued": case "preCancelled": return this.#enqueue(change, "replay");
      case "usagePaused": case "usageResumed": case "cancelled":
        return this.#controlUsage(change.kind, change.requestId);
      case "granted": {
        const plan = this.#admit(change.deferred);
        if (plan.change?.kind !== "granted" || plan.change.requestId !== change.requestId) {
          throw new Error(`${path}: grant is not the first eligible request`);
        }
        return plan;
      }
      case "usage": {
        const target = `${path}.update`;
        for (const [i, { id, run }] of change.update.entries()) {
          if (!this.ticket(id, run)) {
            throw new Error(`${target}[${i}].run: invalid running execution for ${id}`);
          }
        }
        const plan = this.#setUsage(change.update, { batchPath: target });
        if (!plan.change && !plan.result.ok) {
          if (plan.result.paused) throw new Error(`${target}: suspended task cannot increase usage`);
          const quotas = plan.result.reasons.map(reason => reason.name);
          throw new Error(`${target}: insufficient quota for net increase: ${quotas.join(", ")}`);
        }
        return plan;
      }
      case "graph": return this.#edit(change);
      case "retired": return this.#cleanup(change.ids, change.limits);
      case "paused": case "pending": return this.#pause(change.ids, change.kind);
      case "stopped": return this.#stop(change.ids);
      case "initialExceeded": return this.#expireInitial();
      case "running": {
        if (change.deferred) return this.#admit(change.deferred, change.run);
        const entry = this.#entry(change.id);
        const allowed = change.policy ? this.#eligible().includes(change.id) : this.#firstStartId() === change.id;
        if (!allowed) throw new Error(`${path}: ineligible run or invalid admission order for ${change.id}`);
        return this.#start(entry, change);
      }
      case "succeeded": case "failed": return this.#settle(change.id, change.kind);
    }
  }

  static #rebuild(snapshot: SnapshotData, revision: number, identity: string, initial: InitialCapacity): State {
    const state = new State(undefined, initial);
    state.#configure(snapshot);
    state.#revision = revision;
    state.#identity = identity;
    state.#run = snapshot.lastRun;
    state.#retired = new Set(snapshot.retired);
    for (const id of snapshot.suspended ?? []) state.#suspended.add(id);
    for (const entry of snapshot.tasks) {
      const { task, status } = entry;
      state.#checkQuotas(task);
      state.#tasks.set(task.id, entry);
      state.#index(task.id, undefined, task);
      state.#status(entry, status);
      // A later limit reduction may leave the graph over capacity.
      if (status === "running" && entry.run !== null) state.#occupy(task, entry.run);
    }
    for (const id of snapshot.initialExceeded ?? []) {
      if (!waiting(state.#entry(id).status) || state.#overCapacity.has(id)) {
        throw new Error(`Invalid initial capacity failure on ${id}`);
      }
      state.#overCapacity.add(id);
    }
    if (initial === "host") state.#overCapacity.clear();
    const ids = snapshot.admission.map(ref => ref.id);
    for (const id of ids) state.#ready.append(id);
    for (const entry of snapshot.tasks) {
      state.#ready.refresh(state.#effective(entry));
      if (initial !== "host" && waiting(entry.status) && state.#overLimit(entry.task) !== undefined) {
        state.#overCapacity.add(entry.task.id);
      }
    }
    if (snapshot.queue) state.#queue.restore(snapshot.queue, revision);
    const count = state.#queue.size + (state.#byStatus.get("pending")?.size ?? 0) + (state.#byStatus.get("paused")?.size ?? 0);
    if (ids.length !== count) throw new Error("Incomplete admission queue");
    for (const ref of snapshot.admission) {
      state.#checkRef(ref);
      if (ref.kind === "start" && !waiting(state.#entry(ref.id).status)) {
        throw new Error(`Invalid admission start for ${ref.id}`);
      }
    }
    checkOrder(ids, id => state.#queue.pending(id) ? undefined : state.#entry(id).task);
    return state;
  }

  fork(): State {
    // Definitions are deeply frozen. Only mutable entries and execution tickets need new identities.
    return State.#rebuild({
      ...this.#snapshotHeader(),
      tasks: Array.from(this.#tasks.values(), entry => ({ ...entry })),
    }, this.#revision, this.#identity, this.#initial);
  }
}
