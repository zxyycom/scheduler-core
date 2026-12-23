import type { Uses } from "./model.ts";

type Vertex = { id?: string; out: Vertex[]; incoming: Vertex[] };

function vertex(id?: string): Vertex {
  return { id, out: [], incoming: [] };
}

function link(from: Vertex, to: Vertex) {
  from.out.push(to);
  to.incoming.push(from);
}

// Iterative strong components: a long chain into a cycle must neither use
// the call stack nor implicate the chain. Pool vertices do not count as tickets.
function cycles(tickets: Map<string, Vertex>) {
  const seen = new Set<Vertex>();
  const finished: Vertex[] = [];
  for (const start of tickets.values()) {
    if (seen.has(start)) continue;
    const stack = [{ node: start, next: 0 }];
    seen.add(start);
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      const child = frame.node.out[frame.next++];
      if (!child) {
        finished.push(frame.node);
        stack.pop();
      } else if (!seen.has(child)) {
        seen.add(child);
        stack.push({ node: child, next: 0 });
      }
    }
  }
  const result = new Set<string>();
  for (const start of finished.reverse()) {
    if (!seen.delete(start)) continue;
    const members: string[] = [];
    const component = [start];
    for (const node of component) {
      if (node.id !== undefined) members.push(node.id);
      for (const parent of node.incoming) if (seen.delete(parent)) component.push(parent);
    }
    if (members.length > 1) for (const id of members) result.add(id);
  }
  return result;
}

function first(size: number, matches: (index: number) => boolean) {
  let low = 0, high = size;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (matches(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

// Only shortages left after simulated completions can participate in a
// wait cycle. Share prefixes of each pool's owners instead of materializing
// an edge for every waiter/owner pair.
export function waitingCycles(
  ids: Iterable<string>, shortages: Map<string, { id: string; at: number }[]>, held: (id: string) => Uses,
) {
  const tickets = new Map<string, Vertex>();
  const owners = new Map<string, { ticket: Vertex; amount: number }[]>();
  for (const id of ids) {
    const ticket = vertex(id);
    tickets.set(id, ticket);
    for (const [key, amount] of Object.entries(held(id))) {
      if (!shortages.get(key)?.length) continue;
      let group = owners.get(key);
      if (!group) owners.set(key, group = []);
      group.push({ ticket, amount });
    }
  }
  for (const [key, group] of owners) {
    const waits = shortages.get(key)!;
    if (group.length === 1) {
      for (const { id } of waits) link(tickets.get(id)!, group[0]!.ticket);
      continue;
    }
    group.sort((a, b) => b.amount - a.amount);
    const prefix: Vertex[] = [];
    const totals = [0];
    const position = new Map<Vertex, number>();
    for (const [i, owner] of group.entries()) {
      position.set(owner.ticket, i);
      totals.push(totals[i]! + owner.amount);
      const node = vertex();
      link(node, owner.ticket);
      if (i) link(node, prefix[i - 1]!);
      prefix.push(node);
    }
    const above = (limit: number) => first(group.length, i => group[i]!.amount <= limit);
    function contributors(self: number, slack: number) {
      // Every owner above slack blocks alone. Among smaller owners, take
      // the heaviest prefix that fits, excluding the requester's own units.
      const start = above(slack);
      const sum = (end: number) => totals[end]! - totals[start]! -
        (start <= self && self < end ? group[self]!.amount : 0);
      if (sum(group.length) <= slack) return start;

      // The next owner tips this prefix over the limit. Removing any
      // prefix member instead also clears it. Include other owners that
      // could substitute for the tipping one, not arbitrary bystanders.
      const next = first(group.length, i => i >= start && sum(i + 1) > slack);
      return above(slack - sum(next));
    }
    for (const { id, at } of waits) {
      const ticket = tickets.get(id)!;
      const self = position.get(ticket) ?? group.length;
      const own = group[self]?.amount ?? 0;
      // Two equivalent tests: keep more than the slack or return at
      // least the deficit. Each can witness a different combination.
      const keep = contributors(self, at - own);
      const release = contributors(self, totals[group.length]! - at - 1);
      link(ticket, prefix[Math.max(keep, release) - 1]!);
    }
  }
  return cycles(tickets);
}
