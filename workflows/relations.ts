import assert from "node:assert/strict";
import { test } from "node:test";
import { Relations } from "../src/relations.ts";
import { State } from "../src/state.ts";

test("位置等待不改变队序；确认 main 后即解除，不等它的观察者也不清手动暂停", () => {
  const graph = new Relations();
  graph.edit({ add: [{ id: "old" }, { id: "main" }, { id: "report", observes: ["main"] }] });
  const state = new State({ conditions: { gate: false } });
  state.edit({ add: [{ id: "old" }, { id: "main", requires: ["gate"] }] });
  const waiting = { id: "old", source: "insert", until: "main" };
  const manual = { id: "old", source: "manual" };
  const planned = graph.preview({ holds: [waiting] });
  assert.equal(graph.allowed("old"), true);
  assert.equal(graph.allowed("old", planned), false);
  const { changed } = graph.apply(planned);
  assert.throws(() => graph.apply(planned), /preview/);
  state.control({ pause: changed });
  assert.deepEqual(state.admissionQueue().entries.map(row => row.id), ["old", "main"]);
  assert.equal(state.select().result, null);
  const before = graph.revision;
  assert.deepEqual(graph.edit({ holds: [manual] }).changed, []);
  assert.equal(graph.revision, before + 1);
  assert.equal(graph.edit({ holds: [manual] }).revision, before + 1);

  const restored = Relations.restore(JSON.parse(JSON.stringify(graph.snapshot())));
  assert.equal(restored.waiting("old"), false);
  assert.equal(restored.waiting("report"), true);
  assert.equal(restored.allowed("old"), false);
  const result = restored.edit({ settle: [{ id: "main", ok: false }] });
  assert.deepEqual(result.ready, ["report"]);
  assert.deepEqual(result.released, [{ id: "old", source: "insert" }]);
  assert.equal(restored.held("old", "manual"), true);
  assert.equal(restored.allowed("old"), false);
  state.control({ resume: restored.edit({ holds: [{ ...manual, remove: true }] }).changed });
  assert.equal(state.select().result?.id, "old");
  assert.equal(restored.settled("report"), undefined);
  assert.equal(restored.hasHolds, false);
});

test("暂停不撤需求，晚到的调用与共享者沿完整路径传播；最后一条需求消失才报告", () => {
  const graph = new Relations();
  graph.edit({
    add: [{ id: "A" }, { id: "B" }, { id: "W", onDemand: true }, { id: "X", onDemand: true }],
    needs: [{ from: "A", to: "W" }, { from: "A", to: "X" }],
    holds: [{ id: "A", source: "manual" }],
  });
  const first = { from: "W", to: "Y", source: "1" };
  const second = { ...first, source: "2" };
  graph.edit({ add: [{ id: "Y", onDemand: true }], needs: [first, second] });
  assert.equal(graph.needed("Y"), true);
  assert.equal(graph.allowed("Y"), false);
  assert.deepEqual(graph.needs("W"), ["Y"], "两份独立来源仍只有一个直接端点");
  assert.deepEqual(new Set(graph.demands("W")), new Set([first, second]));
  const join = { from: "B", to: "W" };
  assert.deepEqual(graph.edit({ needs: [join] }).changed.toSorted(), ["W", "Y"]);
  assert.equal(graph.allowed("X"), false);
  assert.deepEqual(graph.needers("W").toSorted(), ["A", "B"]);
  graph.edit({ needs: [{ ...first, remove: true }] });
  assert.equal(graph.allowed("Y"), true);
  const restored = Relations.restore(graph.snapshot());
  assert.deepEqual(restored.demands("W"), [second]);
  assert.deepEqual(restored.edit({ settle: [{ id: "B", ok: false }] }).lost, []);
  assert.equal(restored.needed("Y"), true);
  assert.equal(restored.allowed("Y"), false);
  assert.deepEqual(restored.edit({ settle: [{ id: "A", ok: true }] }).lost.toSorted(), ["W", "X", "Y"]);
  assert.equal(restored.settled("W"), undefined);
});

test("改边后按最终暂停来源切换长短两路支持；独占路径翻转不改变自身需求", () => {
  const graph = new Relations();
  const a = { id: "A", source: "manual" }, b = { id: "B", source: "manual" };
  const d = { id: "D", source: "manual" };
  graph.edit({
    add: [{ id: "A" }, { id: "B" }, { id: "S" }, ...["D", "X", "W", "Y"].map(id => ({ id, onDemand: true }))],
    needs: [{ from: "W", to: "Y" }, { from: "B", to: "W" }, { from: "A", to: "S" }],
    holds: [a, d],
  });
  // 逆序接入 A → X → W。先交 B 的暂停，W 也须等 X 取得许可，不能误停 Y。
  graph.edit({ needs: [{ from: "X", to: "W" }, { from: "A", to: "X" }] });
  for (const state of [graph, Relations.restore(graph.snapshot())]) {
    const plan = state.preview({ holds: [b, { ...a, remove: true }] });
    assert.deepEqual(plan.changed.toSorted(), ["A", "B", "X"]);
    assert(!state.allowed("X") && state.allowed("X", plan));
    assert(state.allowed("W", plan) && state.allowed("Y", plan));
    state.apply(plan);

    const resume = { ...b, remove: true }, other = { id: "B", source: "other" };
    const stale = state.preview({ holds: [resume] });
    const swap = state.edit({ holds: [resume, other] });
    assert.deepEqual(swap.changed, []);
    assert.deepEqual(swap.released, [b]);
    assert.throws(() => state.apply(stale), /preview/);

    const pause = state.edit({ holds: [a, { ...d, remove: true }] });
    assert.deepEqual(pause.changed.toSorted(), ["A", "W", "X", "Y"]);
    assert.deepEqual(pause.lost, []);
    assert(state.needed("Y") && !state.allowed("Y"));
    assert(state.needed("S") && state.allowed("S"));
    assert(!state.held("D") && !state.needed("D") && !state.allowed("D"));
    assert.deepEqual(state.edit({ holds: [{ ...other, remove: true }] }).changed.toSorted(), ["B", "W", "Y"]);
  }
});

test("原需求方撤回后不能再放行工作；另一方恢复也不能越过工作自己的暂停", () => {
  const graph = new Relations();
  const a = { id: "A", source: "manual" }, w = { id: "W", source: "manual" };
  const b = { from: "B", to: "W" };
  graph.edit({
    add: [{ id: "A" }, { id: "B" }, { id: "W", onDemand: true }],
    needs: [{ from: "A", to: "W" }, b],
  });
  graph.edit({ holds: [a] });
  assert(!graph.allowed("W", graph.preview({ holds: [{ id: "B", source: "manual" }] })));
  const detach = graph.preview({ needs: [{ ...b, remove: true }] });
  assert(graph.allowed("W") && !graph.allowed("W", detach));
  graph.apply(detach);
  assert.deepEqual(graph.edit({ holds: [{ ...a, remove: true }, w] }).changed, ["A"]);
  assert.deepEqual(graph.edit({ holds: [a, { ...w, remove: true }] }).changed, ["A"]);
  assert(graph.allowed("B") && graph.needed("W") && !graph.allowed("W"));
});

test("同次替换需求没有中间退出，预演、过期修订、未知引用和跨关系的互等都不改变原状态", () => {
  const graph = new Relations();
  const old = { from: "A", to: "W" };
  const incoming = { from: "B", to: "W" };
  graph.edit({
    add: [{ id: "A" }, { id: "B" }, { id: "W", onDemand: true }, { id: "next", dependsOn: ["A"] }],
    needs: [old],
  });
  const initial = graph.snapshot();
  const replace = { revision: graph.revision, needs: [{ ...old, remove: true }, incoming] };
  const preview = graph.preview(replace);
  assert.deepEqual(preview.lost, []);
  assert.deepEqual(preview.changed, []);
  assert.deepEqual(graph.needers("W"), ["A"]);
  assert.throws(() => graph.edit({ ...replace, holds: [{ id: "A", source: "x", until: "next" }] }), /cycle/);
  assert.throws(() => graph.edit({ needs: [incoming, { from: "W", to: "B" }] }), /cycle/);
  assert.throws(() => graph.edit({ ...replace, settle: [{ id: "B", ok: true }, { id: "missing", ok: false }] }), /Unknown/);
  assert.throws(() => graph.edit({ remove: ["A"] }), /referenced/);
  assert.deepEqual(graph.snapshot(), initial);
  assert.deepEqual(graph.edit(replace), preview);
  assert.deepEqual(graph.needers("W"), ["B"]);
  assert.throws(() => graph.apply(preview), /preview/);
  assert.throws(() => graph.edit(replace), /revision/);
  assert.equal(graph.revision, initial.revision + 1);
});

test("同一对端点撤完旧来源再补入新来源，整次提交后才可见；同次结算则拆掉整条边", () => {
  const graph = new Relations();
  const pair = { from: "A", to: "W" };
  const first = { ...pair, source: "1" }, second = { ...pair, source: "2" }, third = { ...pair, source: "3" };
  graph.edit({ add: [{ id: "A" }, { id: "W", onDemand: true }], needs: [first, pair] });
  const before = graph.snapshot();
  const needs = [{ ...first, remove: true }, { ...pair, remove: true }, second, third];
  const replace = graph.preview({ needs });
  assert.deepEqual(replace.lost, []);
  assert.deepEqual(replace.changed, []);
  assert.equal(replace.revision, before.revision + 1);
  assert.throws(() => graph.edit({ needs: [...needs, { from: "W", to: "A" }] }), /cycle/);
  assert.deepEqual(graph.snapshot(), before);
  graph.apply(replace);
  assert.deepEqual(graph.demands("A"), [second, third]);
  assert.deepEqual(graph.needers("W"), ["A"]);
  const result = graph.edit({ needs: [pair, { ...second, remove: true }], settle: [{ id: "A", ok: true }] });
  assert.deepEqual(result.lost, ["W"]);
  assert.deepEqual(graph.demands("A"), []);
  assert.deepEqual(graph.needers("W"), []);
});

test("同次查环只看未解除的条件；预演、拒绝和手动提前解除不会漏改反查", () => {
  const graph = new Relations();
  const group = { id: "old", source: "group" };
  graph.edit({
    add: ["old", "A", "B", "C"].map(id => ({ id })),
    holds: [{ ...group, until: ["A", "B"] }, { id: "A", source: "insert", until: "C" }],
  });
  const before = graph.snapshot();
  const settle = [{ id: "A", ok: true }];
  // A 结算后仍等 C，但 old 不再等 A；只有 B 等 old 才成环。
  const plan = graph.preview({ settle, holds: [{ id: "C", source: "insert", until: "old" }] });
  const stale = graph.preview({ settle: [{ id: "B", ok: true }] });
  assert.throws(() => graph.edit({ settle, holds: [{ id: "B", source: "insert", until: "old" }] }), /cycle/);
  assert.deepEqual(graph.snapshot(), before);
  assert.deepEqual(graph.apply(plan).released, []);
  assert.throws(() => graph.apply(stale), /preview/);
  assert.deepEqual(graph.holding("old"), [{ source: "group", until: ["B"] }]);
  const done = graph.edit({ holds: [{ ...group, remove: true }] });
  assert.deepEqual(done.released, [group]);
  assert(graph.allowed("old"));
  graph.edit({ remove: ["B"] }); // 若提前解除漏拆 B 的反查，会因仍被引用而拒绝。
});

test("改动前后置和等待反查后，同次结算按原项再新增项推进，拒绝不留半条边", () => {
  const graph = new Relations();
  const hold = (source: string, until: string) => ({ id: "old", source, until });
  const manual = { id: "old", source: "manual" };
  graph.edit({
    add: [{ id: "P" }, { id: "Q" }, { id: "old" }, { id: "first", observes: ["P"] },
      { id: "both", observes: ["P", "Q"] }, { id: "requires", dependsOn: ["P"] }],
    holds: [hold("remove", "P"), hold("keep", "Q"), hold("auto", "P")],
  });
  const before = graph.snapshot();
  const edit = {
    add: [{ id: "late", observes: ["P"] }],
    holds: [{ id: "old", source: "remove", remove: true }, hold("short", "P"), manual, hold("new", "Q")],
    settle: [{ id: "P", ok: false }],
  };
  const plan = graph.preview(edit);
  assert.throws(() => graph.edit({ ...edit, holds: [...edit.holds, { id: "Q", source: "loop", until: "both" }] }), /cycle/);
  assert.deepEqual(graph.snapshot(), before);
  assert.deepEqual(graph.successors("P"), ["first", "both", "requires"]);
  const result = graph.apply(plan);
  assert.deepEqual(result.ready, ["first", "late"]);
  assert.deepEqual(result.blocked, [{ id: "requires", by: "P" }]);
  assert.deepEqual(result.released, [{ id: "old", source: "remove" }, { id: "old", source: "auto" }]);
  assert.deepEqual(graph.successors("P"), []);
  assert.deepEqual(graph.successors("Q"), ["both"]);
  assert.deepEqual(graph.prerequisites("both"), { dependsOn: [], observes: ["Q"] });
  assert.deepEqual(graph.holding("old").map(row => row.source), ["keep", "manual", "new"]);

  // 恢复会重建反查，不能只在恢复后验证新登记的来源。
  for (const state of [graph, Relations.restore(graph.snapshot())]) {
    const done = state.edit({ settle: [{ id: "Q", ok: true }] });
    assert.deepEqual(done.ready, ["both"]);
    assert.deepEqual(done.released, [{ id: "old", source: "keep" }, { id: "old", source: "new" }]);
    assert.equal(state.allowed("old"), false);
    state.edit({ holds: [{ ...manual, remove: true }] });
    assert.equal(state.hasHolds, false);
  }
});

test("明确停止优先；失败只阻断成功后继，结束观察等齐；已结束的位置仍保留未到期的整组等待", () => {
  const graph = new Relations();
  graph.edit({
    add: [{ id: "P" }, { id: "Q", dependsOn: ["P"] }, { id: "R", dependsOn: ["Q"] },
      { id: "S", dependsOn: ["R"] }, { id: "end", observes: ["S", "other"] }, { id: "other" }, { id: "old" }],
    holds: [{ id: "old", source: "group", until: ["R", "other"] }],
  });
  assert.deepEqual(graph.successors("Q"), ["R"]);
  const stopped = graph.edit({ settle: ["P", "Q", "old"].map(id => ({ id, ok: false })) });
  assert.deepEqual(new Set(stopped.blocked), new Set([{ id: "R", by: "Q" }, { id: "S", by: "R" }]));
  assert.deepEqual(stopped.ready, []);
  assert.deepEqual(stopped.released, []);
  assert.equal(graph.hasSuccessors("Q"), false);
  assert.deepEqual(graph.prerequisites("end"), { dependsOn: [], observes: ["other"] });
  assert.deepEqual(graph.holding("old"), [{ source: "group", until: ["other"] }]);
  assert.throws(() => graph.edit({ remove: ["old"] }), /referenced/);
  const snapshot = graph.snapshot();
  const restored = Relations.restore(snapshot);
  const [hold] = snapshot.holds;
  assert(hold.until);
  hold.until.push("P");
  assert.throws(() => Relations.restore(snapshot), /Inconsistent/);
  const finished = restored.edit({ settle: [{ id: "other", ok: false }] });
  assert.deepEqual(finished.ready, ["end"]);
  assert.deepEqual(finished.released, [{ id: "old", source: "group" }]);
  restored.edit({ remove: ["old", "P", "Q", "R", "S", "other"] });
  assert.equal(restored.waiting("end"), false);
  assert.equal(restored.hasHolds, false);
});
