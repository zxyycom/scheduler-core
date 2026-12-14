// Node 24: node compare.mjs [256 512 1024]. JSONL, omitted counters are zero.
// Static, relation-ready tasks. Import sample(mode,n) to replay the same events.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

export const modes = ['plain', 'closed-locks', 'anti', 'anti-locks', 'prefix', 'mutex', 'fanout'];

export function sample(mode, n) {
  assert(modes.includes(mode) && Number.isSafeInteger(n) && n > 0);
  const tasks = [], events = [], conditions = { gate: false };
  const limits = { A: 1, B: 1 };
  const add = (id, priority, requires = [], mutex = [], uses = {}) =>
    tasks.push({ id, priority, requires, mutex, uses, dependsOn: [], observes: [] });
  for (let i = 0; i < n; i++) {
    const low = `L${i}`, high = `H${i}`;
    const anti = mode === 'anti' || mode === 'anti-locks';
    const files = mode === 'anti-locks';
    const needs = i % 2 ? { A: 2, B: 1 } : { A: 1, B: 2 };
    if (mode === 'fanout') conditions[`k${i}`] = true;
    add(low, 0, [], files ? [`file:${low}`] : [],
      anti ? { A: 1, B: 1 } : mode === 'prefix' ? { A: 1 } : {});
    add(high, 1,
      mode === 'fanout' ? ['gate', `k${i}`] : mode === 'closed-locks' ? ['gate'] : [],
      files || mode === 'closed-locks' ? [`file:${high}`] : mode === 'mutex' ? ['M'] : [],
      anti ? needs : mode === 'prefix' ? { A: i + 2 } : {});

    // Expected IDs follow from the workload, not from any of the selectors.
    if (mode === 'mutex') {
      events.push(['select', high], ['select', low], ['settle', low], ['settle', high]);
    } else {
      let want = mode === 'plain' ? high : low;
      if (mode === 'fanout') {
        events.push(['condition', 'gate', i % 2 === 0]);
        want = `${i % 2 ? 'L' : 'H'}${Math.floor(i / 2)}`;
      }
      events.push(['select', want], ['settle', want]);
    }
  }
  return { tasks, conditions, limits, events };
}

let counts;
function hit(name, n = 1) { counts[name] = (counts[name] ?? 0) + n; }

// Only instrument Ready's heap operations. No on-disk rewrite or timer.
async function instrumentReady() {
  const src = new URL('../../../../src/', import.meta.url);
  const source = readFileSync(new URL('ready.ts', src), 'utf8').replaceAll('\r\n', '\n');
  let code = source.replace('"./model.ts"', JSON.stringify(new URL('model.ts', src).href));
  for (const [site, metric] of [
    ['return b.task.priority - a.task.priority', 'cmp'], ['const put = (at:', 'place'],
    ['heap[at] = value;', 'write'], ['const last = this.#heap.pop()', 'pop'],
    ['const last = frontier.pop()', 'pop'],
  ]) {
    assert.equal(code.split(site).length, 2, `Ready counting site changed: ${site}`);
    code = code.replace(site, () => `meter.hit('${metric}'); ${site}`);
  }
  const js = stripTypeScriptTypes(code) + '\nexport const meter = {};';
  const { Ready, meter } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  meter.hit = hit;
  console.log(JSON.stringify({ node: process.version,
    readySha256LF: createHash('sha256').update(source).digest('hex') }));
  return Ready;
}

// Same sift order as Ready. headCmp is a subset of cmp. place includes repairs
// after pop; write counts explicit array assignments, not implicit truncation.
class Heap {
  items = [];
  constructor(kind) { this.kind = kind; }
  before(a, b) {
    hit('cmp');
    if (this.kind === 'heads') {
      hit('headCmp');
      a = a.heap.items[0];
      b = b.heap.items[0];
    }
    return a.task.priority > b.task.priority ||
      (a.task.priority === b.task.priority && a.order < b.order);
  }
  write(i, x) {
    hit('write');
    this.items[i] = x;
    if (this.kind !== 'search') x.pos = i;
  }
  put(x, i = this.items.length) {
    hit('place');
    const a = this.items;
    while (i > 0) {
      const p = Math.floor((i - 1) / 2);
      if (!this.before(x, a[p])) break;
      this.write(i, a[p]);
      i = p;
    }
    while (2 * i + 1 < a.length) {
      let j = 2 * i + 1;
      if (j + 1 < a.length && this.before(a[j + 1], a[j])) j++;
      if (!this.before(a[j], x)) break;
      this.write(i, a[j]);
      i = j;
    }
    this.write(i, x);
  }
  take(i) {
    hit('pop');
    const x = this.items[i], last = this.items.pop();
    if (this.kind !== 'search') x.pos = undefined;
    if (i < this.items.length) this.put(last, i);
    return x;
  }
}

function sorted(values) {
  return values.sort((a, b) => { hit('keyCmp'); return a < b ? -1 : a > b ? 1 : 0; });
}

// checks of requires/mutex/quota are short-circuited, counted separately
// during task selection and group evaluation. No repeated test of group facts.
function fits(task, state, onlyLocks = false) {
  if (!onlyLocks) for (const key of task.requires) {
    hit('requires');
    if (!state.on[key]) return false;
  }
  for (const key of task.mutex) {
    hit('mutex');
    if (state.locks.has(key)) return false;
  }
  if (!onlyLocks) for (const [key, units] of Object.entries(task.uses)) {
    hit('quota');
    if (units > state.free[key]) return false;
  }
  return true;
}

class Groups {
  groups = new Map();
  reverse = { requires: new Map(), mutex: new Map(), uses: new Map() };
  open = new Heap('heads');

  constructor(entries, state, full) {
    this.state = state;
    this.full = full;
    for (const entry of entries) {
      const t = entry.task;
      const requires = sorted([...new Set(t.requires)]);
      const mutex = full ? sorted([...new Set(t.mutex)]) : [];
      const uses = sorted(Object.keys(t.uses)).map(k => [k, t.uses[k]]);
      hit('keyInputs', t.requires.length + (full ? t.mutex.length : 0) + uses.length);
      const name = JSON.stringify([requires, mutex, uses]);
      hit('keyChars', name.length);
      let g = this.groups.get(name);
      if (!g) {
        hit('create');
        g = { name, requires, mutex, uses: Object.fromEntries(uses), heap: new Heap('local') };
        this.groups.set(name, g);
        this.links(g, true);
      }
      entry.group = g;
      g.heap.put(entry);
    }
    for (const g of this.groups.values()) this.evaluate(g);
  }

  links(g, add) {
    for (const kind of ['requires', 'mutex', 'uses']) {
      const index = this.reverse[kind];
      for (const key of kind === 'uses' ? Object.keys(g.uses) : g[kind]) {
        hit(add ? 'link' : 'unlink');
        if (add) {
          if (!index.has(key)) index.set(key, new Set());
          index.get(key).add(g);
        } else {
          const bucket = index.get(key);
          bucket.delete(g);
          if (!bucket.size) index.delete(key);
        }
      }
    }
  }

  evaluate(g) {
    hit('groupChecks');
    if (fits(g, this.state)) {
      if (g.pos === undefined) { hit('headAdd'); this.open.put(g); }
    } else if (g.pos !== undefined) {
      hit('headDrop');
      this.open.take(g.pos);
    }
  }

  // One atomic event may change both pools. visits counts reverse edges;
  // groupChecks counts distinct groups rechecked after all ledger writes.
  notify(changes) {
    const touched = new Set();
    for (const [kind, key] of changes) {
      if (!this.full && kind === 'mutex') continue;
      hit('probes');
      for (const g of this.reverse[kind].get(key) ?? []) {
        hit('visits');
        touched.add(g);
      }
    }
    for (const g of touched) this.evaluate(g);
  }

  remove(entry) {
    const g = entry.group, root = entry.pos === 0;
    g.heap.take(entry.pos);
    if (!g.heap.items.length) {
      hit('headDrop');
      this.open.take(g.pos);
      this.groups.delete(g.name);
      hit('destroy');
      this.links(g, false);
    } else if (root) {
      hit('headFix');
      this.open.put(g, g.pos);
    }
  }

  first() {
    const open = this.open.items;
    let best = open[0]?.heap.items[0];
    if (!best) return;
    if (this.full) return best;

    // Only rejected heads expose child groups. All rejected members expose
    // their local children. Search heap never mutates persistent positions.
    let frontier;
    while (true) {
      hit('itemChecks');
      if (fits(best.task, this.state, true)) return best;
      frontier ??= new Heap('search');
      const local = best.group.heap.items, left = 2 * best.pos + 1;
      if (local[left]) frontier.put(local[left]);
      if (local[left + 1]) frontier.put(local[left + 1]);
      if (best.pos === 0) {
        const child = 2 * best.group.pos + 1;
        if (open[child]) frontier.put(open[child].heap.items[0]);
        if (open[child + 1]) frontier.put(open[child + 1].heap.items[0]);
      }
      if (!frontier.items.length) return;
      best = frontier.take(0);
    }
  }
}

function run(kind, { tasks, conditions, limits, events }, Ready) {
  const out = { build: {}, select: {}, remove: {}, occupy: {}, release: {}, flip: {} };
  const state = { on: { ...conditions }, free: { ...limits }, locks: new Set() };
  const running = new Map();
  counts = out.build;
  const entries = tasks.map((task, i) => ({ task, order: i + 1, status: 'pending', run: null }));
  hit('tasks', entries.length);
  const base = kind === 'ready';
  const index = base ? new Ready(assert.fail) : new Groups(entries, state, kind === 'full');
  if (base) for (const entry of entries) index.refresh(entry);
  const first = () => base ? index.first(entry => {
    hit('itemChecks');
    return fits(entry.task, state);
  }) : index.first();
  const notify = changes => {
    hit('changes', changes.length);
    if (!base && changes.length) index.notify(changes);
  };
  function move(task, acquire) {
    const changes = [];
    for (const key of new Set(task.mutex)) {
      assert.equal(state.locks.has(key), !acquire);
      if (acquire) state.locks.add(key);
      else state.locks.delete(key);
      changes.push(['mutex', key]);
      hit('lockWrites');
    }
    for (const [key, units] of Object.entries(task.uses)) {
      state.free[key] += acquire ? -units : units;
      assert(state.free[key] >= 0 && state.free[key] <= limits[key]);
      changes.push(['uses', key]);
      hit('poolWrites');
    }
    notify(changes);
  }
  const ids = [];
  for (const [op, id, value] of events) {
    if (op === 'condition') {
      counts = out.flip;
      state.on[id] = value;
      hit('conditionWrites');
      notify([['requires', id]]);
    } else if (op === 'settle') {
      counts = out.release;
      assert(running.has(id));
      move(running.get(id), false);
      running.delete(id);
    } else {
      counts = out.select;
      hit('calls');
      const entry = first();
      assert.equal(entry?.task.id ?? null, id, `${kind} ${op} #${ids.length} expected ${id}`);
      ids.push(entry?.task.id ?? null);
      if (op === 'preview' || !entry) continue;
      counts = out.remove;
      hit('removed');
      index.remove(base ? id : entry);
      counts = out.occupy;
      assert(!running.has(id));
      running.set(id, entry.task);
      move(entry.task, true);
    }
  }
  assert.equal(running.size + state.locks.size, 0);
  assert.deepEqual(state.free, limits);
  return { ids, out };
}

function compare(input, Ready) {
  const ready = run('ready', input, Ready);
  const full = run('full', input, Ready);
  const shared = run('shared', input, Ready);
  assert.deepEqual(full.ids, ready.ids);
  assert.deepEqual(shared.ids, ready.ids);
  return { matched: ready.ids.length, ready: ready.out, full: full.out, shared: shared.out };
}

if (import.meta.main) {
  const Ready = await instrumentReady();
  // Two previews under a held lock must preserve both the rejected member
  // and a higher-ranked fallback from another group. Outside measured runs.
  const smoke = sample('mutex', 2);
  smoke.conditions.ok = true;
  smoke.tasks[0].requires = ['ok', 'ok'];
  smoke.events.splice(1, 0, ['preview', 'L0'], ['preview', 'L0']);
  compare(smoke, Ready);
  const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [256, 512, 1024];
  for (const n of sizes) for (const mode of modes) {
    console.log(JSON.stringify({ mode, n, ...compare(sample(mode, n), Ready) }));
  }
}
