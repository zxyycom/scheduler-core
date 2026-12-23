import type { Uses } from "./model.ts";

// At or below maxHeld, this pool stops blocking the simulated request.
export type Shortage = { taskId: string; maxHeld: number };
type Vertex = { taskId: string | null; outgoing: Vertex[]; incoming: Vertex[] };
type Owner = { ticket: Vertex; amount: number };

function vertex(taskId: string | null): Vertex {
  return { taskId, outgoing: [], incoming: [] };
}

function link(from: Vertex, to: Vertex) {
  from.outgoing.push(to);
  to.incoming.push(from);
}

// Iterative strong components: a long chain into a cycle must neither use
// the call stack nor implicate the chain. Pool vertices do not count as tickets.
function cycleMembers(tickets: Iterable<Vertex>) {
  const seen = new Set<Vertex>();
  const finished: Vertex[] = [];
  for (const start of tickets) {
    if (seen.has(start)) continue;
    const stack = [{ node: start, next: 0 }];
    seen.add(start);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const child = frame.node.outgoing[frame.next++];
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
  for (let i = finished.length - 1; i >= 0; i--) {
    const start = finished[i];
    if (!seen.delete(start)) continue;
    const members: string[] = [];
    const component = [start];
    for (const node of component) {
      if (node.taskId !== null) members.push(node.taskId);
      for (const parent of node.incoming) if (seen.delete(parent)) component.push(parent);
    }
    if (members.length > 1) for (const id of members) result.add(id);
  }
  return result;
}

function firstIndex(size: number, matches: (index: number) => boolean) {
  let low = 0, high = size;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (matches(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

// Each waiter reaches one prefix of owners, ordered by decreasing holdings.
// Share those prefixes instead of adding an edge for each waiter/owner pair.
function linkWeightedOwners(owners: Owner[], waits: readonly Shortage[], ticketFor: (taskId: string) => Vertex) {
  owners.sort((a, b) => b.amount - a.amount);
  const prefixes: Vertex[] = [];
  const totals = [0];
  const position = new Map<Vertex, number>();
  for (const [i, owner] of owners.entries()) {
    position.set(owner.ticket, i);
    totals.push(totals[i] + owner.amount);
    const prefix = vertex(null);
    link(prefix, owner.ticket);
    if (i) link(prefix, prefixes[i - 1]);
    prefixes.push(prefix);
  }

  const countAbove = (limit: number) => firstIndex(owners.length, i => owners[i].amount <= limit);
  function contributorCount(self: number, slack: number) {
    // Every owner above slack blocks alone. Among smaller owners, take
    // the heaviest prefix that fits, excluding the requester's own units.
    const start = countAbove(slack);
    const sum = (end: number) => totals[end] - totals[start] -
      (start <= self && self < end ? owners[self].amount : 0);
    if (sum(owners.length) <= slack) return start;

    // The next owner tips this prefix over the limit. Removing any
    // prefix member instead also clears it. Include other owners that
    // could substitute for the tipping one, not arbitrary bystanders.
    const next = firstIndex(owners.length, i => i >= start && sum(i + 1) > slack);
    return countAbove(slack - sum(next));
  }
  // Non-owners at the same threshold use identical sums. Keep the
  // last such prefix for this pool without indexing every distinct limit.
  let sharedMaxHeld: number | undefined;
  let sharedPrefix: Vertex | undefined;
  for (const { taskId, maxHeld } of waits) {
    const ticket = ticketFor(taskId);
    const self = position.get(ticket) ?? owners.length;
    const own = owners[self]?.amount ?? 0;
    if (!own && sharedPrefix && sharedMaxHeld === maxHeld) {
      link(ticket, sharedPrefix);
      continue;
    }
    // Two equivalent tests: keep more than the slack or return at
    // least the deficit. Each can witness a different combination.
    const keep = contributorCount(self, maxHeld - own);
    const release = contributorCount(self, totals[owners.length] - maxHeld - 1);
    const prefix = prefixes[Math.max(keep, release) - 1];
    if (!own) {
      sharedMaxHeld = maxHeld;
      sharedPrefix = prefix;
    }
    link(ticket, prefix);
  }
}

// Only shortages left after simulated completions can participate in a cycle.
export function waitingCycles(
  taskIds: Iterable<string>, shortages: ReadonlyMap<string, readonly Shortage[]>, held: (taskId: string) => Uses,
) {
  const tickets = new Map<string, Vertex>();
  const byPool = new Map<string, Owner[]>();
  for (const taskId of taskIds) {
    const ticket = vertex(taskId);
    tickets.set(taskId, ticket);
    for (const [key, amount] of Object.entries(held(taskId))) {
      if (!shortages.get(key)?.length) continue;
      let owners = byPool.get(key);
      if (!owners) byPool.set(key, owners = []);
      owners.push({ ticket, amount });
    }
  }
  function ticketFor(taskId: string) {
    const ticket = tickets.get(taskId);
    if (!ticket) throw new Error(`Missing waiting ticket for task ${taskId}`);
    return ticket;
  }
  for (const [key, owners] of byPool) {
    const waits = shortages.get(key);
    if (!waits) throw new Error(`Missing shortage for pool ${key}`);
    const first = owners[0];
    if (owners.length === 1) {
      for (const { taskId } of waits) link(ticketFor(taskId), first.ticket);
    } else if (owners.every(owner => owner.amount === first.amount)) {
      // Equal holdings are interchangeable at either threshold.
      const pool = vertex(null);
      for (const owner of owners) link(pool, owner.ticket);
      for (const { taskId } of waits) link(ticketFor(taskId), pool);
    } else {
      linkWeightedOwners(owners, waits, ticketFor);
    }
  }
  return cycleMembers(tickets.values());
}
