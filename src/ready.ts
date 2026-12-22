import { waiting, type Definition, type Entry } from "./model.ts";

// A request keeps its slot while paused, waiting for predecessors or parked.
// The heap and the ordered map read the same position after a move.
type Slot = { position: number; remaining: number };
export type Candidate = {
  task: Pick<Definition, "id" | "mutex" | "requires" | "uses">;
  slot: Slot;
  kind: "start" | "usage";
};

export function rank(a: Candidate, b: Candidate): number {
  return a.slot.position - b.slot.position;
}

export type Blocker =
  | { kind: "condition" | "mutex" | "delivery"; name: string }
  | { kind: "quota"; name: string; amount: number };

// A linked node is either in the active heap (null), in a waiting bucket,
// or in a group. Only individual items can belong to a group.
type Wait = { bucket: Bucket; key: number | Group };
type Item = Candidate & { at: number; location: Group | Wait | null };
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
  return rank(head(a), head(b)) < 0;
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
  const { task } = item;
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
  #slots = new Map<string, Slot>();
  #tail = 0;
  #items = new Map<string, Item>();
  #active: Node[] = [];
  #waiting: Record<Blocker["kind"], Map<string, Bucket>> = {
    condition: new Map(), mutex: new Map(), quota: new Map(), delivery: new Map(),
  };
  #dirty = new Set<Bucket>();

  constructor(entry: (id: string) => Entry) {
    this.#entry = entry;
  }

  ids() { return this.#slots.keys(); }
  position(id: string) { return this.#slots.get(id)?.position; }

  #slot(id: string) {
    const slot = this.#slots.get(id);
    if (!slot) throw new Error(`Incomplete admission queue: missing ${id}`);
    return slot;
  }

  append(id: string) {
    this.#slots.set(id, { position: ++this.#tail, remaining: 0 });
  }

  leave(id: string) {
    this.deactivate(id);
    this.#slots.delete(id);
  }

  reorder(ids: readonly string[]) {
    const slots = new Map<string, Slot>();
    for (const id of ids) {
      const slot = this.#slots.get(id) ?? { position: 0, remaining: 0 };
      slot.position = slots.size + 1;
      slots.set(id, slot);
    }
    this.#slots = slots;
    this.#tail = slots.size;
    // Keep blocker indexes intact. Repair parked and active group heaps
    // before repairing the outer heap, which compares their heads.
    const groups = new Set<Group>();
    for (const { location } of this.#items.values()) {
      if (location && "members" in location) groups.add(location);
    }
    for (const group of groups) heapify(group.members);
    heapify(this.#active);
  }

  refresh(entry: Entry): void {
    const { id, dependsOn, observes } = entry.task;
    this.deactivate(id);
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
    this.#slot(id).remaining = remaining;
    if (!remaining) this.activate(entry.task, "start");
  }

  deactivate(id: string): void {
    const item = this.#items.get(id);
    if (!item) return;
    this.#items.delete(id);
    this.#withdraw(item);
  }

  retarget(entry: Entry): void {
    const item = this.#items.get(entry.task.id);
    if (!item) return;
    this.#withdraw(item);
    item.task = entry.task;
    place(this.#active, this.#active.length, item);
  }

  release(id: string, count: number): void {
    // State only releases an unrefreshed pending edge, with its full weight.
    const slot = this.#slot(id);
    slot.remaining -= count;
    if (!slot.remaining) this.activate(this.#entry(id).task, "start");
  }

  activate(task: Candidate["task"], kind: Candidate["kind"]) {
    const item: Item = { task, kind, slot: this.#slot(task.id), at: -1, location: null };
    this.#items.set(task.id, item);
    place(this.#active, this.#active.length, item);
  }

  candidate(id: string): Candidate | undefined { return this.#items.get(id); }
  entries(): Iterable<Candidate> { return this.#items.values(); }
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
    const { bucket, key } = location;
    bucket.nodes.delete(key);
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
    let key: Wait["key"] = demand;
    const other = bucket.nodes.get(demand);
    if (other && "members" in other) {
      if ("task" in node) {
        join(node, other);
        return;
      }
      key = node; // Keep two existing heaps rather than copying their members.
    } else if (other) {
      if ("task" in node) node = join(node);
      join(other, node);
    }
    node.location = { bucket, key };
    bucket.nodes.set(key, node);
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
      const reason = probe(item);
      if (!reason) return item;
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
}
