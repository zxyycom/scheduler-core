import assert from "node:assert/strict";
import { State, type TaskPatch } from "../src/state.ts";

function ids(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => prefix + i);
}

// Compare two representations of one operation, not 32 independent edits.
{
  const state = new State();
  const predecessors = ids("p", 64);
  const targets = ids("t", 32);
  state.edit({ add: [
    ...predecessors.map(id => ({ id })), { id: "main" },
    ...ids("t", 63).map((id, i) => ({ id, observes: i < targets.length ? predecessors : [] })),
  ] });
  const before = state.snapshot();
  const expected = state.fork();
  const replace = targets.map(id => ({ id, observes: [...predecessors, "main"] }));
  const full = expected.edit({ update: replace }).delta;
  const update = targets.map(id => ({ id, observes: { add: ["main"] } }));
  const preview = state.edit({ update }, { preview: true });
  assert(preview);
  assert.deepEqual(state.snapshot(), before);
  const { delta } = state.apply(preview);
  assert(delta?.change.kind === "graph");
  assert.deepEqual(delta.change.update, update);
  const replay = State.restore(before, JSON.parse(JSON.stringify([delta])));
  for (const s of [state, replay]) {
    assert.deepEqual(s.admissionQueue(), expected.admissionQueue());
    assert.deepEqual(s.query({ observes: "main" }), targets);
    assert.deepEqual(s.query({ observes: "p0" }), targets);
    assert.deepEqual(s.get("t0"), expected.get("t0"));
    assert.equal(s.edit({ update: replace }).delta, null);
    assert.equal(s.admit().result?.id, "p0");
  }
  console.log("32 × (64 + 1)", {
    replace: { refs: targets.length * 65, bytes: Buffer.byteLength(JSON.stringify(full)) },
    diff: { refs: targets.length, bytes: Buffer.byteLength(JSON.stringify(delta)) },
  });
}

// Final graph validation and propagation must not depend on patch order.
{
  const s = new State();
  s.edit({ add: [
    { id: "bad" }, { id: "a", observes: ["b", "b"] }, { id: "b" }, { id: "c", dependsOn: ["b"] },
  ] });
  s.stop(["bad"]);
  const before = s.snapshot();
  const once = { id: "a", observes: { remove: ["b"] } };
  const back = { id: "b", dependsOn: { add: ["a"] } };
  for (const update of [
    [once, back],
    [back, { id: "a", observes: { remove: ["b", "b", "b"] } }],
    [once, { id: "b", dependsOn: { add: ["missing"] } }],
    [once, { id: "b", observes: { add: ["a"], remove: ["a"] } }],
  ] satisfies TaskPatch[][]) {
    assert.throws(() => s.edit({ update }));
    assert.deepEqual(s.snapshot(), before);
  }
  const first = s.edit({ update: [once] }).delta;
  assert.deepEqual(s.query({ observes: "b" }), ["a"]);
  assert.deepEqual(s.get("a")!.task.observes, ["b"]);
  const second = s.edit({ update: [back, once] }).delta;
  assert.deepEqual(s.query({ observes: "b" }), []);
  assert.deepEqual(s.admissionQueue().entries.map(row => row.id), ["a", "b", "c"]);
  const last = s.edit({ update: [
    { id: "c", dependsOn: { remove: ["b"] }, observes: { add: ["b"] } },
    { id: "a", dependsOn: { add: ["bad"] } },
  ] });
  assert.deepEqual(last.result.blocked, ["a", "b"]);
  assert.deepEqual(s.eligible(), ["c"]);
  const replay = State.restore(before, JSON.parse(JSON.stringify([first, second, last.delta])));
  assert.deepEqual(replay.snapshot(), s.snapshot());
  assert.equal(replay.admit().result?.id, "c");
}
