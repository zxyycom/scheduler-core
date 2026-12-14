import { waiting, type Entry } from "./model.ts";

export function rank(a: Entry, b: Entry): number {
  return b.task.priority - a.task.priority || a.order - b.order;
}

// A batch can replace several live tasks before the first refresh. Keep each
// heap key stable until its own entry is refreshed.
type Candidate = { key: Entry; entry: Entry };

// Fill a hole left by insertion or removal. Only the main heap tracks positions.
function place(heap: Candidate[], index: number, item: Candidate, positions?: Map<string, number>) {
  const put = (at: number, value: Candidate) => {
    heap[at] = value;
    positions?.set(value.key.task.id, at);
  };
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (rank(item.key, heap[parent]!.key) >= 0) break;
    put(index, heap[parent]!);
    index = parent;
  }
  while (2 * index + 1 < heap.length) {
    let child = 2 * index + 1;
    const right = heap[child + 1];
    if (right && rank(right.key, heap[child]!.key) < 0) child++;
    if (rank(item.key, heap[child]!.key) <= 0) break;
    put(index, heap[child]!);
    index = child;
  }
  put(index, item);
}

export class Ready {
  #entry: (id: string) => Entry;
  #remaining = new Map<string, number>();
  #heap: Candidate[] = [];
  #positions = new Map<string, number>();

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
    const index = this.#positions.get(id);
    if (index === undefined) return;
    this.#positions.delete(id);
    const last = this.#heap.pop()!;
    if (index < this.#heap.length) place(this.#heap, index, last, this.#positions);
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
    place(this.#heap, this.#heap.length, { key: { ...entry }, entry }, this.#positions);
  }

  first(accept: (entry: Entry) => boolean): Entry | undefined {
    let best = this.#heap[0];
    if (!best || accept(best.entry)) return best?.entry;

    // Each frontier item heads an unexplored subtree. Expand only rejected
    // heads, leaving the main heap intact even if the predicate throws.
    const frontier: Candidate[] = [];
    while (true) {
      const left = 2 * this.#positions.get(best.key.task.id)! + 1;
      for (let i = left; i <= left + 1 && i < this.#heap.length; i++) {
        place(frontier, frontier.length, this.#heap[i]!);
      }
      if (!frontier.length) return undefined;
      best = frontier[0]!;
      if (accept(best.entry)) return best.entry;
      const last = frontier.pop()!;
      if (frontier.length) place(frontier, 0, last);
    }
  }

  *entries(): Iterable<Entry> {
    for (const item of this.#heap) yield item.entry;
  }
}
