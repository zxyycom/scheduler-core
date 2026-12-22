import { waiting, type Definition, type Entry } from "./model.ts";

export type Candidate = {
  task: Pick<Definition, "id" | "mutex" | "requires" | "uses">;
  position: number;
  kind: "start" | "usage";
};

export function rank(a: Candidate, b: Candidate): number {
  return a.position - b.position;
}

export type Blocker =
  | { kind: "condition" | "mutex" | "delivery"; name: string }
  | { kind: "quota"; name: string; amount: number };

// A linked node is either in the active heap (null), in a waiting bucket,
// or in a group. Only individual items can belong to a group.
type Wait = { bucket: Bucket; slot: number | Group };
type Item = { entry: Candidate; at: number; location: Group | Wait | null };
type Group = { members: Item[]; common: Set<string>; at: number; location: Wait | null };
type Node = Item | Group;
type Bucket = {
  kind: Blocker["kind"];
  name: string;
  nodes: Map<number | Group, Node>;
  minimum: number;
};

function head(node: Node): Item {
  return "members" in node ? node.members[0]! : node;
}

function before(a: Node, b: Node) {
  return rank(head(a).entry, head(b).entry) < 0;
}

function place<T extends Node>(heap: T[], index: number, item: T, root = 0) {
  const put = (at: number, value: T) => {
    heap[at] = value;
    value.at = at;
  };
  while (index > root) {
    const parent = Math.floor((index - 1) / 2);
    if (!before(item, heap[parent]!)) break;
    put(index, heap[parent]!);
    index = parent;
  }
  while (2 * index + 1 < heap.length) {
    let child = 2 * index + 1;
    const right = heap[child + 1];
    if (right && before(right, heap[child]!)) child++;
    if (!before(heap[child]!, item)) break;
    put(index, heap[child]!);
    index = child;
  }
  put(index, item);
}

function heapify(heap: Node[]) {
  for (let i = Math.floor(heap.length / 2) - 1; i >= 0; i--) place(heap, i, heap[i]!, i);
}

function detach<T extends Node>(heap: T[], index: number) {
  heap[index]!.at = -1;
  const last = heap.pop()!;
  if (index < heap.length) place(heap, index, last);
}

function declarationKey(reason: Blocker) {
  return reason.kind === "quota" ? `quota:${reason.amount}:${reason.name}` : `${reason.kind}:${reason.name}`;
}

// Intersect only on arrival. Departures cannot invalidate a shared predicate;
// missing a newly common one merely forces an individual recheck.
function join(item: Item, group?: Group): Group {
  const { task } = item.entry;
  const common = new Set<string>();
  const consider = (reason: Blocker) => {
    const key = declarationKey(reason);
    if (!group || group.common.has(key)) common.add(key);
  };
  for (const name of task.requires) consider({ kind: "condition", name });
  for (const name of task.mutex) consider({ kind: "mutex", name });
  for (const [name, amount] of Object.entries(task.uses)) consider({ kind: "quota", name, amount });
  if (group) group.common = common;
  else group = { at: -1, location: null, members: [], common };
  item.location = group;
  place(group.members, group.members.length, item);
  return group;
}

export class Ready {
  #entry: (id: string) => Entry;
  // One outstanding request per task: either its start or its running
  // ticket's replacement. Pausing or parking never removes its position.
  #positions = new Map<string, number>();
  #tail = 0;
  #remaining = new Map<string, number>();
  #items = new Map<string, Item>();
  #active: Node[] = [];
  #waiting: Record<Blocker["kind"], Map<string, Bucket>> = {
    condition: new Map(), mutex: new Map(), quota: new Map(), delivery: new Map(),
  };
  #dirty = new Set<Bucket>();

  constructor(entry: (id: string) => Entry) {
    this.#entry = entry;
  }

  ids() { return this.#positions.keys(); }
  position(id: string) { return this.#positions.get(id); }

  append(id: string) {
    this.#positions.set(id, ++this.#tail);
  }

  leave(id: string) {
    this.remove(id);
    this.#positions.delete(id);
  }

  reorder(ids: readonly string[]) {
    this.#positions.clear();
    this.#tail = 0;
    for (const id of ids) this.append(id);
    // Keep blocker indexes intact. Repair parked and active group heaps
    // before repairing the outer heap, which compares their heads.
    const groups = new Set<Group>();
    for (const { entry, location } of this.#items.values()) {
      entry.position = this.#positions.get(entry.task.id)!;
      if (location && "members" in location) groups.add(location);
    }
    for (const group of groups) heapify(group.members);
    heapify(this.#active);
  }

  refresh(entry: Entry): void {
    const { id, dependsOn, observes } = entry.task;
    this.remove(id);
    if (entry.status !== "pending") return;

    // Count occurrences, matching the weights in State's reverse buckets.
    let remaining = 0;
    for (const target of dependsOn) {
      if (this.#entry(target).status !== "succeeded") remaining++;
    }
    for (const target of observes) {
      const { status } = this.#entry(target);
      if (waiting(status) || status === "running") remaining++;
    }
    if (remaining) this.#remaining.set(id, remaining);
    else this.insert(entry.task, "start");
  }

  remove(id: string): void {
    this.#remaining.delete(id);
    const item = this.#items.get(id);
    if (!item) return;
    this.#items.delete(id);
    this.#withdraw(item);
  }

  retarget(entry: Entry): void {
    const item = this.#items.get(entry.task.id);
    if (!item) return;
    this.#withdraw(item);
    item.entry.task = entry.task;
    place(this.#active, this.#active.length, item);
  }

  release(id: string, count: number): void {
    const remaining = this.#remaining.get(id);
    if (remaining === undefined) return;
    const entry = this.#entry(id);
    if (entry.status !== "pending") return;
    if (remaining > count) {
      this.#remaining.set(id, remaining - count);
      return;
    }
    this.#remaining.delete(id);
    this.insert(entry.task, "start");
  }

  insert(task: Candidate["task"], kind: Candidate["kind"]) {
    const entry = { task, kind, position: this.#positions.get(task.id)! };
    const item: Item = { entry, at: -1, location: null };
    this.#items.set(entry.task.id, item);
    place(this.#active, this.#active.length, item);
  }

  candidate(id: string) { return this.#items.get(id)?.entry; }
  get maySelect() { return this.#active.length > 0 || this.#dirty.size > 0; }

  notify(kind: Blocker["kind"], name: string): void {
    const bucket = this.#waiting[kind].get(name);
    if (bucket) this.#dirty.add(bucket);
  }

  #withdraw(node: Node): void {
    const { location, at } = node;
    node.location = null;
    if (!location) return detach(this.#active, at);
    if ("members" in location) {
      const group = location;
      detach(group.members, at);
      if (!group.members.length) this.#withdraw(group);
      else if (at === 0 && !group.location) place(this.#active, group.at, group);
      return;
    }
    const { bucket, slot } = location;
    bucket.nodes.delete(slot);
    if (!bucket.nodes.size) {
      this.#waiting[bucket.kind].delete(bucket.name);
      this.#dirty.delete(bucket);
    }
  }

  #park(node: Node, reason: Blocker) {
    const { kind, name } = reason;
    const index = this.#waiting[kind];
    let bucket = index.get(name);
    if (!bucket) {
      bucket = { kind, name, nodes: new Map(), minimum: Infinity };
      index.set(name, bucket);
    }
    const demand = reason.kind === "quota" ? reason.amount : 0;
    // Removing the smallest request may weaken this bound, never strengthen it.
    bucket.minimum = Math.min(bucket.minimum, demand);
    let slot: Wait["slot"] = demand;
    const other = bucket.nodes.get(demand);
    if (other && "members" in other) {
      if ("entry" in node) {
        join(node, other);
        return;
      }
      slot = node; // Keep two existing heaps rather than copying their members.
    } else if (other) {
      if ("entry" in node) node = join(node);
      join(other, node);
    }
    node.location = { bucket, slot };
    bucket.nodes.set(slot, node);
  }

  #wake(quotaBalance: (name: string) => number) {
    for (const bucket of this.#dirty) {
      if (bucket.kind === "quota" && quotaBalance(bucket.name) < bucket.minimum) continue;
      this.#waiting[bucket.kind].delete(bucket.name);
      for (const node of bucket.nodes.values()) {
        node.location = null;
        place(this.#active, this.#active.length, node);
      }
    }
    this.#dirty.clear();
  }

  first(probe: (entry: Candidate) => Blocker | null, quotaBalance: (name: string) => number): Candidate | undefined {
    if (this.#dirty.size) this.#wake(quotaBalance);
    while (this.#active.length) {
      const node = this.#active[0]!;
      const item = head(node);
      const reason = probe(item.entry);
      if (!reason) return item.entry;
      if ("members" in node && !node.common.has(declarationKey(reason))) {
        this.#withdraw(item);
        this.#park(item, reason);
        continue;
      }
      detach(this.#active, 0);
      this.#park(node, reason);
    }
    return undefined;
  }

  *entries(): Iterable<Candidate> {
    for (const item of this.#items.values()) yield item.entry;
  }
}
