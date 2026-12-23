import assert from "node:assert/strict";
import { State, type TaskPatch, type UsageRequest } from "../src/state.ts";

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

// A predecessor's reported status includes both pause sources even when
// it appears only as the reason another task is waiting.
{
  const s = new State();
  s.edit({
    add: [{ id: "P" }, { id: "Q", dependsOn: ["P"] }, { id: "O", observes: ["P"] }],
    control: { pause: ["P"] },
  });
  function check(status: "paused" | "pending") {
    assert.equal(s.get("P")!.status, status);
    const queue = s.admissionQueue().entries;
    for (const [id, kind] of [["Q", "dependsOn"], ["O", "observes"]] as const) {
      const expected = [{ kind, id: "P", status }];
      assert.deepEqual(s.diagnose(id), expected);
      assert.deepEqual(queue.find(row => row.id === id)!.reasons, expected);
    }
  }
  check("paused");
  s.control({ resume: ["P"] });
  check("pending");
}

// One decision over a new start, an existing wait and a later increase.
// Both direct pauses must survive removing the work restriction.
{
  const s = new State({ limits: { gpu: 2 } });
  s.edit({ add: [{ id: "a" }, { id: "b" }] });
  const a = s.select().result!;
  const b = s.select().result!;
  s.queueUsage(a, { gpu: 1 }, "qa");
  const checkpoint = s.snapshot();
  const edit = { add: [{ id: "c" }], control: { pause: ["a", "b", "c"] } };
  assert.throws(() => s.edit({ ...edit, control: { pause: ["a", "missing"] } }));
  assert.throws(() => s.control({ pause: ["a"], resume: ["a"] }));
  const preview = s.edit(edit, { preview: true });
  assert(preview);
  assert.deepEqual(s.snapshot(), checkpoint);
  const pause = s.apply(preview);
  assert.equal(s.revision, checkpoint.revision + 1);
  assert.equal(s.control(edit.control).delta, null);
  assert.deepEqual(s.query({ status: "paused" }), ["c"]);
  const late = s.queueUsage(b, { gpu: 1 }, "qb");
  assert.equal(late.result.status, "paused");
  const queue = s.admissionQueue().entries;
  assert.deepEqual(queue.map(row => [row.id, row.status]), [["a", "paused"], ["c", "paused"], ["b", "paused"]]);
  assert.equal(s.admit().result, null);
  const wait = s.pauseUsage("qa");
  const start = s.pause(["c"]);
  assert(wait.delta && start.delta);
  assert.deepEqual(s.admissionQueue().entries, queue);
  const fromLog = State.restore(checkpoint, JSON.parse(JSON.stringify([pause, late, wait, start].map(c => c.delta))));
  for (const copy of [fromLog, s.fork(), State.restore(s.snapshot())]) {
    assert.deepEqual(copy.snapshot(), s.snapshot());
    assert.equal(copy.resumeUsage("qb").delta, null);
    assert.equal(copy.pendingUsage("b")!.status, "paused");
    const resume = copy.control({ resume: ["a", "b", "c"] });
    assert.deepEqual(resume.result.changed, ["a", "b", "c"]);
    assert.equal(copy.isPaused("c"), false);
    assert.deepEqual(copy.queuedUsages().map(row => row.status), ["paused", "pending"]);
    assert.equal(copy.get("c")!.status, "paused");
    assert.equal(copy.admit().result?.id, "b");
    copy.resumeUsage("qa");
    copy.resume(["c"]);
    assert.equal(copy.admit().result?.id, "a");
    assert.equal(copy.admit().result?.id, "c");
    assert.equal(copy.usage().quotas.gpu!.used, 2);
  }
}

// A non-empty control delta is not proof that the requested move happened.
{
  const s = new State();
  s.edit({ add: [{ id: "old" }, { id: "main" }], control: { pause: ["main"] } });
  const before = s.snapshot();
  const start = (id: string) => ({ kind: "start" as const, id });
  const input = { revision: s.revision, control: { pause: ["old"], resume: ["main"] } };
  const move = [{ target: start("old"), before: start("main") }];
  const unchanged = s.edit({ ...input, move }, { preview: true });
  assert(unchanged?.change.kind === "graph" && !unchanged.change.move.length);
  const update = [{ id: "old", observes: { add: ["main"] } }];
  assert.throws(() => s.edit({ ...input, move, update }), /must follow/);
  assert.deepEqual(s.snapshot(), before);
  const accepted = s.edit({ ...input, update, move: [{ target: start("main"), before: start("old") }] });
  assert(accepted.delta?.change.kind === "graph" && accepted.delta.change.move.length);
  const replay = State.restore(before, [accepted.delta]);
  assert.deepEqual(replay.admissionQueue().entries.map(row => [row.id, row.status]), [["main", "pending"], ["old", "paused"]]);
  assert.equal(replay.select().result?.id, "main");
  const onlyControl = State.restore(before, [State.restore(before).edit({ ...input, move }).delta]);
  assert.deepEqual(onlyControl.query({ status: "paused" }), ["old"]);
  assert.deepEqual(onlyControl.admissionQueue().entries.map(row => row.id), ["old", "main"]);
}

// Pool balance alone cannot authorize an equal transfer. The sender
// may return resources even while suspended and above the new limit.
{
  const s = new State({ limits: { gpu: 1 } }, "strict");
  s.edit({ add: [{ id: "a", uses: { gpu: 1 } }, { id: "b" }] });
  const a = s.select().result!;
  const b = s.select().result!;
  s.setLimit("gpu", 0);
  s.control({ pause: ["a", "b"] });
  const before = s.snapshot();
  const transfer: UsageRequest[] = [{ ticket: b, uses: { gpu: 1 } }, { ticket: a, uses: {} }];
  assert.deepEqual(s.setUsage(transfer), { result: { ok: false, paused: true, reasons: [] }, delta: null });
  assert.deepEqual(s.snapshot(), before);
  const resume = s.control({ resume: ["b"] });
  const accepted = s.setUsage(transfer);
  assert(accepted.result.ok);
  assert.deepEqual(s.query({ uses: "gpu" }), ["b"]);
  const restored = State.restore(before, [resume.delta, accepted.delta]);
  assert.deepEqual(restored.snapshot(), s.snapshot());
  restored.control({ pause: ["b"] });
  const ticket = restored.ticket("b", b.run)!;
  assert.equal(restored.queueUsage(ticket, {}, "release").result.status, "pending");
  assert.equal(restored.admit().result?.id, "b");
  assert.equal(restored.usage().quotas.gpu!.used, 0);
  assert(restored.settle(ticket).result);
  assert(!restored.isPaused("b"));
}
