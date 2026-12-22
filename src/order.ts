import type { Definition, QueueMove, QueueRef } from "./model.ts";

// Moves are sequential, but only their final order must be topological.
// Scratch links make a batch of M moves over N positions O(N + M).
export function relocate(ids: string[], moves: readonly QueueMove[], check: (ref: QueueRef) => void) {
  const previous = new Map<string, string>();
  const next = new Map<string, string>();
  const link = (left: string, right: string) => {
    previous.set(right, left);
    next.set(left, right);
  };
  let tail = ""; // An empty task ID is never legal.
  for (const id of ids) {
    link(tail, id);
    tail = id;
  }
  link(tail, "");

  const moved = new Set<string>();
  for (const move of moves) {
    const { target } = move;
    const anchor = "before" in move ? move.before : move.after;
    for (const ref of [target, anchor]) {
      if (!next.has(ref.id)) throw new RangeError(`Not in admission queue: ${ref.id}`);
      check(ref);
    }
    const { id } = target;
    if (id === anchor.id || moved.has(id)) throw new RangeError(`Conflicting move for ${id}`);
    moved.add(id);
    link(previous.get(id)!, next.get(id)!);
    const left = "before" in move ? previous.get(anchor.id)! : anchor.id;
    const right = next.get(left)!;
    link(left, id);
    link(id, right);
  }
  const result: string[] = [];
  for (let id = next.get(""); id; id = next.get(id)) result.push(id);
  return result;
}

// Only starts impose graph constraints. A running predecessor's later
// replacement is not its start and can be moved independently.
type Start = (id: string) => Definition | undefined;

function conflict(ids: string[], start: Start) {
  const unseen = new Set(ids);
  if (unseen.size !== ids.length) throw new Error("Duplicate admission queue entry");
  for (const id of ids) {
    const task = start(id);
    if (!task) continue;
    for (const key of [...task.dependsOn, ...task.observes]) {
      if (unseen.has(key) && start(key)) return { id, predecessor: key };
    }
    unseen.delete(id);
  }
}

export function checkOrder(ids: string[], start: Start) {
  const edge = conflict(ids, start);
  if (edge) throw new RangeError(`Admission order: ${edge.id} must follow ${edge.predecessor}`);
}

// Kahn's algorithm with the original position as the tie-breaker. Edges
// outside this group are already satisfied by the unchanged prefix.
export function topological(ids: string[], start: Start) {
  // Most appends already satisfy their edges. Build the reverse graph only
  // when the same check used for explicit moves finds a forward reference.
  if (ids.length < 2 || !conflict(ids, start)) return ids;
  const positions = new Map(ids.map((id, i) => [id, i]));
  const children = new Map<number, number[]>();
  const remaining: number[] = [];
  const ready: number[] = [];
  for (const [i, id] of ids.entries()) {
    const task = start(id);
    let count = 0;
    if (task) for (const key of [...task.dependsOn, ...task.observes]) {
      const parent = positions.get(key);
      if (parent === undefined || !start(key)) continue;
      let group = children.get(parent);
      if (!group) children.set(parent, group = []);
      group.push(i);
      count++;
    }
    remaining.push(count);
    if (!count) ready.push(i);
  }

  const result: string[] = [];
  while (ready.length) {
    const first = ready[0]!;
    result.push(ids[first]!);
    const last = ready.pop()!;
    if (ready.length) {
      let i = 0;
      while (2 * i + 1 < ready.length) {
        let child = 2 * i + 1;
        if (child + 1 < ready.length && ready[child + 1]! < ready[child]!) child++;
        if (last < ready[child]!) break;
        ready[i] = ready[child]!;
        i = child;
      }
      ready[i] = last;
    }
    for (const child of children.get(first) ?? []) {
      remaining[child] = remaining[child]! - 1;
      if (remaining[child]) continue;
      let i = ready.length;
      while (i > 0) {
        const parent = Math.floor((i - 1) / 2);
        if (ready[parent]! < child) break;
        ready[i] = ready[parent]!;
        i = parent;
      }
      ready[i] = child;
    }
  }
  return result; // validateEdges has already rejected cycles.
}
