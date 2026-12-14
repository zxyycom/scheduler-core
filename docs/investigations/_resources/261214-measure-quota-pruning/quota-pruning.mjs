// Node 24, from scheduler-core:
// node docs/investigations/_resources/261214-measure-quota-pruning/quota-pruning.mjs [--state]
// JSON lines, one total per scenario and n. No timers, files or external packages.
// Only ready tasks, static priorities, positive demands, at least one named pool.
// No dependencies, switches, mutexes, global cap, reordering or reinsertion.
import assert from "node:assert/strict";

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--state")) {
  throw new Error("Usage: node quota-pruning.mjs [--state]");
}
const State = args.length ? (await import("../../../../src/state.ts")).State : null;

// Independent baseline: stable priority sort preserves arrival order. Iteration
// skips dispatched entries because they are deleted, not scanned as tombstones.
function fullOrder(tasks, counts) {
  const sorted = tasks.toSorted((a, b) => {
    counts.sortComparisons++;
    return b.priority - a.priority;
  });
  const pending = new Map();
  for (const task of sorted) {
    pending.set(task.id, task);
    counts.inserts++;
  }
  return free => {
    nextTask: for (const task of pending.values()) {
      counts.admissions++;
      for (const [pool, amount] of Object.entries(task.uses)) {
        counts.quotaComparisons++;
        if (amount > free[pool]) continue nextTask;
      }
      pending.delete(task.id);
      counts.deletes++;
      return task.id;
    }
    return null;
  };
}

// One minimum per pool per node. -Infinity means some active task needs
// nothing from this pool, even when free < 0. +Infinity means no active task.
// The minima need not be attained by the same task: descend to prove a hit.
function segmentTree(tasks, pools, build, search, update) {
  const leaves = tasks.map((task, order) => ({ task, order }));
  leaves.sort((a, b) => {
    build.sortComparisons++;
    return b.task.priority - a.task.priority || a.order - b.order;
  });
  let size = 1;
  while (size < leaves.length) size *= 2;
  const columns = pools.map(pool => ({ pool, min: new Float64Array(2 * size) }));

  // Count explicit summary writes, including padded leaves and unchanged
  // ancestors. One inner-node write is one Math.min, not a quota comparison.
  function write(node, counts, task) {
    counts.nodes++;
    for (const { pool, min } of columns) {
      if (node < size) {
        min[node] = Math.min(min[node * 2], min[node * 2 + 1]);
        counts.minima++;
      } else {
        min[node] = task ? task.uses[pool] ?? -Infinity : Infinity;
      }
      counts.writes++;
    }
  }
  for (let node = 2 * size - 1; node > 0; node--) {
    write(node, build, leaves[node - size]?.task);
  }

  function first(node, free) {
    search.visits++;
    if (columns[0].min[node] === Infinity) {
      search.empty++;
      return 0;
    }
    const leaf = node >= size;
    if (leaf) search.leafChecks++;
    for (const { pool, min } of columns) {
      search.quotaComparisons++;
      if (min[node] > free[pool]) {
        if (!leaf) search.pruned++;
        return 0;
      }
    }
    if (leaf) return node;
    return first(2 * node, free) || first(2 * node + 1, free);
  }

  return free => {
    const leaf = first(1, free);
    if (!leaf) return null;
    for (let node = leaf; node > 0; node = Math.floor(node / 2)) write(node, update);
    return leaves[leaf - size].task.id;
  };
}

// Both selectors see the same headroom. Only after both agree do we charge
// the winner. Limit changes and settlements write headroom, not tree nodes.
// Optional State runs its own ledger; its counters are NOT the baseline.
function measure(scenario, n, tasks, limits, drive) {
  const pools = Object.keys(limits);
  const events = { selects: 0, dispatches: 0, empty: 0, settlements: 0, limitChanges: 0, poolWrites: 0 };
  const scan = { sortComparisons: 0, inserts: 0, admissions: 0, quotaComparisons: 0, deletes: 0 };
  const build = { sortComparisons: 0, nodes: 0, minima: 0, writes: 0 };
  const search = { visits: 0, empty: 0, pruned: 0, leafChecks: 0, quotaComparisons: 0 };
  const update = { nodes: 0, minima: 0, writes: 0 };
  const baseline = fullOrder(tasks, scan);
  const tree = segmentTree(tasks, pools, build, search, update);
  const state = State && new State({ limits });
  state?.edit({ add: tasks });
  const byId = new Map(tasks.map(task => [task.id, task]));
  const running = new Map();
  const free = { ...limits };
  const capacity = { ...limits };

  function verifyUsage() {
    if (!state) return;
    const usage = state.usage();
    assert.equal(usage.running, running.size);
    for (const pool of pools) {
      assert.equal(usage.quotas[pool].limit, capacity[pool]);
      assert.equal(usage.quotas[pool].used, capacity[pool] - free[pool]);
    }
  }
  function adjust(id, sign) {
    for (const [pool, amount] of Object.entries(byId.get(id).uses)) {
      free[pool] += sign * amount;
      events.poolWrites++;
    }
  }
  function select(expected) {
    events.selects++;
    const where = `${scenario} n=${n} select #${events.selects}`;
    const id = baseline(free);
    assert.equal(id, expected, `${where}: full order`);
    assert.equal(tree(free), id, `${where}: tree`);
    const ticket = state?.select().result;
    if (state) assert.equal(ticket?.id ?? null, id, `${where}: State`);
    if (id === null) {
      events.empty++;
    } else {
      events.dispatches++;
      running.set(id, ticket);
      adjust(id, -1);
    }
    verifyUsage();
  }
  function settle(id) {
    assert(running.has(id));
    if (state) assert.equal(state.settle(running.get(id)).result, true);
    running.delete(id);
    adjust(id, 1);
    events.settlements++;
    verifyUsage();
  }
  function limit(pool, next) {
    state?.setLimit(pool, next);
    free[pool] += next - capacity[pool];
    capacity[pool] = next;
    events.limitChanges++;
    events.poolWrites++;
    verifyUsage();
  }

  drive(select, settle, limit);
  assert.equal(running.size, 0);
  assert.deepEqual(free, capacity);
  assert.equal(scan.deletes, events.dispatches);
  if (state) assert.equal(state.count({ status: "pending" }), tasks.length - events.dispatches);
  // visits counts every node reached. empty (no live leaves), pruned (live
  // internal nodes rejected by minima), and leafChecks (live leaves) are
  // disjoint subsets. Count one comparison per pool actually tested, in A,B
  // order, short-circuiting on failure. Do not sum unlike counter units.
  console.log(JSON.stringify({
    node: process.version, state: Boolean(state), scenario, n, tasks: tasks.length,
    limits, events, scan, build, search, update,
  }));
}

for (const n of [256, 512, 1024]) {
  const jobs = Array.from({ length: n }, (_, i) => ({ id: `L${i}`, priority: 0, uses: { A: 1 } }));
  // Interleave arrivals so priority sorting matters. Within each rank, the
  // original order is significant (e.g. L2 precedes L10).
  const paired = (high, low) => jobs.flatMap((job, i) => [
    { ...job, uses: low },
    { id: `H${i}`, priority: 1, uses: high(i) },
  ]);
  const drainLow = (select, settle) => {
    for (const { id } of jobs) {
      select(id);
      settle(id);
    }
  };

  // n permanently rejected high tasks (n distinct thresholds), n winners.
  measure("prefix", n, paired(i => ({ A: i + 2 }), { A: 1 }), { A: 1 }, drainLow);
  measure("open", n, jobs, { A: 1 }, drainLow);
  measure("release", n, jobs, { A: 1 }, (select, settle) => {
    for (const { id } of jobs) {
      select(id);
      select(null); // includes one final empty tree, after the last removal
      settle(id);
    }
  });

  // While the holder keeps A=2, lower its limit to 1. The next high task
  // must wait, but a B-only task may run at A headroom -1. Restore and repeat.
  measure("overdrawn", n, paired(() => ({ A: 2 }), { B: 1 }), { A: 2, B: 1 }, (select, settle, limit) => {
    for (let i = 0; i < n; i++) {
      select(`H${i}`);
      limit("A", 1);
      select(`L${i}`);
      select(null);
      settle(`L${i}`);
      settle(`H${i}`);
      limit("A", 2);
    }
  });

  // Each high sibling pair has component minima (1,1), but neither fits.
  const anti = paired(i => i % 2 ? { A: 2, B: 1 } : { A: 1, B: 2 }, { A: 1, B: 1 });
  measure("anti", n, anti, { A: 1, B: 1 }, drainLow);
}
