import { isDeepStrictEqual } from "node:util";
import { flag, integer, items, name, names, postorder, record } from "./model.ts";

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
    function target(id: string) {
      if (removed.has(id)) throw new RangeError(`Removed relation object: ${id}`);
      return get(id);
    }

    // 草稿只改位置本身；双向索引共享原表，提交时才写入本次差异。
    function write(id: string) {
      let row = draft.get(id);
      if (!row) {
        row = { ...get(id) };
        draft.set(id, row);
      }
      return row;
    }
    function unique(key: string) {
      if (seen.has(key)) throw new RangeError(`Duplicate relation change: ${key}`);
      seen.add(key);
      return key;
    }

    // null 表示删除；false（结束观察）和 undefined（手动暂停）都是有效值。
    type Edge = boolean | Cause | Set<string> | undefined;
    type Index = Map<string, Edge> | Set<string>;
    const edges = new Map<Index, { size: number; changes: Map<string, Edge | null> }>();
    function stage(index: Set<string>, key: string, value: true | null): number;
    function stage<T extends Edge>(index: Map<string, T>, key: string, value: NoInfer<T> | null): number;
    function stage(index: Index, key: string, value: Edge | null) {
      let edit = edges.get(index);
      if (!edit) edges.set(index, edit = { size: index.size, changes: new Map() });
      const present = edit.changes.has(key) ? edit.changes.get(key) !== null : index.has(key);
      if (value === null && present) edit.size--;
      if (value !== null && !present) edit.size++;
      edit.changes.set(key, value);
      return edit.size;
    }
    function size(index: Index) {
      return edges.get(index)?.size ?? index.size;
    }
    function read<T extends Edge>(index: Map<string, T>, key: string) {
      const changes = edges.get(index)?.changes;
      if (!changes?.has(key)) return index.get(key);
      // stage 只允许写入该索引的值或删除标记。
      return (changes.get(key) ?? undefined) as T | undefined;
    }
    // 原成员保序，新增成员按本次编辑的登记顺序追加。
    function* members(index: Index) {
      const changes = edges.get(index)?.changes;
      if (!changes) return yield* index.keys();
      for (const key of index.keys()) if (changes.get(key) !== null) yield key;
      for (const [key, value] of changes) if (value !== null && !index.has(key)) yield key;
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
          const source = target(key);
          if (position.waiting.has(key)) throw new RangeError(`Duplicate prerequisite: ${id} -> ${key}`);
          position.waiting.set(key, kind === "dependsOn");
          stage(source.successors, id, true);
          if (source.ok !== undefined) finished.add(key);
          waits.add(id);
        }
      }
    }

    // 同一份来源集合供正反两端读取，只在本次预演内覆盖发生变化的端点对。
    function link(from: string, to: string, sources: Set<string> | null) {
      const index = get(from).needs;
      stage(index, to, sources);
      stage(get(to).needers, from, sources);
      if (index.has(to) !== !!sources) demand.add(to);
    }
    for (const [i, item] of items(needs, "needs").entries()) {
      const at = `needs[${i}]`;
      const row = record(item, at, ["from", "to", "source", "remove"]);
      const from = name(row.from, at + ".from"), to = name(row.to, at + ".to");
      const owner = target(from), work = target(to);
      const source = row.source === undefined ? "" : name(row.source, at + ".source");
      const drop = row.remove !== undefined && flag(row.remove, at + ".remove");
      unique(JSON.stringify([from, to, source]));
      if (!drop && (owner.ok !== undefined || work.ok !== undefined)) {
        throw new RangeError(`Settled demand endpoint: ${from} -> ${to}`);
      }
      // 同一来源在本次编辑中只出现一次，判重看原集合；判空看编辑后的大小。
      const sources = owner.needs.get(to);
      if (!!sources?.has(source) !== drop) continue;
      if (sources) {
        const remaining = stage(sources, source, drop ? null : true);
        link(from, to, remaining ? sources : null);
      } else {
        // 新建的端点对尚未发布，可直接收集来源。
        const added = read(owner.needs, to) ?? new Set<string>();
        link(from, to, added.add(source));
      }
    }

    // 限制增删都登记位置，提交时按各位置的净变化维护总数。
    function release(id: string, source: string) {
      const index = write(id).holds;
      stage(index, source, null);
      if (index.has(source)) result.released.push({ id, source });
      demand.add(id);
    }
    for (const [i, item] of items(holds, "holds").entries()) {
      const at = `holds[${i}]`;
      const row = record(item, at, ["id", "source", "until", "remove"]);
      const id = name(row.id, at + ".id"), source = name(row.source, at + ".source");
      const key = unique(JSON.stringify([id, source]));
      const current = target(id);
      if (row.remove !== undefined && flag(row.remove, at + ".remove")) {
        if (row.until !== undefined) throw new RangeError(at + ": remove by source only");
        // 只有手动提前解除才需要拆掉其余条件的反查。
        for (const other of current.holds.get(source) ?? []) stage(get(other).releases, key, null);
        if (current.holds.has(source)) release(id, source);
        continue;
      }
      if (current.ok !== undefined) throw new RangeError(`Settled hold target: ${id}`);
      let until: Set<string> | undefined;
      if (row.until !== undefined) {
        const list = typeof row.until === "string" ? [name(row.until, at + ".until")] : names(row.until, at + ".until");
        until = new Set(list);
        if (!until.size || until.size !== list.length) throw new RangeError(at + ".until: expected distinct conditions");
        for (const other of until) if (target(other).ok !== undefined) until.delete(other);
      }
      if (current.holds.has(source)) {
        if (!isDeepStrictEqual(current.holds.get(source), until)) throw new RangeError(`Conflicting hold: ${key}`);
        continue;
      }
      if (until && !until.size) continue;
      stage(write(id).holds, source, until);
      if (until) {
        for (const other of until) stage(get(other).releases, key, { id, source });
        waits.add(id);
      }
      demand.add(id);
    }

    // 先固定所有直接结算。即使同时停止前置和后继，后继也不是派生阻断。
    for (const [i, item] of items(settle, "settle").entries()) {
      const at = `settle[${i}]`;
      const row = record(item, at, ["id", "ok"]);
      const id = name(row.id, at + ".id"), ok = flag(row.ok, at + ".ok");
      unique(JSON.stringify([id]));
      const current = target(id).ok;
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
      for (const other of members(row.waiting)) {
        stage(get(other).successors, id, null);
        stage(row.waiting, other, null);
      }
      for (const source of members(row.holds)) if (!read(row.holds, source)) release(id, source);
      demand.add(id);
    }
    for (const id of removed) disconnect(id);
    for (const id of finished) {
      disconnect(id);
      const row = get(id);
      for (const next of members(row.successors)) {
        const child = get(next);
        const required = child.waiting.get(id);
        stage(row.successors, next, null);
        const remaining = stage(child.waiting, id, null);
        if (child.ok !== undefined) continue;
        if (required && !row.ok) {
          write(next).ok = false;
          result.blocked.push({ id: next, by: id });
          finished.add(next);
        } else if (!remaining) result.ready.push(next);
      }
      for (const key of members(row.releases)) {
        const { id: owner, source } = read(row.releases, key)!;
        stage(row.releases, key, null);
        const until = read(get(owner).holds, source)!;
        if (!stage(until, id, null)) release(owner, source);
      }
    }
    for (const id of removed) {
      const row = get(id);
      if (size(row.successors) || size(row.releases) || size(row.holds)) {
        throw new RangeError(`Relation object still referenced: ${id}`);
      }
    }

    // 两种环分开检查。需求按来源到工作的顺序求值，共享的下游只计算一次。
    postorder("Relation", waits, function* (id) {
      const row = get(id);
      yield* members(row.waiting);
      for (const source of members(row.holds)) {
        const until = read(row.holds, source);
        if (until) yield* members(until);
      }
    });
    const downstream = postorder("Relation", demand, key => members(get(key).needs));
    for (const id of [...downstream].reverse()) {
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
      allowed &&= !size(row.holds);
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
          this.#holds += size(row.holds) - row.holds.size;
          if (removed.has(id)) base.delete(id);
          else base.set(id, row);
        }
        for (const [index, { changes }] of edges) {
          for (const [key, value] of changes) {
            if (value === null) index.delete(key);
            else if (index instanceof Set) index.add(key);
            else index.set(key, value);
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
    this.#previews.set(preview, { publish, allowed: id => target(id).allowed });
    return preview;
  }
}
