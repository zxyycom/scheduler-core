// Run from the scheduler-core root at the completed Plan revision with Node 24.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { State } from "../../src/state.ts";
import { checkIsolation } from "../../docs/investigations/_resources/261214-integrate-admission/isolation.mjs";

const root = new URL("../../", import.meta.url);
const read = file => readFileSync(new URL(file, root), "utf8").replaceAll("\r\n", "\n");
const baseline = file => execFileSync("git", ["show", `87aedac:${file}`], { cwd: root, encoding: "utf8" });
for (const file of ["src/model.ts", "src/delta.ts"]) assert.equal(read(file), baseline(file));

// Use the original counting baseline, scenario assertions and snapshot comparison.
// Only the driver loaded in memory sees the archived sources. Production runs below
// always import the working tree, once untouched and once with counters.
const driver = "docs/investigations/_resources/261214-integrate-admission/run.mjs";
const sources = new Map();
function provide(file, source) {
  sources.set(new URL(file, root).href, source);
}
function substitute(text, from, to) {
  assert.equal(text.split(from).length, 2, `expected one instrumentation site: ${from}`);
  return text.replace(from, to);
}
const original = substitute(read(driver), "readFileSync(new URL(file, src), 'utf8')",
  "execFileSync('git', ['show', `87aedac:src/${file}`], { encoding: 'utf8' })");
const start = original.indexOf("const versions = new Map();");
const cases = original.indexOf("const cases = ");
const end = original.indexOf("for (const [name, scenario]");
assert(start > 0 && cases > start && end > cases);
provide(driver, `import { execFileSync } from 'node:child_process';\n` +
  `${original.slice(0, start)}${original.slice(cases, end)}export { run, cases, load };`);

let ready = read("src/ready.ts");
for (const [at, counter] of [
  ["function before(a: Node, b: Node) {", "cmp"],
  ["heap[at] = value;", "put"],
  ["for (const target of dependsOn) {", "edges"],
  ["for (const target of observes) {", "edges"],
  ["const consider = (key: string) => {", "declarations"],
  ["for (const node of bucket.nodes.values()) {", "wakes"],
  ["for (const bucket of this.#dirty) {", "dirtyVisits"],
  ["#park(node: Node, reason: Blocker) {", "parks"],
  ["if (!node.common.has(key)) {", "splits"],
]) ready = substitute(ready, at, `$& cost.${counter}++;`);
provide("src/ready.ts?count", `export const cost = {};\n${ready}`);

let state = substitute(read("src/state.ts"), 'from "./ready.ts";',
  'from "./ready.ts?count";\nimport { cost } from "./ready.ts?count";\nexport { cost };');
state = substitute(state, "#blocker({ task }: Entry): Blocker | null {",
  "sample() { return {}; }\n  $& cost.probes++;");
for (const [at, counter] of [
  ["!this.#conditions.get(name)", "conditions"],
  ["this.#locks.has(name)", "locks"],
  ["amount > this.#available(name)", "quotas"],
]) state = substitute(state, at, `(cost.${counter}++, $&)`);
provide("src/state.ts?count", state);

const hook = registerHooks({
  load(url, context, next) {
    if (!sources.has(url)) return next(url, context);
    return { format: url.endsWith(".mjs") ? "module" : "module-typescript", source: sources.get(url), shortCircuit: true };
  },
});
const { cases: inputs, run, load } = await import(new URL(driver, root));
const base = await load("base");
const current = await import(new URL("src/state.ts?count", root));
hook.deregister();
for (const field of ["declarations", "wakes", "dirtyVisits", "parks", "splits"]) current.cost[field] = 0;
for (const version of [base.State, State, current.State]) checkIsolation(version);

let selections = 0;
console.log("case n probes(base/new) comparisons(base/new) heapWrites(base/new) edges(base/new)",
  "conditions(base/new) locks(base/new) quotas(base/new) parks dirtyVisits wakes declarations splits");
for (const [name, scenario] of Object.entries(inputs)) {
  for (const n of [64, 256, 1024]) {
    const prior = run(base, scenario, n);
    const actual = run({ State }, scenario, n);
    const counted = run(current, scenario, n);
    assert.deepEqual(actual.result, prior.result, `${name}/${n}: production`);
    assert.deepEqual(counted.result, actual.result, `${name}/${n}: instrumentation`);
    const m = counted.metrics;
    selections += m.selections;
    const pair = key => `${prior.metrics[key]}/${m[key]}`;
    console.log(name, n, pair("probes"), pair("cmp"), pair("put"), pair("edges"),
      pair("conditions"), pair("locks"), pair("quotas"), m.parks, m.dirtyVisits, m.wakes, m.declarations, m.splits);
  }
}
console.log({ scenarios: Object.keys(inputs).length, selections });
