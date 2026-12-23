import assert from "node:assert/strict";
import { deltaFor } from "../src/delta.ts";
import { State } from "../src/state.ts";

// An externally controlled release is not an autonomous completion and is
// not, by itself, a deadlock. Include waiters without holdings in diagnostics.
{
  const s = new State({ limits: { cpu: 1, gpu: 1 } });
  s.edit({ add: [{ id: "a", uses: { gpu: 1 } }, { id: "b", uses: { cpu: 1 } }, { id: "c" }] });
  const a = s.select().result!;
  const b = s.select().result!;
  const c = s.select().result!;
  s.queueUsage(a, {}, "release");
  s.pauseUsage("release");
  assert.equal(s.queueUsage(b, { gpu: 1 }, "replace").result.status, "pending");
  assert.equal(s.queueUsage(c, { gpu: 1 }, "empty").result.status, "pending");
  const copy = State.restore(s.snapshot());
  assert.equal(copy.admit().result, null);
  assert.deepEqual(copy.stalledUsages().map(r => [r.requestId, r.reason]), [
    ["release", "paused"], ["replace", "external"], ["empty", "external"],
  ]);
  copy.resumeUsage("release");
  assert.deepEqual(copy.stalledUsages(), []);
  assert.equal(copy.admit().result?.id, "a");
  assert.equal(copy.admit().result?.id, "b");
  s.cancelUsage("release");
  s.setResident(a, true);
  assert.deepEqual(State.restore(s.snapshot()).stalledUsages().map(r => r.reason), ["external", "external"]);
  s.cancelUsage("replace");
  assert.equal(s.queueUsage(b, { gpu: 1 }, "later").result.status, "pending");
  s.settle(a);
  assert.deepEqual(s.stalledUsages(), []);
  assert.equal(s.admit().result?.id, "c");
}

// One independent completion opens the apparent cycle. A resident with the
// same holdings is not evidence of a future release.
{
  const s = new State({ limits: { cpu: 1, gpu: 2 } });
  s.edit({ add: [
    { id: "cpu", uses: { cpu: 1 } },
    { id: "gpu", uses: { gpu: 1 } },
    { id: "external", uses: { gpu: 1 } },
    { id: "resident" },
  ] });
  const a = s.select().result!;
  const b = s.select().result!;
  const c = s.select().result!;
  const resident = s.select().result!;
  s.queueUsage(a, { gpu: 1 }, "A");
  const base = s.snapshot();
  const mark = s.setResident(c, true);
  const restored = State.restore(base, [mark.delta]);
  for (const state of [restored, State.restore(s.snapshot()), s.fork()]) {
    const proposal = state.queueUsage(state.ticket(b.id, b.run)!, { cpu: 1 }, "B");
    assert.equal(proposal.result.status, "deadlock");
    assert.equal(proposal.delta, null);
    assert.deepEqual(state.snapshot(), s.snapshot());
  }
  s.setResident(c, false);
  // A net-zero transfer changes who can release the spare unit, but only on commit.
  s.setResident(resident, true);
  const move = s.setUsage([
    { ticket: c, uses: {} }, { ticket: resident, uses: { gpu: 1 } },
  ], { preview: true });
  assert(move);
  const wait = s.queueUsage(b, { cpu: 1 }, "B", { preview: true });
  assert(wait);
  s.apply(move);
  assert.throws(() => s.apply(wait), /unused preview/);
  assert.equal(s.queueUsage(b, { cpu: 1 }, "B").result.status, "deadlock");
  assert(s.setUsage([{ ticket: resident, uses: {} }, { ticket: c, uses: { gpu: 1 } }]).result.ok);
  assert.equal(s.queueUsage(b, { cpu: 1 }, "B").result.status, "pending");
  assert.equal(s.admit().result, null);
  // A later cut can stall existing requests without invalidating either
  // target. Neither applicant is sacrificed, even across a restart.
  const cut = s.fork();
  cut.setLimit("gpu", 1);
  const stalled = State.restore(cut.snapshot());
  assert.equal(stalled.pendingUsageCount, 2);
  stalled.add({ id: "follower" });
  stalled.queueUsage(stalled.select().result!, { cpu: 1 }, "follow");
  assert.deepEqual(Object.fromEntries(stalled.stalledUsages().map(row => [row.requestId, row.reason])), {
    A: "deadlock", B: "deadlock", follow: "blocked",
  });
  stalled.cancelUsage("follow");
  stalled.cancelUsage("A");
  stalled.cancelUsage("B");
  const transfer = stalled.setUsage([
    { ticket: stalled.ticket(b.id, b.run)!, uses: { cpu: 1 } },
    { ticket: stalled.ticket(a.id, a.run)!, uses: { gpu: 1 } },
  ]);
  assert(transfer.result.ok); // net zero, despite already exceeding the new limit
  assert.deepEqual(stalled.query({ uses: "gpu" }), ["cpu", "external"]);
  s.settle(c);
  assert.equal(s.admit().result?.id, a.id);
  assert.equal(s.admit().result?.id, b.id);
  assert.deepEqual(s.usage().quotas, { cpu: { limit: 1, used: 1 }, gpu: { limit: 2, used: 1 } });
}

// Crediting the receiver first would round max + 2 down by one,
// making a full pool look as if it could satisfy the waiter.
{
  const max = Number.MAX_SAFE_INTEGER;
  const s = new State({ limits: { p: max } });
  s.edit({ add: [{ id: "from", uses: { p: max } }, { id: "to" }, { id: "waiter" }] });
  const from = s.select().result!, to = s.select().result!, waiter = s.select().result!;
  s.setResident(from, true);
  s.setResident(to, true);
  s.queueUsage(waiter, { p: 1 }, "one");
  assert(s.setUsage([{ ticket: to, uses: { p: 2 } }, { ticket: from, uses: { p: max - 2 } }]).delta);
  assert.deepEqual(reasons(s), { one: "external" });
}

// One GPU is free for C, but A needs both. Resuming B cannot break
// C -> A -> B -> C; cancelling B lets its original ticket finish.
{
  const s = new State({ limits: { cpu: 1, gpu: 2, io: 1 } });
  s.edit({ add: [
    { id: "A", uses: { cpu: 1 } }, { id: "B", uses: { gpu: 1 } }, { id: "C", uses: { io: 1 } },
  ] });
  const a = s.select().result!, b = s.select().result!, c = s.select().result!;
  s.queueUsage(a, { gpu: 2 }, "A");
  s.queueUsage(b, { io: 1 }, "B");
  assert.equal(s.pauseUsage("B").result?.status, "paused");
  assert.equal(s.queueUsage(c, { gpu: 1, cpu: 1 }, "C").result.status, "deadlock");
  s.cancelUsage("B");
  assert.equal(s.queueUsage(c, { gpu: 1, cpu: 1 }, "C").result.status, "pending");
  assert.deepEqual(s.stalledUsages(), []);
}

// Eliminating the first holder is not enough: after it finishes the two
// remaining holders would each need three more units, with only two free.
{
  const s = new State({ limits: { gpu: 4 } });
  s.edit({ add: ["a", "b", "c"].map(id => ({ id, uses: { gpu: 1 } })) });
  const a = s.select().result!;
  const b = s.select().result!;
  const c = s.select().result!;
  s.queueUsage(a, { gpu: 2 }, "A");
  s.queueUsage(b, { gpu: 4 }, "B");
  assert.equal(s.queueUsage(c, { gpu: 4 }, "C").result.status, "deadlock");
  assert.equal(s.pendingUsage(c.id), null);
  assert.equal(s.usage().quotas.gpu.used, 3);
  // With B still waiting, B and C each need the entire pool. With only
  // A waiting, A can finish and return its share to C.
  for (const [cancel, expected] of [["A", "deadlock"], ["B", "pending"]] as const) {
    const branch = s.fork();
    assert.equal(branch.cancelUsage(cancel).result?.status, "cancelled");
    assert.equal(branch.queueUsage(branch.ticket(c.id, c.run)!, { gpu: 4 }, "C").result.status, expected);
  }
  // One unit less opens exactly one completion chain: A frees C, then C frees B.
  assert.equal(s.queueUsage(c, { gpu: 3 }, "C").result.status, "pending");
  assert.deepEqual(s.stalledUsages(), []);
  assert.equal(s.admit().result?.id, "a");
  s.settle(a);
  assert.equal(s.admit().result?.id, "c");
  s.settle(c);
  assert.equal(s.admit().result?.id, "b");
}

// Even after an independent holder finishes, overcommitment is debt, not
// free capacity. A net reduction remains legal below the current holdings.
{
  const s = new State({ limits: { cpu: 1, gpu: 4 } });
  s.edit({ add: [
    { id: "a", uses: { cpu: 1 } },
    { id: "b", uses: { gpu: 3 } },
    { id: "external", uses: { gpu: 1 } },
  ] });
  const a = s.select().result!;
  const b = s.select().result!;
  s.select();
  s.setLimit("gpu", 1);
  s.queueUsage(a, { gpu: 1 }, "A");
  assert.equal(s.queueUsage(b, { cpu: 1, gpu: 2 }, "B").result.status, "deadlock");
  assert.deepEqual(s.get(b.id)!.task.uses, { gpu: 3 });
  s.setLimit("gpu", 0);
  assert.equal(s.queuedUsage("A")?.status, "exceeded");
  assert.equal(s.queueUsage(b, { gpu: 2 }, "reduce").result.status, "pending");
  assert.equal(s.admit().result?.id, "b");
  assert.equal(s.usage().quotas.gpu.used, 3);
  assert.equal(s.queueUsage(b, { gpu: 3 }, "increase").result.status, "exceeded");
}

function reasons(state: State) {
  return Object.fromEntries(state.stalledUsages().map(row => [row.requestId, row.reason]));
}

// A limit cut strands A and B. D holding an otherwise unused resource
// cannot turn D -> C -> A <-> B into a cycle involving C.
for (const extra of [false, true]) {
  const s = new State({ limits: { cpu: 1, gpu: 2, io: 1, spare: 1, disk: 1 } });
  s.edit({ add: [
    { id: "A", uses: { cpu: 1 } }, { id: "B", uses: { gpu: 1 } },
    { id: "C", uses: { io: 1 } }, { id: "D", uses: { spare: 1 } },
  ] });
  const a = s.select().result!, b = s.select().result!, c = s.select().result!, d = s.select().result!;
  s.queueUsage(a, { gpu: 1 }, "A");
  s.queueUsage(b, { cpu: 1 }, "B");
  s.setLimit("gpu", 1);
  s.queueUsage(d, extra ? { io: 1, cpu: 1 } : { io: 1 }, "D");
  const base = s.snapshot();
  // C -> D closes a second cycle even if D also waits for CPU from A.
  const rejected = s.queueUsage(c, { spare: 1 }, "C");
  assert.equal(rejected.result.status, "deadlock");
  assert.equal(rejected.delta, null);
  assert.deepEqual(s.snapshot(), base);
  function replay(state: State) {
    const before = state.snapshot();
    const history = deltaFor(before.revision, before.identity, {
      kind: "queued", requestId: "C", ...c, uses: { spare: 1 },
    }, false);
    return State.restore(before, [history]);
  }
  if (extra) {
    // Older v2 writers admitted this request. Ending A and B cannot
    // resolve it, and replay must not silently cancel either C or D.
    const old = replay(s);
    old.settle(old.ticket("A", a.run)!);
    old.settle(old.ticket("B", b.run)!);
    assert.equal(old.admit().delta, null);
    assert.deepEqual(reasons(old), { C: "deadlock", D: "deadlock" });
    // C does not depend on E. Returning C alone would unblock E, but
    // the old rejection rule only counted waiters with holdings.
    for (const holds of [false, true]) {
      const branch = s.fork();
      branch.add({ id: "E", uses: holds ? { disk: 1 } : {} });
      assert.equal(branch.queueUsage(branch.select().result!, { io: 1 }, "E").result.status, "pending");
      if (holds) assert.throws(() => replay(branch), /empty state transition/);
      else assert.equal(replay(branch).pendingUsage("C")?.status, "pending");
    }
  } else assert.throws(() => replay(s), /empty state transition/);
  const tail = s.queueUsage(c, { cpu: 1 }, "C");
  assert.equal(tail.result.status, "pending");
  const restored = State.restore(base, [tail.delta]);
  assert.deepEqual(reasons(restored), { A: "deadlock", B: "deadlock", C: "blocked", D: "blocked" });
}

// L waits for all four disk holders. Returning X's and L's units of p
// can satisfy C and Y. X also needs two more but cannot return its own;
// Z needs three. Both must wait for A, so neither closes a cycle with L.
for (const ownerFirst of [false, true]) {
  const s = new State({ limits: { p: 7, q: 2, t: 1, disk: 4 } });
  const c = { id: "C", uses: { disk: 1 }, target: { p: 2 } };
  const x = { id: "X", uses: { p: 1, disk: 1 }, target: { p: 3 } };
  const tasks = [
    { id: "A", uses: { p: 3, q: 1 }, target: { t: 1 } },
    { id: "D", uses: { t: 1 }, target: { q: 1 } },
    ...(ownerFirst ? [x, c] : [c, x]),
    { id: "Y", uses: { disk: 1 }, target: { p: 2 } },
    { id: "Z", uses: { disk: 1 }, target: { p: 3 } },
    { id: "L", uses: { p: 1 }, target: { disk: 4 } },
  ] as const;
  s.edit({ add: tasks.map(({ id, uses }) => ({ id, uses })) });
  for (const { id, target } of tasks) s.queueUsage(s.select().result!, target, id);
  s.setLimit("q", 1);
  s.setLimit("p", 5);
  assert.deepEqual(reasons(s), {
    A: "deadlock", D: "deadlock", C: "deadlock", X: "blocked", Y: "deadlock", Z: "blocked", L: "deadlock",
  }, `ownerFirst=${ownerFirst}`);
}

// Compare registration before and after the same cut. With 2+1 held at
// capacity 3, both block together at demand 1, only the 2 at 2, either at 3.
for (const [holdings, demand, closes] of [
  [[2, 1], 1, true], [[2, 1], 2, false], [[2, 1], 3, true],
  [[2, 2, 1], 2, false],
  [[2, 2, 1, 1], 3, true], // Returning 2+1 suffices, 2 alone does not.
  [[2, 2, 1, 1], 4, true], // Keeping 2+1 blocks D, 2 alone does not.
] as const) {
  const scenario = `holdings=${holdings}, demand=${demand}`;
  const capacity = holdings.reduce((sum: number, n) => sum + n, 0);
  const s = new State({ limits: { p: 2 * capacity, q: 1 } });
  const owners = holdings.map((p, i) => ({ id: String(i), uses: { p } }));
  s.edit({ add: [...owners, { id: "D", uses: { q: 1 } }] });
  const tickets = owners.map(() => s.select().result!);
  const d = s.select().result!;
  const last = tickets.pop()!;
  for (const ticket of tickets) s.queueUsage(ticket, { q: 1 }, ticket.id);
  s.queueUsage(d, { p: demand }, "D");
  const early = s.fork();
  early.queueUsage(early.ticket(last.id, last.run)!, { q: 1 }, "last");
  early.setLimit("p", capacity);
  const others = Object.fromEntries(tickets.map(ticket => [ticket.id, "deadlock"]));
  assert.deepEqual(reasons(early), { ...others, D: "deadlock", last: closes ? "deadlock" : "blocked" }, scenario);
  s.setLimit("p", capacity);
  assert.equal(s.queueUsage(last, { q: 1 }, "last").result.status, closes ? "deadlock" : "pending", scenario);
}
