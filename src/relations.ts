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
type ConditionalHold = Cause & { until: Set<string> };
type Position = {
  onDemand: boolean;
  ok?: boolean;
  // 只保留未解除的前置。true 要求成功，false 只要求结束。
  waiting: Map<string, boolean>;
  successors: Set<string>;
  needs: Demands;
  needers: Demands;
  holds: Map<string, Set<string> | undefined>;
  releases: Map<string, ConditionalHold>;
  // 每条需求边从低层指向高层。删边不降层，反复改向可累积超过安全整数。
  level: bigint;
  needed: boolean;
  allowed: boolean;
  supporter?: string;
};

// 固定需求图上每个位置只入堆一次，取出前它自己的许可和层号不会变。
class PermissionQueue {
  #heap: { id: string; row: Position }[] = [];

  add(id: string, row: Position) {
    const heap = this.#heap;
    let i = heap.length;
    while (i) {
      const parent = Math.floor((i - 1) / 2);
      if (heap[parent].row.level <= row.level) break;
      heap[i] = heap[parent];
      i = parent;
    }
    heap[i] = { id, row };
  }

  take() {
    const heap = this.#heap;
    const last = heap.pop();
    if (!last || !heap.length) return last;
    const first = heap[0];
    let i = 0;
    while (2 * i + 1 < heap.length) {
      let child = 2 * i + 1;
      if (child + 1 < heap.length && heap[child + 1].row.level < heap[child].row.level) child++;
      if (last.row.level <= heap[child].row.level) break;
      heap[i] = heap[child];
      i = child;
    }
    heap[i] = last;
    return first;
  }
}

// 每类索引独立暂存，避免把正反向的不同值混在一张表里。
// null 只表示删除；false（结束观察）和 undefined（手动暂停）都是有效值。
class IndexEdits<Value, Index extends Map<string, Value> | Set<string> = Map<string, Value>> {
  #edits = new Map<Index, { size: number; changes: Map<string, Value | null> }>();

  get changed() { return this.#edits.size > 0; }

  stage(index: Index, key: string, value: Value | null) {
    let edit = this.#edits.get(index);
    if (!edit) {
      edit = { size: index.size, changes: new Map() };
      this.#edits.set(index, edit);
    }
    const present = edit.changes.has(key) ? edit.changes.get(key) !== null : index.has(key);
    if (value === null && present) edit.size--;
    if (value !== null && !present) edit.size++;
    edit.changes.set(key, value);
    return edit.size;
  }

  size(index: Index) {
    return this.#edits.get(index)?.size ?? index.size;
  }

  get(index: Index & Map<string, Value>, key: string) {
    const changes = this.#edits.get(index)?.changes;
    return changes?.has(key) ? changes.get(key) ?? undefined : index.get(key);
  }

  // 原成员保序，新增成员按本次编辑的登记顺序追加。
  *keys(index: Index) {
    const changes = this.#edits.get(index)?.changes;
    if (!changes) return yield* index.keys();
    for (const key of index.keys()) if (changes.get(key) !== null) yield key;
    for (const [key, value] of changes) if (value !== null && !index.has(key)) yield key;
  }

  publish() {
    for (const [index, { changes }] of this.#edits) {
      for (const [key, value] of changes) {
        if (value === null) index.delete(key);
        else if (index instanceof Set) index.add(key);
        else index.set(key, value);
      }
    }
  }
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
    this.#previews?.delete(preview);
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
    // 固定图传播时兼作入堆登记；true 表示本轮已有直接需求方恢复许可。
    const demandRoots = new Map<string, boolean>();
    const waitRoots = new Set<string>();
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

    const members = new IndexEdits<true, Set<string>>();
    const prerequisites = new IndexEdits<boolean>();
    const demands = new IndexEdits<Set<string>>();
    const restrictions = new IndexEdits<Set<string> | undefined>();
    const releases = new IndexEdits<ConditionalHold>();
    const indexes = [members, prerequisites, demands, restrictions, releases];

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
        releases: new Map(), level: 0n, needed: false, allowed: false });
      demandRoots.set(id, false);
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
          members.stage(source.successors, id, true);
          if (source.ok !== undefined) finished.add(key);
          waitRoots.add(id);
        }
      }
    }

    function orderAfter(parent: Position, id: string) {
      if (get(id).level <= parent.level) write(id).level = parent.level + 1n;
    }
    // 同一份来源集合供正反两端读取，只在本次预演内覆盖发生变化的端点对。
    function link(from: string, to: string, sources: Set<string> | null) {
      const owner = get(from), work = get(to);
      demands.stage(owner.needs, to, sources);
      demands.stage(work.needers, from, sources);
      if (!sources && work.supporter === from) write(to).supporter = undefined;
      if (owner.needs.has(to) !== !!sources) {
        demandRoots.set(to, false);
        if (sources) orderAfter(owner, to);
      }
    }
    const emptied: { from: string; to: string; sources: Set<string> }[] = [];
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
        const remaining = members.stage(sources, source, drop ? null : true);
        if (!remaining) emptied.push({ from, to, sources });
      } else {
        // 新建的端点对尚未发布，可直接收集来源。
        const added = demands.get(owner.needs, to);
        if (added) added.add(source);
        else link(from, to, new Set([source]));
      }
    }
    // 同次编辑可能先删完旧来源再补新来源，只有最终为空才拆边、重算下游。
    for (const { from, to, sources } of emptied) {
      if (!members.size(sources)) link(from, to, null);
    }

    // 限制增删都登记位置，提交时按各位置的净变化维护总数。
    function release(id: string, source: string) {
      const index = write(id).holds;
      restrictions.stage(index, source, null);
      if (index.has(source)) result.released.push({ id, source });
      demandRoots.set(id, false);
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
        for (const other of current.holds.get(source) ?? []) releases.stage(get(other).releases, key, null);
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
      restrictions.stage(write(id).holds, source, until);
      if (until) {
        // 同组反查共享正向的剩余条件，结算一项只需删它自己的键。
        const cause = { id, source, until };
        for (const other of until) releases.stage(get(other).releases, key, cause);
        waitRoots.add(id);
      }
      demandRoots.set(id, false);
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
      for (const from of demands.keys(row.needers)) link(from, id, null);
      for (const to of demands.keys(row.needs)) link(id, to, null);
      for (const other of prerequisites.keys(row.waiting)) {
        members.stage(get(other).successors, id, null);
        prerequisites.stage(row.waiting, other, null);
      }
      for (const source of restrictions.keys(row.holds)) {
        if (!restrictions.get(row.holds, source)) release(id, source);
      }
      demandRoots.set(id, false);
    }
    for (const id of removed) disconnect(id);
    for (const id of finished) {
      disconnect(id);
      const row = get(id);
      for (const next of members.keys(row.successors)) {
        const child = get(next);
        const required = child.waiting.get(id);
        members.stage(row.successors, next, null);
        const remaining = prerequisites.stage(child.waiting, id, null);
        if (child.ok !== undefined) continue;
        if (required && !row.ok) {
          write(next).ok = false;
          result.blocked.push({ id: next, by: id });
          finished.add(next);
        } else if (!remaining) result.ready.push(next);
      }
      for (const key of releases.keys(row.releases)) {
        const cause = releases.get(row.releases, key);
        if (!cause) throw new Error(`Missing release condition: ${id} -> ${key}`);
        releases.stage(row.releases, key, null);
        if (!members.stage(cause.until, id, null)) release(cause.id, cause.source);
      }
    }
    for (const id of removed) {
      const row = get(id);
      if (members.size(row.successors) || releases.size(row.releases) || restrictions.size(row.holds)) {
        throw new RangeError(`Relation object still referenced: ${id}`);
      }
    }

    // 两种环分开检查。需求按来源到工作的顺序求值，共享的下游只计算一次。
    postorder("Relation", waitRoots, function* (id) {
      const row = get(id);
      yield* prerequisites.keys(row.waiting);
      for (const source of restrictions.keys(row.holds)) {
        const until = restrictions.get(row.holds, source);
        if (until) yield* members.keys(until);
      }
    });
    if (additions.length || removed.size || finished.size || demands.changed) {
      const downstream = postorder("Relation", demandRoots.keys(), key => demands.keys(get(key).needs));
      for (const id of [...downstream].reverse()) {
        if (removed.has(id)) continue;
        const row = get(id);
        // 新边已约束目标；仅当本层抬高才需向下修正，无须重读所有父边。
        if (row.level > (base.get(id)?.level ?? 0n)) {
          for (const to of demands.keys(row.needs)) orderAfter(row, to);
        }
        let needed = !row.onDemand && row.ok === undefined;
        let allowed = needed;
        for (const from of demands.keys(row.needers)) {
          const parent = get(from);
          needed ||= parent.needed;
          allowed ||= parent.allowed;
          if (allowed) break;
        }
        allowed &&= !restrictions.size(row.holds);
        if (!base.has(id) || row.needed !== needed || row.allowed !== allowed) {
          if (row.needed && !needed && row.ok === undefined) result.lost.push(id);
          const updated = write(id);
          updated.needed = needed;
          updated.allowed = allowed;
          result.changed.push(id);
        }
      }
    } else if (demandRoots.size) {
      // 仅限制来源变化，不改变需求。按最终来源求许可，不预收集未变化位置的下游。
      function permitted(id: string, row: Position) {
        if (!row.needed || restrictions.size(row.holds)) return false;
        if (!row.onDemand || demandRoots.get(id)) return true;
        // 拆边时已清掉提示，仍须读取本轮上游许可。首项命中时不为提示复制位置。
        const { supporter } = row;
        if (supporter && get(supporter).allowed) return true;
        let first = true;
        for (const from of row.needers.keys()) {
          if (from !== supporter && get(from).allowed) {
            if (!first) write(id).supporter = from;
            return true;
          }
          first = false;
        }
        return false;
      }
      // 共同下游出堆前，所有可能改变的上游都已定案。
      const pending = new PermissionQueue();
      for (const id of demandRoots.keys()) pending.add(id, get(id));
      for (let next = pending.take(); next; next = pending.take()) {
        const { id, row } = next;
        const allowed = permitted(id, row);
        if (row.allowed === allowed) continue;
        write(id).allowed = allowed;
        result.changed.push(id);
        for (const to of row.needs.keys()) {
          const supported = demandRoots.get(to);
          if (supported === undefined) pending.add(to, get(to));
          if (supported === undefined || (allowed && !supported)) demandRoots.set(to, allowed);
        }
      }
    }

    if (draft.size || indexes.some(index => index.changed)) result.revision = integer(this.#revision + 1, "revision");
    const publish = () => {
      if (result.revision !== this.#revision) {
        for (const [id, row] of draft) {
          this.#holds += restrictions.size(row.holds) - row.holds.size;
          if (removed.has(id)) base.delete(id);
          else base.set(id, row);
        }
        for (const index of indexes) index.publish();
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
