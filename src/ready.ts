import { waiting, type Entry } from "./model.ts";

export function rank(a: Entry, b: Entry): number {
  return b.task.priority - a.task.priority || a.order - b.order;
}

export type Blocker =
  | { kind: "condition" | "mutex"; name: string }
  | { kind: "quota"; name: string; amount: number };

// Only a group's head competes in the active heap. A waiting node instead
// occupies one slot, keyed by demand or by the group itself on collision.
type Position = { at: number; wait: { bucket: Bucket; slot: number | Group } | null };
type Item = Position & { entry: Entry; group: Group | null };
type Group = Position & { members: Item[]; common: Set<string> };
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

function place<T extends Node>(heap: T[], index: number, item: T) {
  const put = (at: number, value: T) => {
    heap[at] = value;
    value.at = at;
  };
  while (index > 0) {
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

function detach<T extends Node>(heap: T[], node: T) {
  const last = heap.pop()!;
  if (node.at < heap.length) place(heap, node.at, last);
  node.at = -1;
}

function predicate(kind: Blocker["kind"], name: string, amount = 0) {
  return `${kind}:${amount}:${name}`;
}

// Intersect only on arrival. Departures cannot invalidate a shared predicate;
// missing a newly common one merely forces an individual recheck.
function join(item: Item, group?: Group): Group {
  const { task } = item.entry;
  const common = new Set<string>();
  const consider = (key: string) => {
    if (!group || group.common.has(key)) common.add(key);
  };
  for (const name of task.requires) consider(predicate("condition", name));
  for (const name of task.mutex) consider(predicate("mutex", name));
  for (const [name, amount] of Object.entries(task.uses)) consider(predicate("quota", name, amount));
  if (group) group.common = common;
  else group = { at: -1, wait: null, members: [], common };
  item.group = group;
  place(group.members, group.members.length, item);
  return group;
}

export class Ready {
  #entry: (id: string) => Entry;
  #remaining = new Map<string, number>();
  #items = new Map<string, Item>();
  #active: Node[] = [];
  #waiting: Record<Blocker["kind"], Map<string, Bucket>> = {
    condition: new Map(), mutex: new Map(), quota: new Map(),
  };
  #dirty = new Set<Bucket>();

  constructor(entry: (id: string) => Entry) {
    this.#entry = entry;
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
    else this.#insert(entry);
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
    item.entry = entry;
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
    this.#insert(entry);
  }

  #insert(entry: Entry) {
    const item: Item = { entry, at: -1, group: null, wait: null };
    this.#items.set(entry.task.id, item);
    place(this.#active, this.#active.length, item);
  }

  notify(kind: Blocker["kind"], name: string): void {
    const bucket = this.#waiting[kind].get(name);
    if (bucket) this.#dirty.add(bucket);
  }

  #withdraw(node: Node) {
    if ("group" in node && node.group) {
      const group = node.group;
      const wasHead = node.at === 0;
      node.group = null;
      detach(group.members, node);
      if (!group.members.length) this.#withdraw(group);
      else if (wasHead && !group.wait) place(this.#active, group.at, group);
      return;
    }
    if (!node.wait) return detach(this.#active, node);
    const { bucket, slot } = node.wait;
    node.wait = null;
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
    let slot: number | Group = reason.kind === "quota" ? reason.amount : 0;
    // Removing the smallest request may weaken this bound, never strengthen it.
    bucket.minimum = Math.min(bucket.minimum, slot);
    const other = bucket.nodes.get(slot);
    if (other && "members" in other) {
      if (!("members" in node)) {
        join(node, other);
        return;
      }
      slot = node; // Keep two existing heaps rather than copying their members.
    } else if (other) {
      other.wait = null;
      if (!("members" in node)) node = join(node);
      join(other, node);
    }
    node.wait = { bucket, slot };
    bucket.nodes.set(slot, node);
  }

  #wake(available: (name: string) => number) {
    for (const bucket of this.#dirty) {
      if (bucket.kind === "quota" && available(bucket.name) < bucket.minimum) continue;
      this.#waiting[bucket.kind].delete(bucket.name);
      for (const node of bucket.nodes.values()) {
        node.wait = null;
        place(this.#active, this.#active.length, node);
      }
    }
    this.#dirty.clear();
  }

  first(probe: (entry: Entry) => Blocker | null, available: (name: string) => number): Entry | undefined {
    if (this.#dirty.size) this.#wake(available);
    while (this.#active.length) {
      const node = this.#active[0]!;
      const item = head(node);
      const reason = probe(item.entry);
      if (!reason) return item.entry;
      if ("members" in node) {
        const key = predicate(reason.kind, reason.name, reason.kind === "quota" ? reason.amount : 0);
        if (!node.common.has(key)) {
          this.#withdraw(item);
          this.#park(item, reason);
          continue;
        }
      }
      detach(this.#active, node);
      this.#park(node, reason);
    }
    return undefined;
  }

  *entries(): Iterable<Entry> {
    for (const item of this.#items.values()) yield item.entry;
  }
}
