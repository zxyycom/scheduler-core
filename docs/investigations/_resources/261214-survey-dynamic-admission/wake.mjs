// Node 24. Run manually; no changes to State or its files.
import assert from 'node:assert/strict';
import { State } from '../../../../src/state.ts';
import { Ready } from '../../../../src/ready.ts';
import { modes, sample } from '../261214-compare-admission-groups/compare.mjs';

// Indexed binary heap. An item has one parent heap and at most one alarm heap.
class Heap {
  a = [];
  constructor(pos, before, stats) {
    this.pos = pos;
    this.before = (x, y) => { stats.cmp++; return before(x, y); };
    this.stats = stats;
  }
  put(i, x) {
    this.stats.writes++;
    this.a[i] = x;
    x[this.pos] = i;
  }
  set(x, keep) {
    let i = x[this.pos];
    const a = this.a;
    if (!keep) {
      if (i === undefined) return;
      x[this.pos] = undefined;
      x = a.pop();
      if (i === a.length) return;
    }
    i ??= a.length;
    while (i > 0) {
      const p = Math.floor((i - 1) / 2);
      if (!this.before(x, a[p])) break;
      this.put(i, a[p]);
      i = p;
    }
    while (2 * i + 1 < a.length) {
      let j = 2 * i + 1;
      if (j + 1 < a.length && this.before(a[j + 1], a[j])) j++;
      if (!this.before(a[j], x)) break;
      this.put(i, a[j]);
      i = j;
    }
    this.put(i, x);
  }
}

function terms(t) {
  return [
    ...t.requires.map(k => [`c:${k}`, 1]),
    ...t.mutex.map(k => [`m:${k}`, 1]),
    ...Object.entries(t.uses).map(([k, v]) => [`q:${k}`, v]),
  ];
}

function trial(input, scheme, deferred) {
  const stats = { calls: 0, tests: 0, parks: 0, alarms: 0, wakes: 0, repairs: 0,
    cmp: 0, writes: 0, nodes: 0, keys: 0, sort: 0, counts: 0, paths: 0 };
  const free = new Map(), alarms = new Map(), dirty = new Set();
  const pending = new Map(), running = new Map(), weight = new Map();
  const rank = (x, y) => x.best.priority > y.best.priority ||
    (x.best.priority === y.best.priority && x.best.order < y.best.order);
  const branch = (parent, name, test) => ({
    parent, name, test, byKey: new Map(), heap: new Heap('pos', rank, stats),
  });
  const root = branch();
  const value = key => free.get(key) ?? (key.startsWith('m:') ? 1 : 0);
  const label = test => { stats.keys++; return JSON.stringify(test); };
  const popular = scheme === 'popular' || scheme === 'online';
  function count(t, d) {
    for (const test of terms(t)) {
      stats.counts++;
      const key = label(test), next = (weight.get(key) ?? 0) + d;
      if (next) weight.set(key, next);
      else weight.delete(key);
    }
  }
  // A subtree advertises its best remaining leaf unless one known false
  // predicate proves that the entire subtree must wait.
  function repair(node) {
    while (node.parent) {
      stats.repairs++;
      const p = node.parent;
      p.heap.set(node, !!node.best && !node.wait);
      const next = p.heap.a[0]?.best;
      if (p.best === next) break;
      p.best = next;
      node = p;
    }
  }
  function add(t, order) {
    let node = root;
    const tests = terms(t);
    // Factor positive integer demands into a shared nonempty test and
    // exact residual amounts. No duplicate check for a one-unit request.
    if (scheme === 'guard') {
      const pools = Object.keys(t.uses);
      const rest = tests.filter(([k, v]) => !k.startsWith('q:') || v > 1);
      tests.length = 0;
      for (const k of pools) tests.push([`q:${k}`, 1]);
      tests.push(...rest);
    }
    if (popular) {
      const freq = new Map(tests.map(v => [v, weight.get(label(v)) ?? 0]));
      tests.sort((a, b) => { stats.sort++; return freq.get(b) - freq.get(a); });
    }
    if (scheme !== 'flat') for (const test of tests) {
      const key = label(test);
      if (!node.byKey.has(key)) {
        stats.nodes++;
        node.byKey.set(key, branch(node, key, test));
      }
      node = node.byKey.get(key);
    }
    const leaf = { parent: node, best: { ...t, order }, tests: scheme === 'flat' ? tests : [] };
    node.leaves = (node.leaves ?? 0) + 1;
    pending.set(t.id, leaf);
    repair(leaf);
  }
  function cancel(node) {
    if (!node.wait) return;
    const [key] = node.wait;
    const heap = alarms.get(key);
    heap.set(node, false);
    if (!heap.a.length) alarms.delete(key);
    node.wait = undefined;
  }
  function remove(id) {
    const leaf = pending.get(id), t = leaf.best;
    pending.delete(id);
    cancel(leaf);
    leaf.best = undefined;
    repair(leaf);
    let node = leaf.parent;
    node.leaves--;
    while (node.parent && !node.leaves && !node.byKey.size) {
      cancel(node);
      node.parent.byKey.delete(node.name);
      node = node.parent;
    }
    if (scheme === 'online') count(t, -1);
    return t;
  }
  function wake(key) {
    const heap = alarms.get(key);
    while (heap?.a.length) {
      stats.alarms++;
      const node = heap.a[0];
      if (node.wait[1] > value(key)) break;
      stats.wakes++;
      cancel(node);
      repair(node);
    }
  }
  function set(key, v) {
    const prev = value(key);
    free.set(key, v);
    if (v <= prev || !alarms.has(key)) return;
    if (deferred) dirty.add(key);
    else wake(key);
  }
  function select() {
    stats.calls++;
    for (const k of dirty) wake(k);
    dirty.clear();
    const fails = ([k, v]) => { stats.tests++; return value(k) < v; };
    while (root.best) {
      stats.paths++;
      let node = root;
      while (true) {
        node = node.heap.a[0];
        const block = node.test ? (fails(node.test) && node.test) : node.tests.find(fails);
        if (block) {
          stats.parks++;
          const [k] = block;
          if (!alarms.has(k)) alarms.set(k, new Heap('alarmPos', (x, y) => x.wait[1] < y.wait[1], stats));
          node.wait = block;
          alarms.get(k).set(node, true);
          repair(node);
          break;
        }
        if (!node.test) return node.best.id;
      }
    }
    return null;
  }
  function move(t, d) {
    for (const [k, amount] of terms(t)) if (!k.startsWith('c:')) set(k, value(k) + d * amount);
  }
  for (const [k, v] of Object.entries(input.conditions)) set(`c:${k}`, +v);
  for (const [k, v] of Object.entries(input.limits)) set(`q:${k}`, v);
  let order = 0;
  if (popular) for (const t of input.tasks) count(t, 1);
  for (const t of input.tasks) add(t, ++order);
  const build = { ...stats };
  for (const [op, id, v] of input.events) {
    if (op === 'condition') set(`c:${id}`, +v);
    if (op === 'limit') {
      set(`q:${id}`, v - (input.limits[id] - value(`q:${id}`)));
      input.limits[id] = v;
    }
    if (op === 'add' || op === 'update') {
      const seq = op === 'add' ? ++order : remove(id).order;
      if (scheme === 'online') count(v, 1);
      add(v, seq);
    }
    if (op === 'remove') remove(id);
    if (op === 'select' || op === 'peek') {
      assert.equal(select(), id, `${scheme} ${op} #${stats.calls}`);
      if (id !== null && op === 'select') {
        const t = remove(id);
        running.set(id, t);
        move(t, -1);
      }
    }
    if (op === 'settle') {
      move(running.get(id), 1);
      running.delete(id);
    }
  }
  assert.equal(running.size, 0);
  return { ...stats, buildCmp: build.cmp, buildWrites: build.writes };
}

// Replay through the real State as well as checking explicit expected IDs.
let checks = 0;
const first = Ready.prototype.first;
Ready.prototype.first = function (accept) {
  return first.call(this, entry => { checks++; return accept(entry); });
};
function baseline({ conditions, limits, tasks, events }) {
  const s = new State({ conditions, limits }), tickets = new Map();
  s.edit({ add: tasks });
  checks = 0;
  for (const [op, id, v] of events) {
    if (op === 'condition') s.setCondition(id, v);
    if (op === 'limit') s.setLimit(id, v);
    if (op === 'add' || op === 'update') s.edit({ [op]: [v] });
    if (op === 'remove') s.edit({ remove: [id] });
    if (op === 'peek') assert.equal(s.select(undefined, { preview: true })?.change.id ?? null, id);
    if (op === 'select') {
      const t = s.select().result;
      assert.equal(t?.id ?? null, id);
      if (t) tickets.set(id, t);
    }
    if (op === 'settle') {
      assert(s.settle(tickets.get(id)).result);
      tickets.delete(id);
    }
  }
  assert.equal(tickets.size, 0);
  return checks;
}

function workload(mode, n) {
  if (modes.includes(mode)) return sample(mode, n);
  const input = sample('plain', n);
  const { tasks, conditions, events } = input;
  events.length = 0;
  const high = tasks.filter(t => t.priority);
  if (mode === 'debt') {
    for (const t of high) t.uses = { A: 1 };
    for (let i = 0; i < n; i++) {
      events.push(['select', `H${i}`], ['limit', 'A', 0], ['select', `L${i}`],
        ['settle', `L${i}`], ['peek', i + 1 < n ? `L${i + 1}` : null],
        ['settle', `H${i}`], ['limit', 'A', 1]);
    }
    return input;
  }
  for (let i = 0; i < n; i++) {
    const t = high[i], k = `k${i}`;
    conditions[k] = true;
    if (mode === 'alternate') t.requires = ['a', 'b'];
    if (mode === 'reverse' || mode === 'late' || mode === 'tie') t.requires = [k, 'gate'];
    // A changing shared predicate need not be the most popular. The low
    // priority decoys give every private key the same fanout as the gate.
    if (mode === 'tie') tasks[2 * i].requires = Array.from({ length: n - 1 }, (_, j) => `k${(i + j) % n}`);
    if (mode === 'swing' || mode === 'burst') t.uses = { A: i + 2 };
    if (mode === 'tail') tasks[2 * i].uses = { A: i + 2 };
    if (mode === 'dormant') t.requires = ['gate', k];
    if (mode === 'edit') t.requires = ['gate'];
    if (mode === 'overlap') t.requires = ['gate', `band${i % 8}`];
    if (mode === 'pairs') t.requires = ['gate', `pair${Math.floor(i / 2)}`];
    if (mode === 'private') t.requires = [`off${i}`];
    if (mode === 'swap') t.uses = { A: i + 1, B: i + 1 };
    if (mode === 'positive') t.uses = { A: i + 2, B: i + 2 };
    if (mode === 'swap-common') t.uses = { A: 1, B: 1 };
  }
  if (mode === 'late') {
    input.tasks = tasks.filter(t => !t.priority);
    for (const t of high) events.push(['add', t.id, t]);
  }
  for (let i = 0; i < n; i++) {
    const low = `L${i}`, highId = `H${i}`;
    let want = low;
    if (mode === 'alternate') events.push(['condition', 'a', !(i % 2)], ['condition', 'b', !!(i % 2)]);
    if (mode === 'tail') {
      events.push(['limit', 'A', i % 2 ? 1 : n + 1]);
      want = highId;
    }
    if (mode === 'reverse' || mode === 'late' || mode === 'tie') {
      events.push(['condition', 'gate', !(i % 2)]);
      want = `${i % 2 ? 'L' : 'H'}${Math.floor(i / 2)}`;
    }
    if (mode === 'swing' || mode === 'burst') {
      events.push(['limit', 'A', n + 1]);
      if (mode === 'swing') events.push(['peek', 'H0']);
      events.push(['limit', 'A', 1]);
    }
    if (mode === 'dormant') events.push(['condition', `k${i}`, false]);
    if (mode === 'overlap' || mode === 'pairs') events.push(['condition', 'gate', !(i % 2)]);
    if (mode === 'swap' || mode === 'swap-common' || mode === 'positive') {
      const floor = Number(mode === 'positive');
      events.push(['limit', 'A', floor + (i % 2 ? 0 : n)], ['limit', 'B', floor + (i % 2 ? n : 0)]);
    }
    if (mode === 'edit') {
      if (i % 2) {
        events.push(['remove', highId]);
        want = `L${Math.floor(i / 2)}`;
      } else {
        const v = { ...high[i], priority: 3, requires: [], uses: { A: 1 }, mutex: ['M'] };
        events.push(['update', highId, v], ['peek', highId]);
        want = highId;
      }
    }
    events.push(['select', want], ['settle', want]);
  }
  return input;
}

// Single-pool control: a fixed rank tree. A subtree is admissible iff its
// cheapest leaf fits. Re-evaluate a parent's minimum only on deletion.
function interval({ tasks, events, limits }) {
  const m = { sort: 0, build: 0, visits: 0, reads: 0, repairs: 0, calls: 0 };
  const a = [...tasks].sort((x, y) => { m.sort++; return y.priority - x.priority; });
  const base = a.length;
  assert.equal(base & (base - 1), 0);
  const tree = Array(2 * base);
  for (const [i, t] of a.entries()) tree[base + i] = t.uses.A ?? -Infinity;
  const fix = i => { tree[i] = Math.min(tree[i * 2], tree[i * 2 + 1]); };
  for (let i = base - 1; i; i--) { fix(i); m.build++; }
  let free = limits.A;
  const running = new Map();
  for (const [op, id, v] of events) {
    if (op === 'limit') {
      assert.equal(running.size, 0);
      free = v;
    } else if (op === 'settle') {
      free += running.get(id);
      running.delete(id);
    } else {
      m.calls++;
      let i = 1;
      m.visits++;
      m.reads++;
      if (tree[i] > free) {
        assert.equal(id, null);
        continue;
      }
      while (i < base) {
        i *= 2;
        m.reads++;
        if (tree[i] > free) i++;
        m.visits++;
      }
      const t = a[i - base];
      assert.equal(t.id, id);
      if (op === 'peek') continue;
      running.set(id, t.uses.A ?? 0);
      free -= running.get(id);
      tree[i] = Infinity;
      while (i > 1) { i >>= 1; fix(i); m.repairs++; }
    }
  }
  return m;
}

const extra = ['alternate', 'reverse', 'late', 'swing', 'burst', 'dormant', 'edit', 'overlap',
  'debt', 'tail', 'pairs', 'private', 'swap', 'swap-common', 'positive'];
for (const n of [256, 512, 1024]) for (const mode of [...modes, ...extra]) {
  const input = workload(mode, n);
  const row = { n, mode, checks: baseline(input) };
  for (const scheme of ['flat', 'prefix', 'popular', 'online']) {
    row[scheme] = trial({ ...input, limits: { ...input.limits } }, scheme, true);
  }
  row.eager = trial({ ...input, limits: { ...input.limits } }, 'popular', false);
  if (['swap', 'swap-common', 'positive', 'prefix', 'anti', 'burst', 'swing', 'debt'].includes(mode)) {
    row.guard = trial({ ...input, limits: { ...input.limits } }, 'guard', true);
  }
  if (['swing', 'burst', 'tail', 'prefix', 'plain'].includes(mode)) row.interval = interval(input);
  console.log(JSON.stringify(row));
}
// Dense input: bound the number of edges separately from the sparse runs.
for (const n of [32, 64, 128]) {
  const input = workload('tie', n);
  const row = { mode: 'tie', n, checks: baseline(input) };
  for (const scheme of ['flat', 'prefix', 'popular', 'online']) row[scheme] = trial(input, scheme, true);
  console.log(JSON.stringify(row));
}
