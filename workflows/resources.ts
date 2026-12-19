import assert from "node:assert/strict";
import { test } from "node:test";
import { compileResources } from "../src/resources.ts";

test("映射只作用一次；组合有上限时同时计自身，无上限时只计依赖", () => {
  const limits: Record<string, number> = { gpu: 1, memory: 0, render: 3 };
  const resources = { preview: { render: 2 }, render: { gpu: 1, memory: 8 } };
  const mapping = { gpu: "preview", preview: "memory" };
  const uses = compileResources(limits, resources, mapping);
  // 在首次换算前改动声明，旧修订不能跟随改变。
  limits.preview = 1;
  resources.render.memory = 4;
  mapping.gpu = "render";
  const first = uses({ gpu: 2, preview: 1 });
  assert.deepEqual(first, { render: 4, gpu: 4, memory: 33 });
  first.gpu = 99;
  assert.deepEqual(uses({ gpu: 1 }), { render: 2, gpu: 2, memory: 16 });
  assert.deepEqual(uses({}), {});
  assert.deepEqual(compileResources(limits, resources, mapping)({ gpu: 1 }), { render: 1, gpu: 1, memory: 4 });
});

test("共享子图按路径累计贡献，冷、热换算及直接需求汇合一致", () => {
  const graph: Record<string, Record<string, number>> = {};
  let root = "gpu";
  for (let i = 0; i < 40; i++) {
    graph["a" + i] = { [root]: 1 };
    graph["b" + i] = { [root]: 1 };
    root = "sum" + i;
    graph[root] = { ["a" + i]: 1, ["b" + i]: 1 };
  }
  const uses = compileResources({ gpu: 1 }, graph, { job: root, peer: root });
  assert.deepEqual(uses({ sum19: 1 }), { gpu: 2 ** 20 });
  const demand = { job: 1, peer: 2, sum19: 2, a20: 1, b20: 1, gpu: 1 };
  const expected = { gpu: 3 * 2 ** 40 + 4 * 2 ** 20 + 1 };
  assert.deepEqual(uses(demand), expected);
  assert.deepEqual(uses(demand), expected);
});

test("特殊键只认自有声明，不能从原型取得池或映射", () => {
  const uses = compileResources({ ["__proto__"]: 2, constructor: 1 },
    { toString: { ["__proto__"]: 2, constructor: 1 } }, { ["__proto__"]: "toString" });
  assert.deepEqual(uses({ ["__proto__"]: 1, constructor: 1 }), { ["__proto__"]: 2, constructor: 2 });
  assert.throws(() => uses({ valueOf: 1 }), /Unknown resource: valueOf/);
});

test("编译拒绝未用分支上的环、未知引用、空别名和无效倍率", () => {
  assert.throws(() => compileResources({ x: 1 }, { a: { b: 1 }, b: { a: 1 } }), /cycle/);
  assert.throws(() => compileResources({}, { a: { constructor: 1 } }), /Unknown resource: constructor/);
  assert.throws(() => compileResources({}, {}, { job: "missing" }), /Unknown resource: missing/);
  assert.throws(() => compileResources({}, { free: {} }), /Empty resource/);
  for (const n of [0, -1, 0.5, 2 ** 53]) {
    assert.throws(() => compileResources({ x: 1 }, { a: { x: n } }), /resources.a.x/);
  }
});

test("按需检查单位路径、需求倍率与汇合加法溢出，不污染下一次调用", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const uses = compileResources({ x: 0 }, { a: { x: max }, b: { a: 2 }, c: { a: 1, x: 1 } });
  assert.deepEqual(uses({ a: 1 }), { x: max });
  const overflows: Record<string, number>[] = [{ b: 1 }, { a: 2 }, { a: 1, x: 1 }, { c: 1 }];
  for (const demand of overflows) {
    assert.throws(() => uses(demand), /overflow/);
  }
  assert.throws(() => uses({ x: 0 }), /uses.x/);
  assert.deepEqual(uses({ x: 1 }), { x: 1 });
});
