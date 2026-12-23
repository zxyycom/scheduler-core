import assert from "node:assert/strict";
import { State, type Delta, type Ticket, type Uses } from "../src/state.ts";
import { checkpoint, deltaFor } from "../src/delta.ts";

function start(state: State, id: string, uses: Uses = {}) {
  state.add({ id, uses });
  const ticket = state.select().result;
  assert(ticket && ticket.id === id);
  return ticket;
}

const initial = (id: string) => ({ kind: "start" as const, id });
const usage = (ticket: Ticket, requestId: string) => ({ kind: "usage" as const, ...ticket, requestId });
const order = (state: State) => state.admissionQueue().entries.map(row => row.id);

// A zero priority is still a legacy declaration. Check both write paths
// and change only the version of otherwise valid persisted data.
{
  const s = new State();
  const old = { id: "publish", priority: 0 };
  const base = s.snapshot();
  assert.throws(() => s.add(old), /priority/);
  const { delta } = s.add({ id: old.id });
  assert.throws(() => s.edit({ update: [old] }), /priority/);
  assert.throws(() => State.restore({ ...base, version: 1 }), /snapshot\.version/);
  assert.throws(() => State.restore(base, [{ ...delta, version: 1 }]), /version/);
}

// Both forward edges constrain the order, even across a gate and a pause.
// Moves and edits must be checked together, against the final graph.
{
  const s = new State();
  s.add({ id: "free" });
  const base = s.snapshot();
  const add = s.edit({ add: [
    { id: "observer", observes: ["publish"] }, { id: "publish", dependsOn: ["prepare"] },
    { id: "prepare", requires: ["gate"] },
  ] });
  const pause = s.pause(["observer"]);
  const { entries, revision } = s.admissionQueue();
  assert.deepEqual(entries.map(row => [row.id, row.reasons.map(r => r.kind).sort()]), [
    ["free", []], ["prepare", ["condition"]], ["publish", ["dependsOn"]], ["observer", ["observes", "status"]],
  ]);
  const saved = s.snapshot();
  const move = [{ target: initial("publish"), before: initial("prepare") }];
  assert.throws(() => s.edit({ revision, move }), /must follow/);
  assert.throws(() => s.edit({ revision, move: [
    { target: initial("observer"), before: initial("publish") },
  ] }), /must follow/);
  // The second step repairs the first one's temporary inversion.
  const repair = { target: initial("prepare"), before: initial("publish") };
  assert.equal(s.edit({ revision, move: [...move, repair] }).delta, null);
  assert.throws(() => s.edit({ revision, move: [repair, repair] }), /Conflicting move/);
  assert.throws(() => s.edit({ revision, move, update: [{ id: "prepare", observes: ["publish"] }] }), /cycle/);
  assert.throws(() => s.edit({ revision, remove: ["free"], move: [
    { target: initial("prepare"), after: initial("free") },
  ] }), /Not in admission/);
  const edit = { revision, move, update: [
    { id: "publish", dependsOn: [] }, { id: "prepare", observes: ["publish"] },
  ] };
  assert.throws(() => s.edit({ ...edit, revision: revision - 1 }), /revision/);
  const change = s.edit(edit, { preview: true });
  const stale = s.admit({ preview: true });
  assert(change && stale);
  assert.deepEqual(s.snapshot(), saved);
  const commit = s.apply(change);
  assert.equal(s.revision, revision + 1);
  assert.throws(() => s.apply(change), /unused preview/);
  assert.throws(() => s.apply(stale), /unused preview/);
  assert.deepEqual(order(s), ["free", "publish", "prepare", "observer"]);
  const addAt = s.edit({ remove: ["free"], add: [{ id: "new" }], revision: s.revision, move: [
    { target: initial("new"), after: initial("prepare") },
  ] });
  const copy = State.restore(base, [add, pause, commit, addAt].map(step => step.delta));
  assert.deepEqual(copy.snapshot(), s.snapshot());
  assert.deepEqual(order(copy), ["publish", "prepare", "new", "observer"]);
  const bad = copy.snapshot();
  bad.admission.reverse();
  assert.throws(() => State.restore(checkpoint(bad, bad.revision, bad.identity)), /must follow/);
  assert.equal(copy.admit().result?.id, "publish");
  assert.equal(copy.admit().result?.id, "new"); // gated head allows backfill
  assert.equal(copy.admit().result, null);
}

// Only an explicit policy can skip an eligible start. Replay the same
// selection with and without that fact, using a valid delta in both cases.
{
  const s = new State();
  s.edit({ add: [{ id: "first" }, { id: "second" }] });
  const base = s.snapshot();
  const { result, delta } = s.select(ids => ids.at(-1) ?? null);
  assert(result && result.id === "second");
  assert.deepEqual(State.restore(base, [delta]).snapshot(), s.snapshot());
  const forged = deltaFor(base.revision, base.identity, { kind: "running", ...result }, false);
  assert.throws(() => State.restore(base, [forged]), /admission order/);

  // With no explicit move, adding an edge repairs the order automatically.
  const graph = State.restore(base);
  graph.edit({ update: [{ id: "first", dependsOn: ["second"] }] });
  assert.deepEqual(order(graph), ["second", "first"]);
}

// A new application needs both the original execution and its own number.
// A cancelled application cannot be used as an anchor once its owner requeues.
{
  const s = new State({ limits: { gpu: 2 } });
  const ticket = start(s, "worker", { gpu: 1 });
  const other = start(s, "other");
  s.add({ id: "job", uses: { gpu: 1 } });
  assert.equal(s.setUsage(other, { gpu: 1 }).result.ok, false);
  const base = s.snapshot();
  const first = s.queueUsage(ticket, { gpu: 2 }, { requestId: "one", before: initial("job"), revision: s.revision });
  assert.deepEqual(order(s), ["worker", "job"]);
  const cancel = s.cancelUsage("one");
  const next = s.queueUsage(ticket, { gpu: 2 }, "two");
  const saved = s.snapshot();
  assert.deepEqual(order(s), ["job", "worker"]);
  for (const target of [usage(ticket, "one"), { ...usage(ticket, "two"), run: other.run }, initial("worker")]) {
    assert.throws(() => s.edit({ revision: s.revision, move: [{ target, before: initial("job") }] }), /Invalid admission/);
  }
  assert.throws(() => s.queueUsage(other, { gpu: 1 }, {
    requestId: "third", revision: s.revision, before: usage(ticket, "one"),
  }), /Invalid admission/);
  assert.deepEqual(s.snapshot(), saved);
  const paused = s.pauseUsage("two");
  const moved = s.edit({ revision: s.revision, move: [{ target: usage(ticket, "two"), before: initial("job") }] });
  assert.deepEqual(s.admissionQueue().entries[0], {
    ...usage(ticket, "two"), status: "paused", reasons: [{ kind: "status", status: "paused" }],
  });
  assert.equal(s.ticket(ticket.id, ticket.run), ticket);
  assert.equal(s.usage().quotas.gpu.used, 1);
  const copy = State.restore(base, [first, cancel, next, paused, moved].map(step => step.delta));
  assert.deepEqual(copy.snapshot(), s.snapshot());
  const job = copy.admit().result;
  assert(job && job.id === "job");
  assert.partialDeepStrictEqual(copy.admissionQueue().entries[0].reasons, [{
    kind: "quota", name: "gpu", amount: 1, used: 2, limit: 2,
  }]);
  copy.resumeUsage("two");
  assert.equal(copy.admit().result, null);
  assert.equal(copy.settle(job).result, true);
  assert.equal(copy.admit().result?.run, ticket.run);
  const recovered = State.restore(copy.snapshot());
  const original = recovered.ticket(ticket.id, ticket.run);
  assert(original);
  assert.equal(recovered.settle(original).result, true);
  assert.equal(recovered.settle(original).result, false);
  assert.equal(recovered.usage().quotas.gpu.used, 0);
  saved.admission[1] = usage(ticket, "one");
  assert.throws(() => State.restore(checkpoint(saved, saved.revision, saved.identity)), /Invalid admission/);
}

// Reconnecting a ticket is not the same as receiving its usage result.
// Protect only an affordable positive difference; do not grant it early.
{
  const s = new State({ limits: { gpu: 3, cpu: 1 } });
  const owner = start(s, "owner", { gpu: 1 });
  const spare = start(s, "spare");
  const immediate = start(s, "immediate");
  s.queueUsage(owner, { gpu: 2 }, "returning");
  s.add({ id: "large", uses: { gpu: 2 } });
  s.queueUsage(spare, { gpu: 1 }, "small");
  s.add({ id: "independent", uses: { cpu: 1 } });
  const deferred = ["returning"];
  const saved = s.snapshot();
  const { entries } = s.admissionQueue(deferred);
  assert.deepEqual(entries.map(row => [row.id, row.reasons.map(r => r.kind)]), [
    ["owner", ["delivery"]], ["large", ["quota"]], ["spare", []], ["independent", []],
  ]);
  assert.deepEqual(entries[1].reasons[0], { kind: "quota", name: "gpu", amount: 2, used: 1, limit: 3, queued: 1 });
  const preview = s.admit({ preview: true }, deferred);
  assert(preview);
  assert.deepEqual(s.snapshot(), saved);
  assert.partialDeepStrictEqual(s.admit({ preview: true })?.change, { kind: "granted", requestId: "returning" });
  const small = s.apply(preview);
  assert.equal(small.result?.id, "spare");
  const cpu = s.admit(undefined, deferred);
  assert.equal(cpu.result?.id, "independent");
  assert.equal(s.admit(undefined, deferred).delta, null);
  assert.equal(s.pendingUsage(owner.id)?.status, "pending");
  assert.equal(s.usage().quotas.gpu.used, 2);
  assert.equal(s.setUsage(immediate, { gpu: 1 }).result.ok, false);
  const restored = State.restore(saved, [small.delta, cpu.delta]);
  assert.deepEqual(restored.snapshot(), s.snapshot());
  assert.equal(restored.admit().result?.run, owner.run);
  assert.equal(restored.usage().quotas.gpu.used, 3);
  const paused = State.restore(saved);
  paused.pauseUsage("returning");
  assert.deepEqual(paused.admissionQueue(deferred).entries[1].reasons, []);
  assert.equal(paused.admit(undefined, deferred).result?.id, "large");
  assert.equal(s.cancelUsage("returning").result?.status, "cancelled");
  assert.throws(() => s.admit(undefined, deferred), /Invalid deferred/);
  assert.equal(s.usage().quotas.gpu.used, 2);
  s.settle(spare);
  assert.equal(s.admit().result?.id, "large");
}

// A caller using only legacy entry points cannot steal a ready replacement.
// Other pools, reductions and genuinely spare units remain immediately usable.
{
  const s = new State({ limits: { gpu: 2, cpu: 1 } });
  const a = start(s, "a");
  const b = start(s, "b");
  s.queueUsage(a, { gpu: 1 }, "A");
  assert.equal(s.select().result, null);
  assert.equal(s.setUsage(b, { gpu: 2 }, { preview: true }), null);
  assert(s.setUsage(b, { gpu: 1, cpu: 1 }).result.ok);
  const denied = s.setUsage([{ ticket: b, uses: { gpu: 2 } }]);
  assert(!denied.result.ok && denied.result.reasons[0].queued === 1);
  assert.equal(denied.delta, null);
  assert.deepEqual(s.get("b")!.task.uses, { gpu: 1, cpu: 1 });
  const before = s.admissionChecks;
  assert(!s.setUsage(b, { gpu: 2 }).result.ok);
  assert.equal(s.admissionChecks, before);
  assert(s.setUsage(b, {}).result.ok);
  assert(s.setUsage(b, { cpu: 1 }).result.ok);
  assert.equal(s.admit().result?.id, "a");
}

// One claim denies +2, but both claims are needed to deny +1. An unrelated
// commit neither invalidates the old evidence nor makes it safe to reuse.
{
  const s = new State({ limits: { gpu: 2, cpu: 1, disk: 1 } });
  const a = start(s, "A", { disk: 1 });
  const d = start(s, "D");
  const b = start(s, "B");
  s.queueUsage(a, { gpu: 1, disk: 1 }, "first");
  const base = s.snapshot();
  assert.throws(() => Reflect.apply(s.setUsageWithRetry, s, [b, { gpu: 1 }, { preview: true }]), TypeError);
  const { retry } = s.setUsageWithRetry(b, { gpu: 2 });
  assert(retry?.length === 1 && Object.isFrozen(retry) && Object.isFrozen(retry[0]));
  assert.deepEqual(s.snapshot(), base);
  const disk = s.setLimit("disk", 2).delta!;
  assert(![...s.usageRetryChanges(disk, [])].some(key => retry.flat().includes(key)));
  s.queueUsage(d, { gpu: 1, cpu: 1 }, "second");
  // A plain attempt caches only the amounts. The next attempt must still
  // supply usable keys for the same denial, not just a frozen empty list.
  const plain = s.setUsage(b, { gpu: 1, cpu: 1 });
  const { retry: both, ...attempt } = s.setUsageWithRetry(b, { gpu: 1, cpu: 1 });
  assert.deepEqual(attempt, plain);
  const checked = s.admissionChecks;
  const gpu = s.setUsageWithRetry(b, { gpu: 1 }).retry;
  const cpu = s.setUsageWithRetry(b, { cpu: 1 }).retry;
  assert(gpu && cpu && (both === gpu || both === cpu)); // Either pool explains the denial.
  assert.equal(s.setUsageWithRetry(b, { gpu: 2 }).retry, gpu);
  assert(gpu.length === 2 && cpu.length === 1 && gpu.includes(cpu[0]));
  assert(gpu.includes(retry[0])); // A's keys survive the edits, not the old single-contributor proof.
  assert.equal(s.admissionChecks, checked);
  const cancel = s.cancelUsage("second", { preview: true })!;
  assert.deepEqual([...s.usageRetryChanges(cancel, [])], []);
  const changes = [...s.usageRetryChanges(s.apply(cancel).delta!, [])];
  assert(changes.some(key => cpu[0].includes(key))); // D contributes to both CPU and GPU.
  assert(!changes.some(key => retry.flat().includes(key)));
  assert(!s.setUsage(b, { gpu: 2 }).result.ok);
  assert(s.setUsageWithRetry(b, { gpu: 1 }).result.ok);
  // CPU is occupied, not over the limit. Removing A's GPU claim alone cannot help.
  assert(s.setUsage(d, { cpu: 1 }).result.ok);
  const mixed = s.setUsageWithRetry(b, { gpu: 2, cpu: 1 });
  assert(!mixed.result.ok && mixed.retry === undefined);
  assert.deepEqual(mixed.result.reasons.map(r => [r.name, r.queued]).sort(), [["cpu", undefined], ["gpu", 1]]);
}

// Editing constraints in place keeps a ready slot, not its old dependency keys.
{
  const s = new State({ limits: { gpu: 1, cpu: 1, disk: 1 }, conditions: { old: true, next: true } });
  const worker = start(s, "worker");
  s.add({ id: "job", uses: { gpu: 1, cpu: 1 }, requires: ["old"] });
  const before = s.setUsageWithRetry(worker, { gpu: 1 }).retry!;
  const edit = s.edit({ update: [{ id: "job", uses: { gpu: 1, disk: 1 }, requires: ["next"] }] });
  const after = s.setUsageWithRetry(worker, { gpu: 1 }).retry!;
  function hits(delta: Delta) {
    const changes = [...s.usageRetryChanges(delta, [])];
    return [before, after].map(proof => changes.some(key => proof[0].includes(key)));
  }
  assert.deepEqual(hits(edit.delta!), [true, true]);
  assert.deepEqual(hits(s.setCondition("old", false).delta!), [true, false]);
  assert.deepEqual(hits(s.setLimit("cpu", 0).delta!), [true, false]);
  assert(!s.setUsage(worker, { gpu: 1 }).result.ok);
  assert.deepEqual(hits(s.setCondition("next", false).delta!), [false, true]);
  assert.deepEqual(hits(s.setLimit("disk", 0).delta!), [false, true]);
  assert(s.setUsage(worker, { gpu: 1 }).result.ok);
}

// Every edit makes the initial contender ineligible without returning any
// GPU. Waiters must not need to inspect the contender or probe the queue.
{
  const s = new State({ limits: { gpu: 1, cpu: 1 }, conditions: { gate: true } });
  const worker = start(s, "worker");
  s.edit({ add: [
    { id: "job", uses: { gpu: 1, cpu: 1 }, requires: ["gate"], mutex: ["writer"] },
    { id: "lock", mutex: ["writer"] }, { id: "busy", uses: { cpu: 1 } },
  ] });
  const cases: [(x: State) => Delta | null, string[]][] = [
    [x => x.setCondition("gate", false).delta, []],
    [x => x.select(() => "lock").delta, []],
    [x => x.select(() => "busy").delta, ["cpu"]],
    [x => x.edit({ update: [{ id: "job", dependsOn: ["lock"] }] }).delta, []],
    [x => x.edit({ remove: ["job"] }).delta, []],
  ];
  for (const [edit, pools] of cases) {
    const x = s.fork();
    const ticket = x.ticket(worker.id, worker.run)!;
    const { result, retry } = x.setUsageWithRetry(ticket, { gpu: 1 });
    assert(!result.ok && retry);
    const delta = edit(x)!;
    assert([...x.usageRetryChanges(delta, pools)].some(key => retry.flat().includes(key)), JSON.stringify(delta.change));
    assert(x.setUsage(ticket, { gpu: 1 }).result.ok);
  }
}

// Lowering a limit retires affected initial and dynamic requests together,
// propagates failure only through dependencies, and does not revive on growth.
{
  const s = new State({ limits: { gpu: 1 } });
  const ticket = start(s, "running");
  s.edit({ add: [
    { id: "initial", uses: { gpu: 1 } }, { id: "paused", uses: { gpu: 1 } },
    { id: "dependent", dependsOn: ["initial"] }, { id: "observer", observes: ["initial"] },
  ] });
  s.pause(["paused"]);
  s.queueUsage(ticket, { gpu: 1 }, "dynamic");
  const base = s.snapshot();
  const preview = s.setLimit("gpu", 0, { preview: true });
  assert(preview?.change.kind === "limit");
  assert.deepEqual(preview.change.initialExceeded, ["initial", "paused"]);
  assert.equal(s.get("initial")!.status, "pending");
  const cut = s.apply(preview);
  const copy = State.restore(base, [cut.delta]);
  assert.deepEqual(copy.snapshot(), s.snapshot());
  assert.equal(copy.queuedUsage("dynamic")?.status, "exceeded");
  assert.deepEqual(copy.query({ status: "stopped" }), ["initial", "paused"]);
  assert.equal(copy.get("dependent")!.status, "blocked");
  copy.setLimit("gpu", 1);
  assert.equal(copy.admit().result?.id, "observer");
  assert.equal(copy.admit().result, null);
}

// Legacy select can still wait for expansion. A unified caller can instead
// expire over-limit declarations, while JR owns migration in host mode.
{
  const s = new State({ limits: { gpu: 0 } });
  const job = { id: "legacy", uses: { gpu: 1 } };
  s.add(job);
  const old = s.snapshot();
  assert.equal(s.admit().delta?.change.kind, "initialExceeded");
  s.setLimit("gpu", 1);
  assert.equal(s.admit().result, null);
  const strict = new State({ limits: { gpu: 0 } }, "strict");
  assert.throws(() => strict.add(job), /exceeded/);
  strict.setLimit("gpu", 1);
  strict.add(job);
  const beforeCut = strict.snapshot();
  const cut = strict.setLimit("gpu", 0);
  assert.equal(State.restore(beforeCut, [cut.delta]).get("legacy")!.status, "stopped");
  const legacy = State.restore(old);
  legacy.setLimit("gpu", 1);
  assert.equal(State.restore(legacy.snapshot()).admit().delta?.change.kind, "initialExceeded");
  assert.equal(legacy.select().result?.id, "legacy");
  const host = State.restore(old, [], "host");
  assert.equal(host.admit({ preview: true }), null);
  host.setLimit("gpu", 1);
  assert.equal(host.admit({ preview: true })?.change.kind, "running");
  const ticket = host.admit().result!;
  host.queueUsage(ticket, {}, "release");
  host.add({ ...job, id: "waiting" });
  host.setLimit("gpu", 0);
  assert.equal(host.get("waiting")!.status, "pending");
  assert.equal(host.admit({ preview: true })?.change.kind, "granted");
}

// Matching hashes alone cannot prove that a selection was permitted or that
// a recorded grant actually replaced the holdings.
{
  const s = new State({ limits: { gpu: 1 } });
  const a = start(s, "a");
  const b = start(s, "b");
  const uses = { gpu: 1 };
  s.queueUsage(a, uses, "A");
  const forged = s.snapshot();
  const row = forged.queue!.requests[0];
  row.request = { ...row.request, status: "granted" };
  assert.throws(() => State.restore(checkpoint(forged, forged.revision, forged.identity)), /Invalid usage request/);
  s.queueUsage(b, uses, "B");
  const base = s.snapshot();
  const skip = deltaFor(base.revision, base.identity, { kind: "granted", requestId: "B", ...b, uses }, false);
  assert.throws(() => State.restore(base, [skip]), /first eligible/);
  const grant = s.admit();
  const badUsage = s.snapshot();
  badUsage.tasks[0].task = { ...badUsage.tasks[0].task, uses: {} };
  assert.throws(() => State.restore(checkpoint(badUsage, badUsage.revision, badUsage.identity)), /ticket usage/);
  const returned = s.setUsage(a, {});
  const cancelled = s.recordCancellation(a, { gpu: 2 }, "early");
  assert.equal(cancelled.result.status, "cancelled");
  const replay = State.restore(base, [grant.delta, returned.delta, cancelled.delta]);
  assert.deepEqual(replay.snapshot(), s.snapshot());
  const copy = State.restore(replay.snapshot());
  assert.equal(copy.cancelUsage("A").result?.status, "granted");
  assert.equal(copy.cancelUsage("early").result?.status, "cancelled");
  assert.equal(copy.usage().quotas.gpu.used, 0);
}

// Initial and replacement requests compete in registration order, not the
// order in which the owner tickets were originally issued.
{
  const s = new State({ limits: { gpu: 1, cpu: 1 } });
  const a = start(s, "a", { cpu: 1 });
  const b = start(s, "b");
  const fast = start(s, "fast");
  const uses = { gpu: 1 };
  s.add({ id: "first", uses });
  s.queueUsage(b, uses, "B");
  s.queueUsage(a, uses, "A");
  s.add({ id: "last", uses });
  s.queueUsage(fast, uses, "F");
  assert.deepEqual(order(s), ["first", "b", "a", "last", "fast"]);
  s.edit({ revision: s.revision, move: [{ target: usage(fast, "F"), before: initial("first") }] });
  s.pauseUsage("B");
  const snapshot = s.snapshot();
  const restored = State.restore(JSON.parse(JSON.stringify(snapshot)));
  for (const state of [restored, s.fork()]) {
    state.resumeUsage("B");
    assert.deepEqual(state.eligible(), []);
    assert.equal(state.select().result, null); // legacy selection cannot jump the dynamic head
    for (const [id, requestId, run] of [
      ["fast", "F", fast.run], ["first"], ["b", "B", b.run], ["a", "A", a.run], ["last"],
    ] as const) {
      const head = state.admit({ preview: true });
      assert(head && (head.change.kind === "running" || head.change.kind === "granted"));
      assert.equal(head.change.kind, requestId ? "granted" : "running");
      assert.equal(head.change.id, id);
      assert.equal(state.usage().quotas.gpu.used, 0);
      assert.equal(state.usage().quotas.cpu.used, id === "last" ? 0 : 1);
      const grant = state.apply(head).result;
      assert(grant);
      if (requestId) {
        assert("requestId" in grant);
        assert.equal(grant.requestId, requestId);
        assert.equal(grant.run, run);
        assert.equal(grant.status, "granted");
        assert.deepEqual(state.cancelUsage(requestId), { result: grant, delta: null });
      } else assert(!("requestId" in grant));
      assert.deepEqual(state.get(id)!.task.uses, uses);
      assert.equal(state.admit().result, null);
      assert.equal(state.settle(state.ticket(id, grant.run)!).result, true);
    }
    assert.equal(state.pendingUsageCount, 0);
  }
  assert.equal(s.pendingUsage("b")?.status, "paused");
}

// Pausing survives both expansion and recovery. Even a no-op replacement
// must produce a durable grant, not a second chance to spend the request.
{
  const s = new State({ limits: { gpu: 1 } });
  const a = start(s, "a", { gpu: 1 });
  s.queueUsage(a, { gpu: 1 }, "same");
  s.pauseUsage("same");
  s.setLimit("gpu", 2);
  const paused = State.restore(s.snapshot());
  assert.equal(paused.admit().result, null);
  paused.resumeUsage("same");
  assert.equal(paused.admit().delta?.change.kind, "granted");
  assert.equal(paused.usage().quotas.gpu.used, 1);
  assert.equal(paused.admit().result, null);
  assert.equal(State.restore(paused.snapshot()).cancelUsage("same").result?.status, "granted");
}

// An affordable partial balance is not reserved for a large request. The
// host drains admissions first as soon as the full amount becomes available.
{
  const s = new State({ limits: { gpu: 2 } });
  const holder = start(s, "holder", { gpu: 1 });
  const large = start(s, "large");
  const spare = start(s, "spare");
  s.queueUsage(large, { gpu: 2 }, "large");
  assert.equal(s.admit().result, null);
  assert(s.setUsage(spare, { gpu: 1 }).result.ok);
  s.settle(holder);
  assert.equal(s.admit().result, null);
  s.setUsage(spare, {});
  assert.equal(s.admit().result?.id, "large");
  assert.equal(s.setUsage(spare, { gpu: 1 }).result.ok, false);
}

// Cancellation wins against an uncommitted grant. A stale timer/event for
// that request cannot cancel its successor or stop the running business.
{
  const s = new State({ limits: { gpu: 3, local: 1 } });
  const a = start(s, "a", { gpu: 1 });
  const b = start(s, "b", { gpu: 1 });
  assert.throws(() => s.queueUsage({ ...a }, {}, "bad"), /original running ticket/);
  assert.throws(() => s.queueUsage(a, { missing: 1 }, "bad"), /Unknown quota/);
  assert.equal(s.queueUsage(a, { local: 2 }, "bad").result.status, "exceeded");
  assert.equal(s.queuedUsage("bad"), null);
  const base = s.snapshot();
  const queue = s.queueUsage(a, { local: 1 }, "first");
  assert.throws(() => s.queueUsage(a, {}, "other"), /Already waiting/);
  assert.throws(() => s.setUsage(a, {}), /Cancel/);
  const stale = s.admit({ preview: true })!;
  const cancel = s.cancelUsage("first");
  assert.throws(() => s.apply(stale), /unused preview/);
  const next = s.queueUsage(a, { gpu: 3 }, "next");
  assert.equal(s.cancelUsage("first").result?.status, "cancelled");
  assert.equal(s.admit().result, null);
  const pause = s.pauseUsage("next");
  const other = s.queueUsage(b, { local: 1, gpu: 1 }, "other");
  assert.deepEqual(s.pendingUsageIds("gpu"), ["a"]);
  const cut = s.setLimit("gpu", 2);
  assert(cut.delta?.change.kind === "limit");
  assert.deepEqual(cut.delta.change.exceeded, ["next"]); // target 3, not the difference 2
  assert.equal(s.resumeUsage("next").result?.status, "exceeded");
  const zero = s.setLimit("gpu", 0);
  const grant = s.admit();
  assert.equal(grant.result?.id, "b");
  assert.deepEqual(s.get("a")!.task.uses, { gpu: 1 });
  assert.equal(s.usage().quotas.gpu.used, 2);
  const deltas = [queue, cancel, next, pause, other, cut, zero, grant].map(x => x.delta);
  const replay = State.restore(base, JSON.parse(JSON.stringify(deltas)));
  assert.deepEqual(replay.snapshot(), s.snapshot());
  const ticket = replay.ticket(a.id, a.run)!;
  replay.setLimit("gpu", 4);
  assert.equal(replay.admit().result, null);
  replay.queueUsage(ticket, { gpu: 2 }, "closing");
  replay.settle(ticket);
  assert.equal(replay.cancelUsage("closing").result?.status, "cancelled");
  replay.cleanup(["a"]);
  assert.equal(replay.queuedUsage("closing"), null);
  const cleaned = State.restore(replay.snapshot());
  assert.throws(() => cleaned.queueUsage(cleaned.ticket(b.id, b.run)!, {}, "closing"), /Duplicate/);
}

// Zero occupancy is not enough. Only a's terminal declaration mentions shared;
// only usage history mentions local, including a cancelled request from b.
{
  const s = new State({ limits: { local: 1, shared: 2, unused: 0 } });
  const a = start(s, "a", { shared: 1 });
  const b = start(s, "b");
  s.recordCancellation(a, { local: 1 }, "early");
  s.queueUsage(b, { local: 1 }, "wait");
  s.settle(a);
  const target = { ids: ["a"], limits: ["unused", "local"] };
  assert.throws(() => s.cleanup(target), /usage history/);
  s.cancelUsage("wait");
  s.settle(b);
  const base = s.snapshot();
  const invalid = deltaFor(base.revision, base.identity, { kind: "retired", ...target }, false);
  assert.throws(() => State.restore(base, [invalid]), /usage history/);
  assert.throws(() => s.cleanup(target), /usage history/);
  assert.throws(() => s.cleanup({ ids: ["b"], limits: ["shared"] }), /task a/);
  assert.throws(() => s.cleanup({ ids: ["b"], limits: ["unused", "unused"] }), /duplicate quota/);
  assert.throws(() => s.cleanup({ ids: ["b"], limits: ["missing"] }), /unknown quota/);
  assert.deepEqual(s.snapshot(), base);

  const first = s.cleanup(["b"]);
  assert.deepEqual(first.delta?.change, { kind: "retired", ids: ["b"] });
  const before = s.snapshot();
  const preview = s.cleanup(target, { preview: true });
  assert(preview);
  assert.deepEqual(preview.change, { kind: "retired", ...target });
  assert.deepEqual(s.snapshot(), before);
  const last = s.apply(preview);
  assert.deepEqual(last.result, ["a"]);
  assert.deepEqual(s.usage().quotas, { shared: { limit: 2, used: 0 } });
  const again = s.setLimit("local", 3);
  const copy = State.restore(base, JSON.parse(JSON.stringify([first.delta, last.delta, again.delta])));
  assert.deepEqual(copy.snapshot(), s.snapshot());
  assert.equal(copy.usage().quotas.local.limit, 3);
  assert.throws(() => copy.add({ id: "a" }), /Duplicate/);
  const next = start(copy, "next", { shared: 1 });
  assert.throws(() => copy.queueUsage(next, {}, "early"), /Duplicate/);
  assert.deepEqual(copy.cleanup({ ids: [], limits: ["local"] }).result, []);
  assert.throws(() => copy.setUsage(next, { local: 1 }), /Unknown quota/);

  // A no-increase grant still references its full target after a later release.
  copy.queueUsage(next, { shared: 1 }, "same");
  assert.equal(copy.admit().delta?.change.kind, "granted");
  assert(copy.setUsage(next, {}).result.ok);
  assert.throws(() => copy.cleanup({ ids: [], limits: ["shared"] }), /usage history/);
}

// A release and a cancellation can arrive before the next selection.
// Only affordable amounts wake, but position still decides who wins.
{
  const s = new State({ limits: { gpu: 3 } });
  const owner = start(s, "owner", { gpu: 3 });
  const worker = start(s, "worker");
  s.edit({ add: [{ id: "large", uses: { gpu: 3 } }, { id: "medium", uses: { gpu: 2 } }] });
  s.queueUsage(worker, { gpu: 1 }, "drop");
  assert.equal(s.admit().delta, null);
  const parked = s.admissionChecks;
  assert(s.setUsage(owner, { gpu: 2 }).result.ok);
  assert.equal(s.cancelUsage("drop").result?.status, "cancelled");
  assert.equal(s.admit().delta, null);
  assert.equal(s.admissionChecks, parked, "nothing else fits one unit");

  s.queueUsage(worker, { gpu: 2 }, "join");
  assert.equal(s.admit().delta, null);
  s.edit({ revision: s.revision, move: [{ target: usage(worker, "join"), before: initial("medium") }] });
  assert(s.setUsage(owner, { gpu: 1 }).result.ok);
  const before = s.admissionChecks;
  assert.equal(s.admit(undefined, ["join"]).delta, null);
  assert(s.admissionChecks - before <= 2, "only the two-unit requests may fit");
  assert.partialDeepStrictEqual(s.admit().result, { ...worker, requestId: "join", status: "granted" });
  assert.equal(s.usage().quotas.gpu.used, 3);
  assert.equal(s.admit().delta, null);
  s.settle(worker);
  s.settle(owner);
  for (const id of ["large", "medium"]) {
    const ticket = s.admit().result;
    assert(ticket && ticket.id === id);
    s.settle(ticket);
  }
  assert.equal(s.usage().quotas.gpu.used, 0);
}

// Model the same release schedule with notify-all retries and one explicit
// registration per ticket. The initial holder blocks every first attempt.
function compete(size: number, mode: "retry" | "queued" | "reverse") {
  const s = new State({ limits: { gpu: 1 } });
  const gpu = { gpu: 1 };
  let holder = start(s, "holder", gpu);
  const tickets: Ticket[] = Array.from({ length: size }, (_, i) => start(s, String(i)));
  const before = s.admissionChecks;
  let attempts = 0;
  const winners: string[] = [];
  if (mode !== "retry") {
    for (const ticket of tickets) {
      attempts++;
      s.queueUsage(ticket, gpu, ticket.id);
    }
    assert.equal(s.pendingUsageCount, size);
    assert.equal(s.admit().result, null);
    if (mode === "reverse") {
      // All contenders have been parked on the same exhausted pool.
      const revision = s.revision;
      const refs = tickets.map(t => usage(t, t.id));
      s.edit({ revision, move: refs.slice(1).map((target, i) => ({ target, before: refs[i] })) });
      assert.equal(s.revision, revision + 1);
      tickets.reverse();
    }
  } else {
    for (const ticket of tickets) {
      attempts++;
      assert.equal(s.setUsage(ticket, gpu).result.ok, false);
    }
  }
  for (let i = 0; i < size; i++) {
    s.settle(holder);
    if (mode !== "retry") {
      const next = s.admit().result;
      assert(next && "requestId" in next);
      winners.push(next.id);
      holder = tickets[i];
      assert.equal(next.run, holder.run);
      assert.equal(s.admit().result, null);
    } else {
      for (let j = i; j < size; j++) {
        const ticket = tickets[j];
        attempts++;
        if (!s.setUsage(ticket, gpu).result.ok) continue;
        holder = ticket;
        winners.push(ticket.id);
      }
    }
    assert.equal(s.usage().quotas.gpu.used, 1);
  }
  s.settle(holder);
  assert.equal(s.usage().quotas.gpu.used, 0);
  assert.deepEqual(winners, tickets.map(t => t.id));
  return { attempts, retries: attempts - size, checks: s.admissionChecks - before, grants: winners.length };
}

for (const size of [32, 128]) {
  const retry = compete(size, "retry");
  const queued = compete(size, "queued");
  const reverse = compete(size, "reverse");
  for (const { checks } of [queued, reverse]) {
    assert(checks >= size && checks <= 4 * size, "count grants without re-probing every waiter");
  }
  console.log({ size, retry, queued, reverse });
}
