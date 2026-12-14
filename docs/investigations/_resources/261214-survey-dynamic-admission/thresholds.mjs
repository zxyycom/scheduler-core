// Node 24: node docs/investigations/_resources/261214-survey-dynamic-admission/thresholds.mjs
// JSONL, fixed inputs. Groups are already formed; only their positive quota
// demands participate. An absent demand has no subscription, even in debt.
import assert from "node:assert/strict";

// Build and online edits use the same insertion/deletion paths. All variants
// maintain one membership per (pool, group). The three bucket variants also
// share the cost of one bucket lookup per membership change and a map write
// on first/last member. Only distinct keys enter the ordered structures.
function maintenance() {
  return {
    linksAdded: 0, linksRemoved: 0, bucketsCreated: 0, bucketsDropped: 0,
    array: { comparisons: 0, shifts: 0, inserts: 0, pops: 0 },
    avl: { comparisons: 0, allocations: 0, links: 0, heights: 0, replacements: 0, rotations: 0 },
  };
}

function upper(keys, value, count) {
  let left = 0;
  let right = keys.length;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    count.comparisons++;
    if (keys[mid] <= value) left = mid + 1;
    else right = mid;
  }
  return left;
}

function arrayEdit(keys, key, add, count) {
  const end = upper(keys, key, count);
  if (add) {
    for (let i = keys.length; i > end; i--) {
      keys[i] = keys[i - 1];
      count.shifts++;
    }
    keys[end] = key;
    count.inserts++;
  } else {
    assert.equal(keys[end - 1], key);
    for (let i = end; i < keys.length; i++) {
      keys[i - 1] = keys[i];
      count.shifts++;
    }
    keys.pop();
    count.pops++;
  }
}

const height = node => node?.height ?? 0;

function fix(node, count) {
  node.height = 1 + Math.max(height(node.left), height(node.right));
  count.heights++;
  return node;
}

function rotate(node, side, other, count) {
  const top = node[side];
  node[side] = top[other];
  top[other] = fix(node, count);
  count.links += 2;
  count.rotations++;
  return fix(top, count);
}

// One comparison per key ordering (subtraction). Count every child/root
// assignment, even if unchanged; new-node initialization is one allocation.
function avlEdit(node, key, add, count) {
  if (!node) {
    assert(add);
    count.allocations++;
    return { key, left: null, right: null, height: 1 };
  }
  const order = key - node.key;
  count.comparisons++;
  if (!order) {
    assert(!add);
    if (!node.left || !node.right) return node.left ?? node.right;
    let next = node.right;
    while (next.left) next = next.left;
    node.key = next.key;
    count.replacements++;
    node.right = avlEdit(node.right, next.key, false, count);
  } else {
    const side = order < 0 ? "left" : "right";
    node[side] = avlEdit(node[side], key, add, count);
  }
  count.links++;
  const balance = height(node.left) - height(node.right);
  if (Math.abs(balance) <= 1) return fix(node, count);
  const [side, other] = balance > 0 ? ["left", "right"] : ["right", "left"];
  const child = node[side];
  if (height(child[other]) > height(child[side])) {
    node[side] = rotate(child, other, side, count);
    count.links++;
  }
  return rotate(node, side, other, count);
}

// Eligibility for amount t changes exactly when min(old,new) < t <= max(old,new).
// visits: non-null AVL nodes, examined unordered keys or array range probes
// (binary search counted only in comparisons). Comparisons count boundary
// tests, not loop conditions, pointer tests, assertions or JS engine internals.
function avlRange(node, lo, hi, count, emit) {
  if (!node) return;
  count.visits++;
  count.comparisons++;
  if (node.key <= lo) return avlRange(node.right, lo, hi, count, emit);
  count.comparisons++;
  if (node.key > hi) return avlRange(node.left, lo, hi, count, emit);
  emit(node.key);
  avlRange(node.left, lo, hi, count, emit);
  if (node.key !== hi) avlRange(node.right, lo, hi, count, emit);
  count.comparisons++;
}

function search() {
  return { visits: 0, comparisons: 0, buckets: 0, links: 0, rechecks: 0, predicates: 0 };
}

function measure(scenario, n, initial, drive) {
  const groups = new Map();
  const pools = new Map(Object.keys(initial).map(name => [name, {
    all: new Map(), buckets: new Map(), keys: [], root: null,
  }]));
  const build = maintenance();
  const edit = maintenance();
  const full = search();
  const buckets = search();
  const array = search();
  const avl = search();
  const totals = { events: 0, changedPools: 0, flips: 0 };
  let free = initial;
  let phase = build;

  function change(id, uses, add) {
    for (const [name, amount] of uses) {
      const pool = pools.get(name);
      let members = pool.buckets.get(amount);
      if (add) {
        pool.all.set(id, amount);
        phase.linksAdded++;
        if (members) {
          members.add(id);
          continue;
        }
        pool.buckets.set(amount, new Set([id]));
        phase.bucketsCreated++;
      } else {
        assert(pool.all.delete(id));
        assert(members.delete(id));
        phase.linksRemoved++;
        if (members.size) continue;
        pool.buckets.delete(amount);
        phase.bucketsDropped++;
      }
      arrayEdit(pool.keys, amount, add, phase.array);
      pool.root = avlEdit(pool.root, amount, add, phase.avl);
      phase.avl.links++;
    }
  }

  function add(id, demands) {
    assert(!groups.has(id));
    const uses = Object.entries(demands);
    assert(uses.every(([, amount]) => Number.isSafeInteger(amount) && amount > 0));
    groups.set(id, uses);
    change(id, uses, true);
  }
  function drop(id) {
    change(id, groups.get(id), false);
    groups.delete(id);
  }

  // Validation only. Check structural integrity after setup, each event
  // involving membership edits, and at the end. Do not charge the experiment
  // for inspecting its own indexes or for the independent truth computation.
  function verifyIndexes() {
    for (const [name, pool] of pools) {
      const ordered = [];
      function visit(node) {
        if (!node) return 0;
        const left = visit(node.left);
        ordered.push(node.key);
        const right = visit(node.right);
        assert(Math.abs(left - right) <= 1);
        assert.equal(node.height, 1 + Math.max(left, right));
        return node.height;
      }
      visit(pool.root);
      assert.deepEqual(ordered, pool.keys);
      assert.deepEqual(ordered, [...pool.buckets.keys()].sort((a, b) => a - b));
      let links = 0;
      for (const [id, uses] of groups) {
        for (const [key, t] of uses) {
          if (key !== name) continue;
          assert.equal(pool.all.get(id), t);
          assert(pool.buckets.get(t).has(id));
          links++;
        }
      }
      assert.equal(pool.all.size, links);
      for (const members of pool.buckets.values()) {
        assert(members.size);
        links -= members.size;
      }
      assert.equal(links, 0);
    }
  }

  let checkedEdits = -1;
  function event(patch) {
    if (checkedEdits !== edit.linksAdded + edit.linksRemoved) {
      verifyIndexes();
      checkedEdits = edit.linksAdded + edit.linksRemoved;
    }
    totals.events++;
    const after = { ...free, ...patch };
    const all = new Set();
    const expected = new Set();
    const changed = new Set();
    const touched = [new Set(), new Set(), new Set()];
    const where = `${scenario} n=${n} event=${totals.events}`;

    // Oracle uses per-group truth values, not a range or reverse map.
    for (const [id, uses] of groups) {
      let beforeOK = true;
      let afterOK = true;
      for (const [name, t] of uses) {
        const was = free[name] >= t;
        const now = after[name] >= t;
        if (was !== now) expected.add(id);
        beforeOK &&= was;
        afterOK &&= now;
      }
      if (beforeOK !== afterOK) changed.add(id);
    }
    totals.flips += changed.size;

    for (const [name, next] of Object.entries(patch)) {
      if (free[name] === next) continue;
      totals.changedPools++;
      const lo = Math.min(free[name], next);
      const hi = Math.max(free[name], next);
      const pool = pools.get(name);
      // Previous experiment's baseline: touch every subscribed group in
      // every changed pool and recheck once per event, not once per pool.
      const hit = new Set();
      for (const [id, amount] of pool.all) {
        full.links++;
        all.add(id);
        if ((free[name] >= amount) !== (next >= amount)) hit.add(id); // oracle only
      }
      function notify(count, union, walk) {
        const actual = new Set();
        walk(key => {
          count.buckets++;
          for (const id of pool.buckets.get(key)) {
            count.links++;
            union.add(id);
            assert(!actual.has(id), where);
            actual.add(id);
          }
        });
        assert.deepEqual(actual, hit, where);
      }
      notify(buckets, touched[0], emit => {
        for (const key of pool.buckets.keys()) {
          buckets.visits++;
          buckets.comparisons++;
          if (key <= lo) continue;
          buckets.comparisons++;
          if (key <= hi) emit(key);
        }
      });
      notify(array, touched[1], emit => {
        for (let i = upper(pool.keys, lo, array); i < pool.keys.length; i++) {
          array.visits++;
          array.comparisons++;
          if (pool.keys[i] > hi) break;
          emit(pool.keys[i]);
        }
      });
      notify(avl, touched[2], emit => avlRange(pool.root, lo, hi, avl, emit));
    }

    // One recheck at final balances. Dedup savings = links - rechecks.
    function check(ids, count) {
      const flips = new Set();
      for (const id of ids) {
        count.rechecks++;
        const uses = groups.get(id);
        const now = uses.every(([pool, t]) => {
          count.predicates++;
          return after[pool] >= t;
        });
        const was = uses.every(([pool, t]) => free[pool] >= t); // validation only
        if (was !== now) flips.add(id);
      }
      assert.deepEqual(flips, changed, where);
    }
    check(all, full);
    for (const [i, count] of [buckets, array, avl].entries()) {
      assert.deepEqual(touched[i], expected, where);
      check(touched[i], count);
    }
    free = after;
  }

  drive({ add, drop, event, built() { verifyIndexes(); phase = edit; } });
  verifyIndexes();
  assert.equal(phase, edit);
  console.log(JSON.stringify({ scenario, n, initial, ...totals, build, edit, full, buckets, array, avl }));
}

function run(n) {
  // Reproduce compare-admission-groups/prefix: the low group disappears
  // just before the final occupation; only threshold 1 ever changes truth.
  for (const descending of [false, true]) {
    measure(descending ? "prefix-desc" : "prefix", n, { A: 1 }, ({ add, drop, event, built }) => {
      for (let i = 0; i <= n; i++) {
        const amount = descending ? n + 1 - i : i + 1;
        add(amount, { A: amount });
      }
      built();
      for (let i = 0; i < n; i++) {
        if (i === n - 1) drop(1);
        event({ A: 0 });
        event({ A: 1 });
      }
    });
  }

  // Groups sharing a threshold remain distinct for reasons outside this
  // index. One key crossing can still require n separate group checks.
  for (const scenario of ["wide", "shared", "swap", "negative"]) {
    const initial = scenario === "swap" ? { A: 0, B: n } : { A: 0 };
    measure(scenario, n, initial, ({ add, event, built }) => {
      for (let i = 1; i <= n; i++) {
        if (scenario === "swap") add(i, { A: i, B: i });
        else add(i, { A: scenario === "shared" ? 1 : i });
      }
      built();
      for (let i = 0; i < n; i++) {
        if (scenario === "swap") event(i % 2 ? { A: 0, B: n } : { A: n, B: 0 });
        else if (scenario === "negative") event({ A: [-n, -1, 0, 1, 0, 0][i % 6] });
        else event({ A: i % 2 ? 0 : scenario === "shared" ? 1 : n });
      }
    });
  }

  // Same number of inserts/deletes and same narrow query. Keys 1 and n+2
  // are both outside the event interval (2,3]; key 2 shares an existing bin.
  for (const [scenario, amount] of [["front", 1], ["tail", n + 2], ["reuse", 2]]) {
    measure(scenario, n, { A: 2 }, ({ add, drop, event, built }) => {
      for (let i = 1; i <= n; i++) add(i, { A: i + 1 });
      built();
      for (let i = 0; i < n; i++) {
        add(0, { A: amount });
        event({ A: 3 });
        drop(0);
        event({ A: 2 });
      }
    });
  }

  // Reassign live groups, including empty subscriptions, shared buckets,
  // negative balances and partial changes. Exercise interior AVL deletions.
  measure("mixed", n, { A: 0, B: -1 }, ({ add, drop, event, built }) => {
    let seed = 261214;
    function random(max) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return Math.floor(seed * max / 2 ** 32);
    }
    function demands() {
      const uses = {};
      if (random(5)) uses.A = random(n) + 1;
      if (random(3)) uses.B = random(8) + 1;
      return uses;
    }
    for (let i = 0; i < n; i++) add(i, demands());
    built();
    for (let i = 0; i < n; i++) {
      const id = random(n);
      drop(id);
      add(id, demands());
      const patch = { A: random(n + 4) - 2 };
      if (random(2)) patch.B = random(12) - 2;
      event(patch);
    }
  });
}

const sizes = process.argv.slice(2).map(Number);
if (!sizes.length) sizes.push(256, 512, 1024);
assert(sizes.every(n => [256, 512, 1024].includes(n)), "Expected sizes: 256 512 1024");
console.log(JSON.stringify({ node: process.version, sizes, seed: 261214 }));
for (const n of sizes) run(n);
