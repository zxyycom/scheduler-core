// Manual experiment against 6b64d92. No files are rewritten by the loader.
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { State as Original } from '../../../../src/state.ts';
import { checkIsolation } from './isolation.mjs';
import { scenarios } from './scenarios.mjs';

const src = new URL('../../../../src/', import.meta.url);
function source(file, digest) {
  const text = readFileSync(new URL(file, src), 'utf8').replaceAll('\r\n', '\n');
  assert.ok(hash('sha256', text).startsWith(digest), `Expected ${file} from 6b64d92`);
  return text;
}

const ready = source('ready.ts', 'a6dd9abc4220');
const state = source('state.ts', '914301960474');
source('model.ts', 'd3dba2df26fc');
source('delta.ts', '4143c870bc08');

function readySource(mode) {
  const common = ready
    .replace('for (const target of dependsOn) {', '$& cost.edges++;')
    .replace('for (const target of observes) {', '$& cost.edges++;');
  const stats = 'export const cost = {};\n';
  if (mode === 'base') {
    return stats + common
      .replace('heap[at] = value;', '$& cost.put++; if (positions) cost.positions++;')
      .replace('this.#positions.delete(id);', '$& cost.positions++;')
      .replaceAll('if (rank(', 'if (cost.cmp++, rank(')
      .replace('right && rank(right.key, heap[child]!.key) < 0', 'right && (cost.cmp++, rank(right.key, heap[child]!.key) < 0)')
      .replace('  first(', '  size() { return { ready: this.#heap.length }; }\n  first(');
  }

  // Replace the existing ready heap, not the unresolved predecessor counts.
  const prototype = new URL('./prototype.mjs', import.meta.url);
  return stats + `import { Admission } from "${prototype}";\n` + common
    .replace(/\/\/ A batch[^]*?export class Ready/, 'export class Ready')
    .replace(/  #heap:[^]*?  constructor/, `  admission = new Admission("${mode}", cost);\n  constructor`)
    .replace(/    const index = this.#positions[^]*?\n  }/, '    this.admission.remove(id);\n  }')
    .replace(/  #insert\(entry: Entry\)[^]*/, `
  #insert(entry) { this.admission.add(entry); }
  size() { return this.admission.size(); }
  entries() { return this.admission.entries(); }
  retarget(entry) {
    if (entry.status !== "pending" || this.#remaining.has(entry.task.id)) return;
    this.admission.remove(entry.task.id);
    this.admission.add(entry);
  }
}`);
}

function stateSource(mode) {
  const base = mode === 'base';
  const instrumented = state
    .replace('import { rank, Ready } from "./ready.ts";',
      `import { rank, Ready, cost } from "./ready.ts?${mode}";\nexport { cost };`)
    .replace('  #available({ task }: Entry) {', `  sample() { return this.#ready.size(); }
  #available(entry) { return !this.#probe(entry); }
  #probe({ task }) {
    cost.probes++;`)
    .replace('if (!this.#conditions.get(key)) return false;',
      'if (cost.conditions++, !this.#conditions.get(key)) return {kind: "condition", key};')
    .replace('if (this.#locks.has(key)) return false;',
      'if (cost.locks++, this.#locks.has(key)) return {kind: "mutex", key};')
    .replace('if (amount > pool.limit - pool.used) return false;',
      'if (cost.quotas++, amount > pool.limit - pool.used) return {kind: "quota", key};')
    .replace('return true;\n  }\n\n  #eligible', 'return null;\n  }\n\n  #eligible');
  if (base) return instrumented;

  // Only improvements can invalidate a negative witness. Active heads still
  // have to pass the whole predicate on each observation.
  const cached = instrumented
    .replace('this.#ready.first(entry => this.#available(entry))',
      `this.#ready.admission.first(entry => this.#probe(entry), key => {
          const pool = this.#pools.get(key);
          return pool.limit - pool.used;
        })`)
    .replace('this.#conditions.set(change.name, change.enabled);',
      '$& if (change.enabled) this.#ready.admission.notify("condition", change.name);')
    .replace('used: pool?.used ?? 0 });',
      '$& if (pool && change.limit > pool.limit) this.#ready.admission.notify("quota", change.name);')
    .replace('this.#locks.delete(key);',
      '{ if (this.#locks.delete(key)) this.#ready.admission.notify("mutex", key); }')
    .replace('this.#pools.get(key)!.used -= amount;',
      '{ $& this.#ready.admission.notify("quota", key); }');
  if (mode === 'guard' || mode === 'head') {
    return cached.replace('if (previous) previous.task = task;', `if (previous) {
      previous.task = task;
      if (!refresh.has(id)) this.#ready.retarget(previous);
    }`);
  }
  return cached.replace('previous.priority !== task.priority',
    '$& || previous.requires !== task.requires || previous.mutex !== task.mutex || previous.uses !== task.uses');
}

async function load(mode) {
  const sources = new Map([
    [new URL(`ready.ts?${mode}`, src).href, readySource(mode)],
    [new URL(`state.ts?${mode}`, src).href, stateSource(mode)],
  ]);
  const hook = registerHooks({
    load(url, context, next) {
      if (!sources.has(url)) return next(url, context);
      return { format: 'module-typescript', source: sources.get(url), shortCircuit: true };
    },
  });
  try {
    return await import(new URL(`state.ts?${mode}`, src));
  } finally {
    hook.deregister();
  }
}

function run({ State, cost }, scenario, n) {
  if (cost) {
    for (const field of Object.keys(cost)) cost[field] = 0;
    Object.assign(cost, { probes: 0, conditions: 0, locks: 0, quotas: 0, edges: 0, cmp: 0, put: 0, positions: 0 });
  }
  const instance = new State();
  const choices = [];
  const peak = {};
  const sample = () => {
    if (!cost) return;
    for (const [k, v] of Object.entries(instance.sample())) peak[k] = Math.max(peak[k] ?? 0, v);
  };
  const superSelect = State.prototype.select;
  instance.select = function (policy, options) {
    const out = superSelect.call(this, policy, options);
    const id = options ? out?.change.id : out.result?.id;
    choices.push([!!options, id ?? null]);
    sample();
    return out;
  };
  scenario(instance, n);
  sample();
  const metrics = { selections: choices.length, ...cost, peak };
  // Omit only per-run nonces and the two hashes derived from them.
  const { checksum, identity, ...snapshot } = instance.snapshot();
  for (const entry of snapshot.tasks) if (entry.run) entry.run = entry.run.split(':')[0];
  const result = { choices, snapshot, eligible: instance.eligible(), usage: instance.usage() };
  return { result, metrics };
}

function editGate(state, n) {
  const roots = Array.from({ length: n }, (_, i) => `r${i}`);
  state.edit({ add: roots.map(id => ({ id })) });
  for (const id of roots) {
    const { result } = state.select();
    assert.equal(result.id, id);
    state.settle(result);
  }
  state.add({ id: 'target', dependsOn: roots, requires: ['closed'] });
  for (let i = 0; i < n; i++) {
    assert.equal(state.select(undefined, { preview: true }), null);
    state.edit({ update: [{ id: 'target', requires: [`closed${i % 2}`] }] });
  }
  state.edit({ update: [{ id: 'target', requires: [] }] });
  assert.equal(state.select().result.id, 'target');
}

// Every step crosses the smallest real threshold, but only the first
// high-priority item needs to be observed.
function narrowPreview(state, n, reverse = false) {
  state.setLimit('q', 1);
  state.edit({ add: Array.from({ length: n }, (_, i) => ({
    id: `t${i}`, uses: { q: reverse ? n + 1 - i : i + 2 },
  })) });
  for (let i = 0; i < n; i++) {
    assert.equal(state.select().result, null);
    state.setLimit('q', 2);
    assert.equal(state.select(undefined, { preview: true }).change.id, reverse ? `t${n - 1}` : 't0');
    state.setLimit('q', 1);
  }
}

function mixed(state, n) {
  state.setLimit('q', 0);
  state.edit({ add: Array.from({ length: n }, (_, i) => ({
    id: `t${i}`, requires: ['closed', `private${i}`], uses: { q: i + 1 },
  })) });
  assert.equal(state.select().result, null);
  state.setCondition('closed', true);
  assert.equal(state.select().result, null);
  for (let i = 0; i < n; i++) state.setCondition(`private${i}`, true);
  assert.equal(state.select().result, null);
  for (let i = 0; i < n; i++) {
    state.setLimit('q', i + 1);
    const { result } = state.select();
    assert.equal(result.id, `t${i}`);
    state.settle(result);
  }
}

function removedHead(state, n) {
  state.setLimit('q', 0);
  state.edit({ add: Array.from({ length: n }, (_, i) => ({
    id: `t${i}`, uses: { q: 1 + i % 2 },
  })) });
  assert.equal(state.select().result, null);
  state.setLimit('q', 2);
  const peek = () => state.select(undefined, { preview: true }).change.id;
  assert.equal(peek(), 't0');
  state.edit({ remove: ['t0'], update: [{ id: 't1', uses: { q: 3 } }] });
  assert.equal(peek(), 't2');
  state.add({ id: 'new', priority: 2 });
  assert.equal(peek(), 'new');
  state.pause(['new']);
  for (let i = 2; i < n; i++) {
    const { result } = state.select();
    assert.equal(result.id, `t${i}`);
    state.settle(result);
  }
  assert.equal(state.select().result, null);
}

const reversePreview = (state, n) => narrowPreview(state, n, true);
const versions = new Map();
checkIsolation(Original);
for (const mode of ['base', 'lazy', 'shared', 'guard', 'head']) {
  const version = await load(mode);
  checkIsolation(version.State);
  versions.set(mode, version);
}
const cases = { ...scenarios, editGate, narrowPreview, reversePreview, mixed, removedHead };
for (const [name, scenario] of Object.entries(cases)) {
  for (const n of [64, 256, 1024]) {
    const expected = run({ State: Original }, scenario, n).result;
    for (const [mode, version] of versions) {
      const { result, metrics } = run(version, scenario, n);
      assert.deepEqual(result, expected, `${name} n=${n} ${mode}`);
      console.log(JSON.stringify({ name, n, mode, ...metrics }));
    }
  }
}
