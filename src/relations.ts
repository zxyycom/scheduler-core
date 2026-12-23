import { isDeepStrictEqual } from "node:util";
import { flag, integer, items, name, names, record } from "./model.ts";

export type RelationObject = {
  id: string; onDemand?: boolean; dependsOn?: readonly string[]; observes?: readonly string[];
};
type Need = { from: string; to: string; source?: string };
type Cause = { id: string; source: string };
type Settlement = { id: string; ok: boolean };
export type RelationEdit = {
  revision?: number;
  add?: readonly RelationObject[];
  needs?: readonly (Need & { remove?: boolean })[];
  holds?: readonly (Cause & { until?: string | readonly string[]; remove?: boolean })[];
  settle?: readonly Settlement[];
  remove?: readonly string[];
};
export type RelationResult = {
  revision: number;
  changed: string[];
  lost: string[];
  ready: string[];
  blocked: { id: string; by: string }[];
  released: Cause[];
};
export type RelationSnapshot = {
  version: 1; revision: number;
  add: RelationObject[];
  needs: Need[];
  holds: (Cause & { until?: string[] })[];
  settle: Settlement[];
};

type Demands = Map<string, Set<string>>;
type Position = {
  onDemand: boolean;
  ok?: boolean;
  // 只保留未解除的前置。true 要求成功，false 只要求结束。
  waiting: Map<string, boolean>;
  successors: Set<string>;
  needs: Demands;
  needers: Demands;
  holds: Map<string, Set<string> | undefined>;
  releases: Map<string, Cause>;
  needed: boolean;
  allowed: boolean;
};

// 两种环分开检查。需求按来源到工作的顺序求值，共享的下游只计算一次。
function topology(roots: Iterable<string>, edges: (id: string) => Iterable<string>) {
  const visiting = new Set<string>();
  const done = new Set<string>();
  for (const root of roots) {
    const stack = [{ id: root, exit: false }];
    while (stack.length) {
      const { id, exit } = stack.pop()!;
      if (exit) {
        visiting.delete(id);
        done.add(id);
      } else if (!done.has(id)) {
        if (visiting.has(id)) throw new RangeError(`Relation cycle through ${id}`);
        visiting.add(id);
        stack.push({ id, exit: true });
        for (const next of edges(id)) stack.push({ id: next, exit: false });
      }
    }
  }
  return [...done].reverse();
}

export class Relations {
  #positions = new Map<string, Position>();
  #revision = 0;
  #holds = 0;
  #writing = false;
  #previews?: WeakMap<RelationResult, { publish(): RelationResult; allowed(id: string): boolean }>;

  get revision() { return this.#revision; }
  get hasHolds() { return this.#holds > 0; }
  has(id: string) { return this.#positions.has(id); }
  #get(id: string) {
    const row = this.#positions.get(id);
    if (!row) throw new RangeError(`Unknown relation object: ${id}`);
    return row;
  }
  settled(id: string) { return this.#get(id).ok; }
  needed(id: string) { return this.#get(id).needed; }
  allowed(id: string, preview?: RelationResult) {
    return preview === undefined ? this.#get(id).allowed : this.#plan(preview).allowed(id);
  }
  waiting(id: string) { return this.#get(id).waiting.size > 0; }
  prerequisites(id: string) {
    const dependsOn: string[] = [], observes: string[] = [];
    for (const [key, required] of this.#get(id).waiting) (required ? dependsOn : observes).push(key);
    return { dependsOn, observes };
  }
  hasSuccessors(id: string) { return this.#get(id).successors.size > 0; }
  successors(id: string) { return [...this.#get(id).successors]; }
  needs(id: string) { return [...this.#get(id).needs.keys()]; }
  demands(from: string) { return this.#appendNeeds(from, []); }
  #appendNeeds(from: string, rows: Need[]) {
    for (const [to, sources] of this.#get(from).needs) {
      for (const source of sources) rows.push({ from, to, ...(source && { source }) });
    }
    return rows;
  }
  // 反查不依赖需求边最初的登记顺序；快照按需求方保存，恢复时也只按引用返回。
  needers(id: string) { return [...this.#get(id).needers.keys()].sort(); }
  held(id: string, source?: string) {
    const holds = this.#get(id).holds;
    return source === undefined ? holds.size > 0 : holds.has(source);
  }
  holding(id: string) {
    return Array.from(this.#get(id).holds, ([source, until]) => ({ source, ...(until && { until: [...until] }) }));
  }

  snapshot(): RelationSnapshot {
    const data: RelationSnapshot = { version: 1, revision: this.#revision, add: [], needs: [], holds: [], settle: [] };
    for (const [id, row] of this.#positions) {
      const { dependsOn, observes } = this.prerequisites(id);
      data.add.push({ id, ...(row.onDemand && { onDemand: true }), ...(dependsOn.length && { dependsOn }),
        ...(observes.length && { observes }) });
      if (row.needs.size) this.#appendNeeds(id, data.needs);
      for (const hold of this.holding(id)) data.holds.push({ id, ...hold });
      if (row.ok !== undefined) data.settle.push({ id, ok: row.ok });
    }
    return data;
  }

  static restore(input: unknown) {
    const { version, revision, ...facts } = record(input, "snapshot",
      ["version", "revision", "add", "needs", "holds", "settle"], true);
    if (version !== 1) throw new Error("snapshot.version: expected 1");
    const result = new Relations();
    result.#apply(facts, true);
    result.#revision = integer(revision, "snapshot.revision", result.revision);
    // 恢复不能顺便释放条件、吞掉无效边或派生未保存的结算。
    if (!isDeepStrictEqual(result.snapshot(), { version, revision, ...facts })) {
      throw new Error("Inconsistent relation snapshot");
    }
    return result;
  }

  #plan(preview: RelationResult) {
    const plan = this.#previews?.get(preview);
    if (!plan) throw new Error("Expected an unused preview of this instance and revision");
    return plan;
  }
  apply(preview: RelationResult) {
    if (this.#writing) throw new Error("Cannot reenter a Relations mutation");
    const plan = this.#plan(preview);
    this.#previews!.delete(preview);
    return plan.publish();
  }
  preview(change: RelationEdit) { return this.#apply(change, false); }
  edit(change: RelationEdit) { return this.#apply(change, true); }

  #apply(input: unknown, commit: boolean): RelationResult {
    if (this.#writing) throw new Error("Cannot reenter a Relations mutation");
    this.#writing = true;
    try {
      return this.#prepare(input, commit);
    } finally {
      this.#writing = false;
    }
  }

  #prepare(input: unknown, commit: boolean): RelationResult {
    const fields = ["revision", "add", "needs", "holds", "settle", "remove"];
    const { revision, add = [], needs = [], holds = [], settle = [], remove = [] } = record(input, "relations", fields);
    if (revision !== undefined && integer(revision, "revision") !== this.#revision) {
      throw new RangeError("Stale relation revision");
    }
    const result: RelationResult = { revision: this.#revision, changed: [], lost: [], ready: [], blocked: [], released: [] };
    const base = this.#positions;
    const draft = new Map<string, Position>();
    const removed = new Set<string>();
    const seen = new Set<string>();
    const demand = new Set<string>();
    const waits = new Set<string>();
    const finished = new Set<string>();
    const get = (id: string) => draft.get(id) ?? this.#get(id);

    // 只复制实际写入的端点。内层来源集合在增删成员时另行复制。
    function write(id: string) {
      let row = draft.get(id);
      if (!row) {
        const old = get(id);
        row = { ...old, waiting: new Map(old.waiting), successors: new Set(old.successors),
          holds: new Map(old.holds), releases: new Map(old.releases) };
        draft.set(id, row);
      }
      return row;
    }
    function unique(key: string) {
      if (seen.has(key)) throw new RangeError(`Duplicate relation change: ${key}`);
      seen.add(key);
      return key;
    }
    function target(value: unknown, path: string) {
      const id = name(value, path);
      get(id);
      if (removed.has(id)) throw new RangeError(`Removed relation object: ${id}`);
      return id;
    }

    for (const id of names(remove, "remove")) {
      this.#get(id);
      if (removed.has(id)) throw new RangeError(`Duplicate removal: ${id}`);
      removed.add(id);
    }
    const additions = items(add, "add").map((item, i) => {
      const at = `add[${i}]`;
      const row = record(item, at, ["id", "onDemand", "dependsOn", "observes"]);
      const id = name(row.id, at + ".id");
      if (draft.has(id) || base.has(id)) throw new RangeError(`Duplicate relation object: ${id}`);
      draft.set(id, { onDemand: row.onDemand === undefined ? false : flag(row.onDemand, at + ".onDemand"),
        waiting: new Map(), successors: new Set(), needs: new Map(), needers: new Map(), holds: new Map(),
        releases: new Map(), needed: false, allowed: false });
      demand.add(id);
      return { id, row, at };
    });
    for (const { id, row, at } of additions) {
      const position = get(id);
      for (const kind of ["dependsOn", "observes"]) {
        if (row[kind] === undefined) continue;
        for (const key of names(row[kind], at + "." + kind)) {
          target(key, at + "." + kind);
          if (position.waiting.has(key)) throw new RangeError(`Duplicate prerequisite: ${id} -> ${key}`);
          position.waiting.set(key, kind === "dependsOn");
          const source = write(key);
          source.successors.add(id);
          if (source.ok !== undefined) finished.add(key);
          waits.add(id);
        }
      }
    }

    // 一对多的来源逐项退出时，不能为每次退出复制剩下的所有边。
    // 同一份来源集合供正反两端读取，只在本次预演内覆盖发生变化的端点对。
    const edges = new Map<Demands, Map<string, Set<string> | null>>();
    function link(from: string, to: string, sources: Set<string> | null) {
      for (const [index, key] of [[get(from).needs, to], [get(to).needers, from]] as const) {
        let changes = edges.get(index);
        if (!changes) edges.set(index, changes = new Map());
        changes.set(key, sources);
      }
      if (get(from).needs.has(to) !== !!sources) demand.add(to);
    }
    function* members(index: Demands) {
      const changes = edges.get(index);
      if (!changes) return yield* index.keys();
      for (const key of index.keys()) if (changes.get(key) !== null) yield key;
      for (const [key, sources] of changes) if (sources && !index.has(key)) yield key;
    }
    for (const [i, item] of items(needs, "needs").entries()) {
      const at = `needs[${i}]`;
      const row = record(item, at, ["from", "to", "source", "remove"]);
      const from = target(row.from, at + ".from"), to = target(row.to, at + ".to");
      const source = row.source === undefined ? "" : name(row.source, at + ".source");
      const drop = row.remove !== undefined && flag(row.remove, at + ".remove");
      unique(JSON.stringify([from, to, source]));
      if (!drop && (get(from).ok !== undefined || get(to).ok !== undefined)) {
        throw new RangeError(`Settled demand endpoint: ${from} -> ${to}`);
      }
      const index = get(from).needs;
      const pending = edges.get(index)?.get(to);
      const old = pending === undefined ? index.get(to) : pending;
      if (!!old?.has(source) !== drop) continue;
      if (drop && old!.size === 1) {
        link(from, to, null);
      } else {
        const sources = old && old !== index.get(to) ? old : new Set(old);
        if (drop) sources.delete(source);
        else sources.add(source);
        link(from, to, sources);
      }
    }

    function release(id: string, source: string) {
      const key = JSON.stringify([id, source]);
      for (const other of get(id).holds.get(source) ?? []) write(other).releases.delete(key);
      if (write(id).holds.delete(source)) {
        if (base.get(id)?.holds.has(source)) result.released.push({ id, source });
        demand.add(id);
      }
    }
    for (const [i, item] of items(holds, "holds").entries()) {
      const at = `holds[${i}]`;
      const row = record(item, at, ["id", "source", "until", "remove"]);
      const id = target(row.id, at + ".id"), source = name(row.source, at + ".source");
      const key = unique(JSON.stringify([id, source]));
      const current = get(id);
      if (row.remove !== undefined && flag(row.remove, at + ".remove")) {
        if (row.until !== undefined) throw new RangeError(at + ": remove by source only");
        if (current.holds.has(source)) release(id, source);
        continue;
      }
      if (current.ok !== undefined) throw new RangeError(`Settled hold target: ${id}`);
      let until: Set<string> | undefined;
      if (row.until !== undefined) {
        const list = typeof row.until === "string" ? [row.until] : names(row.until, at + ".until");
        if (!list.length || new Set(list).size !== list.length) throw new RangeError(at + ": expected distinct conditions");
        until = new Set(list.filter(other => get(target(other, at + ".until")).ok === undefined));
      }
      if (current.holds.has(source)) {
        if (!isDeepStrictEqual(current.holds.get(source), until)) throw new RangeError(`Conflicting hold: ${key}`);
        continue;
      }
      if (until && !until.size) continue;
      write(id).holds.set(source, until);
      if (until) {
        for (const other of until) write(other).releases.set(key, { id, source });
        waits.add(id);
      }
      demand.add(id);
    }

    // 先固定所有直接结算。即使同时停止前置和后继，后继也不是派生阻断。
    for (const [i, item] of items(settle, "settle").entries()) {
      const at = `settle[${i}]`;
      const row = record(item, at, ["id", "ok"]);
      const id = target(row.id, at + ".id"), ok = flag(row.ok, at + ".ok");
      unique(JSON.stringify([id]));
      const current = get(id).ok;
      if (current !== undefined && current !== ok) throw new RangeError(`Conflicting settlement: ${id}`);
      if (current === undefined) {
        write(id).ok = ok;
        finished.add(id);
      }
    }

    function disconnect(id: string) {
      const row = write(id);
      for (const from of members(row.needers)) link(from, id, null);
      for (const to of members(row.needs)) link(id, to, null);
      for (const other of row.waiting.keys()) write(other).successors.delete(id);
      row.waiting.clear();
      for (const [source, until] of row.holds) if (!until) release(id, source);
      demand.add(id);
    }
    for (const id of removed) disconnect(id);
    for (const id of finished) {
      disconnect(id);
      const row = get(id);
      for (const next of row.successors) {
        const child = write(next);
        const required = child.waiting.get(id);
        child.waiting.delete(id);
        if (child.ok !== undefined) continue;
        if (required && !row.ok) {
          child.ok = false;
          result.blocked.push({ id: next, by: id });
          finished.add(next);
        } else if (!child.waiting.size) result.ready.push(next);
      }
      row.successors.clear();
      for (const { id: owner, source } of row.releases.values()) {
        const holds = write(owner).holds;
        let until = holds.get(source)!;
        if (until === base.get(owner)?.holds.get(source)) holds.set(source, until = new Set(until));
        until.delete(id);
        if (!until.size) release(owner, source);
      }
      row.releases.clear();
    }
    for (const id of removed) {
      const row = get(id);
      if (row.successors.size || row.releases.size || row.holds.size) {
        throw new RangeError(`Relation object still referenced: ${id}`);
      }
    }

    topology(waits, function* (id) {
      const row = get(id);
      yield* row.waiting.keys();
      for (const until of row.holds.values()) if (until) yield* until;
    });
    for (const id of topology(demand, key => members(get(key).needs))) {
      if (removed.has(id)) continue;
      const row = get(id);
      let needed = !row.onDemand && row.ok === undefined;
      let allowed = needed;
      for (const from of members(row.needers)) {
        const parent = get(from);
        needed ||= parent.needed;
        allowed ||= parent.allowed;
        if (allowed) break;
      }
      allowed &&= !row.holds.size;
      if (!base.has(id) || row.needed !== needed || row.allowed !== allowed) {
        if (row.needed && !needed && row.ok === undefined) result.lost.push(id);
        const updated = write(id);
        updated.needed = needed;
        updated.allowed = allowed;
        result.changed.push(id);
      }
    }

    if (draft.size || edges.size) result.revision = integer(this.#revision + 1, "revision");
    const publish = () => {
      if (result.revision !== this.#revision) {
        for (const [id, row] of draft) {
          this.#holds += row.holds.size - (base.get(id)?.holds.size ?? 0);
          if (removed.has(id)) base.delete(id);
          else base.set(id, row);
        }
        for (const [index, changes] of edges) {
          for (const [key, sources] of changes) {
            if (sources) index.set(key, sources);
            else index.delete(key);
          }
        }
        this.#revision = result.revision;
        this.#previews = undefined;
      }
      return result;
    };
    if (commit) return publish();
    const preview = structuredClone(result);
    this.#previews ??= new WeakMap();
    this.#previews.set(preview, { publish, allowed: id => get(target(id, "id")).allowed });
    return preview;
  }
}
