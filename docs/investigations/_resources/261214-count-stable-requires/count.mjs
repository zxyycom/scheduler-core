// Node 24: node count.mjs [256 512 1024]. JSONL; absent counters mean zero.
// All tasks are relation-ready. One selection consumes one task; immediately
// settling it leaves no held locks or quota usage before the next selection.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

let phase;
function hit(key, amount = 1) {
  phase[key] = (phase[key] ?? 0) + amount;
}

// Instrument the real Ready in memory. Fail on drift at any counting site.
const src = new URL('../../../../src/', import.meta.url);
const source = readFileSync(new URL('ready.ts', src), 'utf8').replaceAll('\r\n', '\n');
let code = source;
function patch(from, to) {
  assert.equal(code.split(from).length, 2, `expected one occurrence: ${from}`);
  code = code.replace(from, () => to);
}
patch('"./model.ts"', JSON.stringify(new URL('model.ts', src).href));
for (const [site, metric] of [
  ['return b.task.priority - a.task.priority', 'cmp'],
  ['const put = (at:', 'place'],
  ['heap[at] = value;', 'write'],
  ['const last = this.#heap.pop()', 'pop'],
  ['const last = frontier.pop()', 'pop'],
]) patch(site, `meter.hit('${metric}'); ${site}`);
const js = stripTypeScriptTypes(code) + '\nexport const meter = {};';
const { Ready, meter } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
meter.hit = hit;

// Same sift order for local, open-head and read-only search heaps. A place
// includes repairing a hole after a pop; write counts explicit slot stores.
const before = (a, b) => a.priority > b.priority || (a.priority === b.priority && a.order < b.order);
class Heap {
  items = [];
  constructor(kind) { this.kind = kind; }
  less(a, b) {
    hit('cmp');
    if (this.kind !== 'heads') return before(a, b);
    hit('headCmp'); // subset of cmp
    return before(a.heap.items[0], b.heap.items[0]);
  }
  write(i, item) {
    hit('write');
    this.items[i] = item;
    if (this.kind !== 'search') item.pos = i;
  }
  put(item, i = this.items.length) {
    hit('place');
    const a = this.items;
    while (i > 0) {
      const p = Math.floor((i - 1) / 2);
      if (!this.less(item, a[p])) break;
      this.write(i, a[p]);
      i = p;
    }
    while (2 * i + 1 < a.length) {
      let j = 2 * i + 1;
      if (j + 1 < a.length && this.less(a[j + 1], a[j])) j++;
      if (!this.less(a[j], item)) break;
      this.write(i, a[j]);
      i = j;
    }
    this.write(i, item);
  }
  take(i) {
    hit('pop');
    const item = this.items[i], last = this.items.pop();
    if (this.kind !== 'search') item.pos = undefined;
    if (i < this.items.length) this.put(last, i);
    return item;
  }
}

class Groups {
  enabled = new Set();
  byKey = new Map();
  groups = new Map();
  members = new Map();
  open = new Heap('heads');

  sync(g) {
    if (!g.missing && g.heap.items.length) {
      hit(g.pos === undefined ? 'headAdd' : 'headFix');
      this.open.put(g, g.pos);
    } else if (g.pos !== undefined) {
      hit('headDrop');
      this.open.take(g.pos);
    }
  }
  setCondition(key, on) {
    if (this.enabled.has(key) === on) return;
    if (on) this.enabled.add(key);
    else this.enabled.delete(key);
    for (const g of this.byKey.get(key) ?? []) {
      hit('visits');
      g.missing += on ? -1 : 1;
      if (!g.missing || g.pos !== undefined) this.sync(g);
    }
  }
  refresh(entry) {
    const { id, priority, requires } = entry.task;
    hit('keyInput', requires.length);
    const keys = [...new Set(requires)].sort((a, b) => {
      hit('keyCmp');
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const name = JSON.stringify(keys);
    hit('keyChars', name.length);
    const old = this.members.get(id);
    if (old && old.group.name !== name) this.remove(id);
    let group = this.groups.get(name);
    if (!group) {
      hit('create');
      group = { name, keys, missing: 0, heap: new Heap('local') };
      this.groups.set(name, group);
      for (const key of keys) {
        hit('link');
        if (!this.enabled.has(key)) group.missing++;
        if (!this.byKey.has(key)) this.byKey.set(key, new Set());
        this.byKey.get(key).add(group);
      }
    }
    const item = { entry, group, priority, order: entry.order };
    this.members.set(id, item);
    group.heap.put(item, old?.group === group ? old.pos : undefined);
    this.sync(group);
  }
  remove(id) {
    const item = this.members.get(id);
    if (!item) return;
    const g = item.group;
    this.members.delete(id);
    g.heap.take(item.pos);
    this.sync(g);
    if (g.heap.items.length) return;
    hit('destroy');
    this.groups.delete(g.name);
    for (const key of g.keys) {
      hit('unlink');
      const bucket = this.byKey.get(key);
      bucket.delete(g);
      if (!bucket.size) this.byKey.delete(key);
    }
  }
  first(accept) {
    const open = this.open.items;
    let best = open[0]?.heap.items[0];
    if (!best || accept(best.entry)) return best?.entry;
    const frontier = new Heap('search');
    while (true) {
      const local = best.group.heap.items, left = 2 * best.pos + 1;
      if (local[left]) frontier.put(local[left]);
      if (local[left + 1]) frontier.put(local[left + 1]);
      if (best.pos === 0) {
        const child = 2 * best.group.pos + 1;
        if (open[child]) frontier.put(open[child].heap.items[0]);
        if (open[child + 1]) frontier.put(open[child + 1].heap.items[0]);
      }
      if (!frontier.items.length) return undefined;
      best = frontier.take(0);
      if (accept(best.entry)) return best.entry;
    }
  }
}

const modes = ['plain', 'shared-locks', 'flip', 'unique-closed', 'unique-open',
  'fanout', 'edit', 'requires-only', 'quota'];
function run(mode, n, grouped) {
  const result = { build: {}, update: {}, select: {}, remove: {} };
  phase = result.build;
  const tasks = new Map(), conditions = new Map();
  const index = grouped ? new Groups() : new Ready(id => tasks.get(id));
  const condition = (key, on) => {
    hit('switchWrites');
    conditions.set(key, on);
    if (grouped) index.setCondition(key, on);
  };
  const refresh = entry => { hit('refresh'); index.refresh(entry); };
  const edit = (entry, patch) => {
    hit('edits');
    const old = entry.task;
    entry.task = { ...old, ...patch };
    // State can read changed conditions from a live Entry without reordering
    // Ready. The stable partition must also move a requires-only edit.
    if (entry.task.priority !== old.priority || (grouped && entry.task.requires !== old.requires)) {
      refresh(entry);
    }
  };
  const locks = new Set();
  const accept = ({ task }) => {
    hit('checks');
    if (!grouped) for (const key of task.requires) {
      hit('requires');
      if (!conditions.get(key)) return false;
    }
    for (const key of task.mutex) {
      hit('mutex');
      if (locks.has(key)) return false;
    }
    for (const amount of Object.values(task.uses)) {
      hit('quota');
      if (amount > 1) return false;
    }
    return true;
  };
  condition('a', false);
  condition('b', true);
  const unique = mode.startsWith('unique');
  if (unique || mode === 'fanout') {
    for (let i = 0; i < n; i++) condition(`k${i}`, mode !== 'unique-closed');
  }
  for (let j = 0; j < 2 * n; j++) {
    const high = j < n, id = high ? `h${j}` : `l${j - n}`;
    const requires = !high || mode === 'plain' || mode === 'quota' ? []
      : mode === 'flip' ? ['a', 'b'] : mode === 'fanout' ? ['a', `k${j}`]
      : unique ? [`k${j}`] : ['a'];
    const task = { id, priority: high ? 2 : 0, requires, dependsOn: [], observes: [],
      mutex: high && mode === 'shared-locks' ? [`file${j}`] : [],
      uses: high && mode === 'quota' ? { pool: j + 2 } : {} };
    const entry = { task, order: j + 1, status: 'pending', run: null };
    tasks.set(id, entry);
    refresh(entry);
  }
  if (mode === 'regression') {
    phase = {}; // not part of the measured scenarios
    for (const [key, want] of [['b', 'h0'], ['a', 'l0']]) {
      edit(tasks.get('h0'), { requires: [key] });
      assert.equal(index.first(accept).task.id, want);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    phase = result.update;
    if (mode === 'flip' && i) {
      condition(i % 2 ? 'b' : 'a', false);
      condition(i % 2 ? 'a' : 'b', true);
    }
    if (mode === 'fanout') condition('a', i % 2 === 0);
    const editing = mode === 'edit' || mode === 'requires-only';
    if (editing) {
      const patch = { requires: i % 2 ? ['a', 'b'] : ['b'] };
      if (mode === 'edit') patch.priority = 3;
      edit(tasks.get(`h${i}`), patch);
    }
    // Independent closed-form oracle, including the low-priority fallback.
    const want = mode === 'plain' || mode === 'unique-open' ? `h${i}`
      : editing && i % 2 === 0 ? `h${i}`
      : editing || mode === 'fanout' ? `${i % 2 ? 'l' : 'h'}${Math.floor(i / 2)}`
      : `l${i}`;
    phase = result.select;
    const id = index.first(accept)?.task.id;
    assert.equal(id, want, `${mode} ${n} grouped=${grouped} step=${i}`);
    phase = result.remove;
    hit('removed');
    index.remove(id);
  }
  return result;
}

const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [256, 512, 1024];
for (const grouped of [false, true]) run('regression', 1, grouped);
console.log(JSON.stringify({ node: process.version, requiresOnlyPreview: 'ok',
  readySha256LF: createHash('sha256').update(source).digest('hex') }));
for (const n of sizes) {
  assert(Number.isSafeInteger(n) && n > 0 && n <= 4096);
  for (const mode of modes) {
    const base = run(mode, n, false), groups = run(mode, n, true);
    console.log(JSON.stringify({ mode, n, matched: n, base, groups }));
  }
}
