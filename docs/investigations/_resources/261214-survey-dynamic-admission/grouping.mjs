// Node 24: node grouping.mjs [256 512 1024]. JSONL, missing counts are zero.
// Relation-ready tasks, static rank, switches and exclusive locks only.
import assert from 'node:assert/strict';

let c;
const hit = (key, n = 1) => { c[key] = (c[key] ?? 0) + n; };

// Each group has a local heap; open groups compete by their local root.
// The temporary search heap borrows members without changing their positions.
class Heap {
  a = [];
  constructor(kind) { this.kind = kind; }
  before(x, y) {
    hit('cmp');
    if (this.kind === 'heads') {
      hit('headCmp');
      x = x.heap.a[0];
      y = y.heap.a[0];
    }
    return x.priority > y.priority || (x.priority === y.priority && x.order < y.order);
  }
  write(i, x) {
    hit('write');
    this.a[i] = x;
    if (this.kind !== 'search') x.pos = i;
  }
  put(x, i = this.a.length) {
    hit('place');
    while (i > 0) {
      const p = Math.floor((i - 1) / 2);
      if (!this.before(x, this.a[p])) break;
      this.write(i, this.a[p]);
      i = p;
    }
    while (2 * i + 1 < this.a.length) {
      let j = 2 * i + 1;
      if (j + 1 < this.a.length && this.before(this.a[j + 1], this.a[j])) j++;
      if (!this.before(this.a[j], x)) break;
      this.write(i, this.a[j]);
      i = j;
    }
    this.write(i, x);
  }
  take(i) {
    hit('pop');
    const x = this.a[i], last = this.a.pop();
    if (this.kind !== 'search') x.pos = undefined;
    if (i < this.a.length) this.put(last, i);
    return x;
  }
}

// full: all predicates. shared: exactly those with >=2 pending users.
// retained: promote at two pending users, forget only at zero.
// frozen: decide membership at insertion (after the initial batch), then keep
// that split for the member's lifetime. All residual tests remain mandatory.
class Groups {
  pending = new Map();
  users = new Map();
  retained = new Set();
  groups = new Map();
  reverse = new Map();
  open = new Heap('heads');
  locked = new Set();
  constructor(policy, initial, on) {
    this.policy = policy;
    this.on = new Set(on);
    for (const t of initial) this.register(t);
    for (const x of this.pending.values()) this.attach(x);
  }
  allowed(k) {
    return k.startsWith('m:') ? !this.locked.has(k) : this.on.has(k);
  }
  register(t) {
    assert(!this.pending.has(t.id));
    hit('inserts');
    const raw = [...t.requires.map(k => `c:${k}`), ...t.mutex.map(k => `m:${k}`)];
    hit('rawKeys', raw.length);
    const keys = [...new Set(raw)].sort((a, b) => {
      hit('keyCmp');
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const x = { ...t, keys };
    this.pending.set(t.id, x);
    if (this.policy !== 'full') for (const k of keys) {
      hit('userAdd');
      if (!this.users.has(k)) this.users.set(k, new Set());
      this.users.get(k).add(x);
    }
    return x;
  }
  attach(x) {
    const indexed = [];
    x.rest = [];
    hit('partitionKeys', x.keys.length);
    for (const key of x.keys) {
      const use = this.policy === 'full' || this.retained.has(key) || this.users.get(key).size >= 2;
      (use ? indexed : x.rest).push(key);
    }
    const name = JSON.stringify(indexed);
    hit('keyChars', name.length);
    let g = this.groups.get(name);
    if (!g) {
      hit('create');
      g = { name, indexed, blocked: 0, heap: new Heap('local') };
      this.groups.set(name, g);
      for (const key of indexed) {
        hit('link');
        if (!this.allowed(key)) g.blocked++;
        if (!this.reverse.has(key)) this.reverse.set(key, new Set());
        this.reverse.get(key).add(g);
      }
    }
    x.group = g;
    g.heap.put(x);
    if (x.pos === 0 && !g.blocked) this.sync(g);
  }
  detach(x) {
    const g = x.group, root = x.pos === 0;
    g.heap.take(x.pos);
    if (root && !g.blocked) this.sync(g);
    if (g.heap.a.length) return;
    this.groups.delete(g.name);
    hit('destroy');
    for (const key of g.indexed) {
      hit('unlink');
      const bucket = this.reverse.get(key);
      bucket.delete(g);
      if (!bucket.size) this.reverse.delete(key);
    }
  }
  change(t, adding) {
    const x = adding ? this.register(t) : this.pending.get(t.id);
    const move = new Set();
    if (!adding) {
      hit('removals');
      this.detach(x);
      this.pending.delete(x.id);
    }
    if (this.policy !== 'full') for (const key of x.keys) {
      const users = this.users.get(key);
      if (!adding) {
        hit('userDrop');
        users.delete(x);
        if (!users.size) {
          this.users.delete(key);
          this.retained.delete(key);
        }
      }
      if (users.size !== (adding ? 2 : 1)) continue;
      hit('crossings');
      // A key initially shared by the batch is already indexed; remember it
      // on its first 2 -> 1 transition instead of demoting the survivor.
      if (this.policy === 'retained') {
        const known = this.retained.has(key);
        this.retained.add(key);
        if (!adding || known) continue;
      } else if (this.policy !== 'shared') continue;
      for (const other of users) {
        hit('memberVisits');
        if (other !== x) move.add(other);
      }
    }
    // Several predicates can cross together. Repartition each survivor once.
    for (const other of move) {
      hit('moves');
      hit('moveKeys', other.keys.length);
      this.detach(other);
      this.attach(other);
    }
    if (adding) this.attach(x);
  }
  sync(g) {
    if (!g.blocked && g.heap.a.length) {
      hit(g.pos === undefined ? 'headAdd' : 'headFix');
      this.open.put(g, g.pos);
    } else if (g.pos !== undefined) {
      hit('headDrop');
      this.open.take(g.pos);
    }
  }
  notify(key, allowed) {
    if (this.allowed(key) === allowed) return;
    hit('signals');
    if (key.startsWith('m:')) {
      if (allowed) this.locked.delete(key);
      else this.locked.add(key);
    } else if (allowed) this.on.add(key);
    else this.on.delete(key);
    for (const g of this.reverse.get(key) ?? []) {
      hit('visits');
      g.blocked += allowed ? -1 : 1;
      if (!g.blocked || g.pos !== undefined) this.sync(g);
    }
  }
  first() {
    const heads = this.open.a;
    let x = heads[0]?.heap.a[0], q;
    while (x) {
      hit('candidates');
      let ok = true;
      for (const key of x.rest) {
        hit('residual');
        if (!this.allowed(key)) { ok = false; break; }
      }
      if (ok) return x;
      hit('rejects');
      q ??= new Heap('search');
      const local = x.group.heap.a, left = 2 * x.pos + 1;
      if (local[left]) q.put(local[left]);
      if (local[left + 1]) q.put(local[left + 1]);
      if (x.pos === 0) {
        const child = 2 * x.group.pos + 1;
        if (heads[child]) q.put(heads[child].heap.a[0]);
        if (heads[child + 1]) q.put(heads[child + 1].heap.a[0]);
      }
      x = q.a.length ? q.take(0) : undefined;
    }
  }
}

const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const modes = ['lock', 'gate', 'private', 'mixed', 'churn', 'wide', 'late', 'repeat', 'pairs'];

function workload(mode, n) {
  const initial = [], on = [], events = [];
  let order = 0;
  const task = (id, priority, requires = [], mutex = []) =>
    ({ id, priority, requires, mutex, order: order++ });
  const keys = many(n, i => `p${i}`);
  const anchor = mode === 'wide' || mode === 'repeat';
  if (anchor) {
    on.push(...keys);
    initial.push(task('anchor', -1, keys));
  }
  for (let i = 0; i < n; i++) {
    const k = keys[i];
    initial.push(task(`L${i}`, 0));
    if (anchor) continue;
    if (mode === 'lock') initial.push(task(`H${i}`, 1, [], ['M', k]));
    else if (mode === 'pairs') {
      // Two tasks share each closed private gate. The common switch can
      // reach every group even though not a single group changes openness.
      initial.push(task(`H${i}`, 1, ['gate', keys[Math.floor(i / 2)]]));
    }
    else if (mode === 'gate' || mode === 'mixed') {
      on.push(k);
      initial.push(task(`H${i}`, 1, ['gate', k], mode === 'mixed' ? ['M', k] : []));
    } else initial.push(task(`H${i}`, 1, [k], mode === 'churn' ? [k] : []));
  }
  if (mode === 'late') for (const k of keys) events.push(['add', task(`T${k}`, 1, [k])]);
  for (let i = 0; i < n; i++) {
    const k = mode === 'repeat' ? keys[0] : keys[i];
    if (mode === 'lock' || mode === 'mixed') {
      if (mode === 'mixed') events.push(['flip', 'gate', true]);
      events.push(['pick'], ['pick'], ['release', `L${i}`], ['release', `H${i}`]);
      if (mode === 'mixed') events.push(['flip', 'gate', false]);
    } else {
      if (mode === 'gate' || mode === 'pairs') events.push(['flip', 'gate', i % 2 === 0]);
      if (mode === 'churn' || anchor) {
        const tmp = task(`T${i}`, 2, [k], mode === 'churn' ? [k] : []);
        events.push(['add', tmp], ['peek'], ['drop', tmp.id]);
      }
      events.push(['pick'], ['release', mode === 'gate' && i % 2 === 0 ? `H${i / 2}`
        : `L${mode === 'gate' ? Math.floor(i / 2) : i}`]);
    }
  }
  return { initial, on, events };
}

// One independent scan per observation, not charged to the prototypes.
function oracle({ initial, on, events }) {
  const live = new Map(initial.map(t => [t.id, t])), running = new Map();
  const enabled = new Set(on), locked = new Set(), ids = [];
  let candidates = 0;
  for (const [op, arg, value] of events) {
    if (op === 'add') live.set(arg.id, arg);
    else if (op === 'drop') assert(live.delete(arg));
    else if (op === 'flip') value ? enabled.add(arg) : enabled.delete(arg);
    else if (op === 'release') {
      for (const k of running.get(arg).mutex) assert(locked.delete(k));
      running.delete(arg);
    } else {
      const sorted = [...live.values()].sort((a, b) => b.priority - a.priority || a.order - b.order);
      const x = sorted.find(t => {
        candidates++;
        return t.requires.every(k => enabled.has(k)) && !t.mutex.some(k => locked.has(k));
      });
      ids.push(x?.id ?? null);
      if (op === 'pick' && x) {
        live.delete(x.id);
        running.set(x.id, x);
        for (const k of x.mutex) locked.add(k);
      }
    }
  }
  assert.equal(running.size, 0);
  return { ids, candidates };
}

function run(policy, { initial, on, events }, want) {
  const stats = { build: {}, add: {}, drop: {}, select: {}, remove: {}, flip: {}, occupy: {}, release: {} };
  c = stats.build;
  const index = new Groups(policy, initial, on.map(k => `c:${k}`));
  const running = new Map();
  let step = 0;
  for (const [op, arg, value] of events) {
    c = stats[op];
    if (op === 'add') index.change(arg, true);
    else if (op === 'drop') index.change({ id: arg }, false);
    else if (op === 'flip') index.notify(`c:${arg}`, value);
    else if (op === 'release') {
      for (const k of running.get(arg).mutex) index.notify(`m:${k}`, true);
      running.delete(arg);
    } else {
      c = stats.select;
      hit('calls');
      const x = index.first();
      assert.equal(x?.id ?? null, want[step], `${policy} ${op} #${step}`);
      step++;
      if (op === 'peek' || !x) continue;
      c = stats.remove;
      index.change(x, false);
      running.set(x.id, x);
      c = stats.occupy;
      for (const k of x.mutex) index.notify(`m:${k}`, false);
    }
  }
  assert.equal(step, want.length);
  assert.equal(running.size + index.locked.size, 0);
  return stats;
}

const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [256, 512, 1024];
for (const n of sizes) {
  assert(Number.isSafeInteger(n) && n > 0 && n <= 4096);
  for (const mode of modes) {
    const sample = workload(mode, n), { ids, candidates } = oracle(sample);
    const row = { mode, n, matched: ids.length, scanCandidates: candidates };
    for (const policy of ['full', 'shared', 'frozen', 'retained']) row[policy] = run(policy, sample, ids);
    console.log(JSON.stringify(row));
  }
}
