// Node 24. Standalone unless --state also compares the local scheduler-core checkout.
// All tasks are relation-ready. Bits 1 and 2 represent A and B; one quota pool.
import assert from 'node:assert/strict';

const { State } = process.argv.includes('--state') ? await import('../../../../src/state.ts') : {};
const rank = (a, b) => b.priority - a.priority || a.id - b.id;

function current(tasks) {
  const state = new State({ limits: { p: 0 }, conditions: { A: false, B: false } });
  state.edit({ add: tasks.map(({ id, priority, mask, need }) => ({
    id: String(id), priority,
    requires: ['A', 'B'].filter((_, i) => mask & (1 << i)),
    uses: need ? { p: need } : {},
  })) });
  return (mask, free) => {
    state.setCondition('A', Boolean(mask & 1));
    state.setCondition('B', Boolean(mask & 2));
    state.setLimit('p', free);
    const { result } = state.select();
    if (!result) return null;
    assert.ok(state.settle(result).result);
    return Number(result.id);
  };
}

function heap(before) {
  const a = [];
  return {
    get top() { return a[0]; },
    push(x) {
      let i = a.length;
      while (i) {
        const p = (i - 1) >> 1;
        if (!before(x, a[p])) break;
        a[i] = a[p];
        i = p;
      }
      a[i] = x;
    },
    pop() {
      const x = a[0], last = a.pop();
      if (a.length) {
        let i = 0;
        while (2 * i + 1 < a.length) {
          let j = 2 * i + 1;
          if (j + 1 < a.length && before(a[j + 1], a[j])) j++;
          if (!before(a[j], last)) break;
          a[i] = a[j];
          i = j;
        }
        a[i] = last;
      }
      return x;
    },
  };
}

function run(rows, events, expected) {
  const tasks = rows.map(([priority, mask, need], id) => ({ id, priority, mask, need }));
  const live = new Set(tasks.slice().sort(rank));
  const actual = State && current(tasks);
  const m = { calls: 0, sent: 0, plain: 0, checks: 0, scans: 0, open: 0,
    parked: 0, moved: 0, headCmp: 0, localCmp: 0, buildCmp: 0 };
  const queue = () => heap((a, b) => { m.localCmp++; return rank(a, b) < 0; });
  const ordinary = queue(), waits = new Map();
  for (const t of tasks) ordinary.push(t);
  m.buildCmp = m.localCmp;
  m.localCmp = 0;

  function plain(mask, free) {
    for (const t of live) {
      m.plain++;
      if ((t.mask & mask) === t.mask && t.need <= free) {
        live.delete(t);
        return t.id;
      }
    }
    return null;
  }

  function select(mask, free) {
    const heads = heap((a, b) => { m.headCmp++; return rank(a.top, b.top) < 0; });
    if (ordinary.top) heads.push(ordinary);
    for (const [key, q] of waits) {
      m.scans++;
      if (key === 'A' ? mask & 1 : key === 'B' ? mask & 2 : free >= key) {
        m.open++;
        heads.push(q);
      }
    }
    while (heads.top) {
      const q = heads.pop(), t = q.pop();
      if (q.top) heads.push(q);
      else if (q !== ordinary) waits.delete(q.key);
      m.checks++;
      const key = t.mask & 1 && !(mask & 1) ? 'A'
        : t.mask & 2 && !(mask & 2) ? 'B' : t.need > free ? t.need : null;
      if (key === null) return t.id;
      if (q === ordinary) m.parked++;
      else m.moved++;
      // The new reason stays closed throughout this call, so its queue cannot be in heads.
      if (!waits.has(key)) waits.set(key, Object.assign(queue(), { key }));
      waits.get(key).push(t);
    }
    return null;
  }

  for (const [mask, free] of events) {
    const want = plain(mask, free), got = select(mask, free);
    assert.equal(got, want, `selection ${m.calls}: got ${got}, expected ${want}`);
    if (expected) assert.equal(got, expected[m.calls]);
    if (actual) assert.equal(actual(mask, free), want, `State.select at ${m.calls}`);
    if (got !== null) m.sent++;
    m.calls++;
  }
  assert.equal(m.checks, m.parked + m.moved + m.sent);
  return m;
}

const micro = run([[9,3,0],[5,1,0],[7,2,0],[3,0,0],[2,0,0]],
  [0,1,2,3,3].map(mask => [mask,0]), [3,1,2,0,4]);
assert.equal(micro.moved, 2);
const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
let seed = 261214;
const rand = n => Math.floor(((seed = (Math.imul(seed,1664525)+1013904223) >>> 0)/2**32)*n);
let probes = 0;
for (let i = 0; i < 100; i++) {
  const rows = many(64, () => [rand(8),rand(4),rand(7)]);
  const events = many(80, () => [rand(4),rand(7)]).concat(many(64, () => [3,6]));
  const m = run(rows, events);
  assert.equal(m.sent, rows.length);
  probes += m.calls;
}
console.log(JSON.stringify({ node: process.version, state: Boolean(State), micro, randomCalls: probes }));
for (const n of [64,128,256,512]) {
  const low = many(n, () => [0,0,0]), ones = many(n, () => [0,0,1]);
  const release = many(n, () => [0,1]);
  const test = (name, rows, events) => {
    const m = run(rows, events);
    assert.equal(m.sent, n);
    console.log(JSON.stringify({ name, n, ...m }));
  };
  test('closed', [...many(n, () => [1,1,0]), ...low], many(n, () => [0,0]));
  test('twoNeeds', [...many(n, () => [1,0,2]), ...ones], [[0,0], ...release]);
  test('manyNeeds', [...many(n, i => [1,0,i+2]), ...ones], [[0,0], ...release]);
  test('oneRelease', ones, [[0,0], ...release]);
  test('releasePoll', ones, [[0,0], ...release.flatMap(e => [e,[0,0]])]);
  test('flip', [...many(n, () => [1,3,0]), ...low], many(n, i => [1+(i%2),0]));
  test('allOpen', many(n, i => [0,0,i+1]), [[0,0], ...many(n, () => [0,n])]);
}
