# 无票位置、需求和等待

[Relations](../../src/relations.ts) 维护哪些位置还需要一份工作、哪些来源允许它启动或增额，以及哪个位置可以开始准备。位置不必申请资源。它不是另一张队列：[State](state.md) 只为实际申请维护拓扑次序、票据与占用，宿主核实业务绑定和最终结果。

## 两个位置共用一份工作

在内核根目录用 Node 24 运行下例。这里 old 等 main 确认结束，但两者需要同一份工作 W。W 还需要 Y，只需登记一次直接需求。

```ts
import { Relations } from "./src/relations.ts";

const graph = new Relations();
graph.edit({
  add: [
    { id: "old" }, { id: "main" }, { id: "report", observes: ["main"] },
    { id: "W", onDemand: true }, { id: "Y", onDemand: true },
  ],
  needs: [{ from: "old", to: "W" }, { from: "main", to: "W" }, { from: "W", to: "Y" }],
  holds: [{ id: "old", source: "insert", until: "main" }],
});
console.log(graph.allowed("old"), graph.allowed("Y")); // false true
graph.edit({ holds: [{ id: "old", source: "manual" }] });
const result = graph.edit({ settle: [{ id: "main", ok: false }] });
console.log(result.ready, result.released); // ["report"]，只解除 old 的 insert
console.log(graph.needed("Y"), graph.allowed("Y")); // true false
graph.edit({ holds: [{ id: "old", source: "manual", remove: true }] });
console.log(graph.allowed("Y")); // true
```

## 一次变更

`edit({ revision?, add?, needs?, holds?, settle?, remove? })` 在同一版本上检查整个输入，成功后才发布最终状态。各数组可混用，新增位置可以前向引用。引用和来源是非空字符串；同一数组内不能重复操作同一身份。无效引用、冲突、过期的预期修订和环都会整组拒绝。

| 字段 | 每一项与效果 |
| --- | --- |
| `add` | `{ id, onDemand?, dependsOn?, observes? }`。默认独立发起；按需对象要有仍有效的需求路径。两个前置列表分别要求成功、只要求结束，不能重复或交叉引用同一前置。 |
| `needs` | `{ from, to, source?, remove? }`。从需求方指向工作。省略来源代表端点间的一份默认需求，同一对端点的不同来源可独立撤回。即使暂停，也保留需求。需求不能直接或间接指回自身。 |
| `holds` | `{ id, source, until? }`。直接限制该位置及它能支持的路径。省略条件即持续暂停；指定一个 ID 或非空的 ID 列表，等全部确认结束才解除。用 `{ id, source, remove: true }` 只撤该来源。等待和未解除前置一起检查互等，但等待不创建排位边。 |
| `settle` | `{ id, ok }`。仅报告已确认的成功或不成功，不能用停止意向、断线或超时代替结算。先固定所有直接结果，再阻断未成功的依赖，推进结束观察。结算撤下该位置的需求和手动暂停；它尚未等齐的条件仍可查询和解除。 |
| `remove` | 交回不再使用的 ID，自动拆下需求和手动暂停。不得与同一 ID 的新增或直接修改混用。仍有未解除的条件、等待它的其他位置或未解除的后继时拒绝。不能用清理模拟结算。 |

相同需求、相同限制和相同终态再次声明不叠加；撤回不存在的来源也不改修订。追加独立来源即使没改变当前许可，仍产生一个新修订。每个有效操作只增加一次 `revision`。该修订不替代队列修订或宿主的操作凭据。

## 消费变更结果

- `changed` 列出新增对象，以及 `needed(id)` 或 `allowed(id)` 变化的对象。前者问是否仍有需求；后者要求至少一条完整路径沿途都没有限制。二者均不判断前置、资源或接收方是否就绪。`lost` 列出刚失去最后一份需求、自己尚未结算的工作，供宿主判断是否通知停止；这不是停止确认或归还。
- `ready` 只列刚等齐前置的位置。新增且没有前置的位置由宿主直接检查。`blocked` 给出 `{ id, by }`，指向造成阻断的直接前置。`released` 给出解除的 `{ id, source }`，同一位置可能还有其他限制。
- `waiting(id)`、`prerequisites(id)`、`successors(id)` 和 `hasSuccessors(id)` 只看未解除前置；`settled(id)` 返回成功、失败或尚未确认（`true`、`false`、`undefined`）。先用 `has(id)` 区分未知对象与已知但尚未结算的对象。
- `needs(id)` 与 `needers(id)` 查直接端点，不重复列出多份来源。要逐份撤回一个位置提出的直接需求，用 `demands(id)` 取得含原来源的 `{ from, to, source? }` 列表，给每项加 `remove: true` 后一次交给 `edit({ needs })`。
- `held(id, source?)`、`holding(id)` 查本位置的直接原因及剩余条件；`hasHolds` 表示图中仍有直接限制。

宿主按绑定将许可投影给 State 的工作控制，已排队的前置才投影到申请拓扑。需要联合检查时先取 `const plan = graph.preview(change)`，用 `plan.changed` 和 `graph.allowed(id, plan)` 核对预期许可，在 State 预演共同改序与工作限制。任一检查失败就放弃两份预演。串行驱动且不让出执行权时，再各自应用预演；`graph.apply(plan)` 只接受同一实例、同一修订尚未应用的原预演。两个对象不替宿主提供持久化事务；保存确认前不能外发。

## 保存、恢复与成本

`Relations.restore(graph.snapshot())` 从版本化事实重建反查和许可，不持久化票据、派生索引或预演。快照包含对象、未解除前置、各份直接需求、活动限制的剩余条件、已确认结果和修订。宿主若记录增量，保存每次已接受的原始变更及其变更前修订，按原顺序调用 `edit`；不要把 `changed` 当成增量，它不能重建被其他原因遮住的新限制。

一次需求编辑只在本次变更中记录受影响的端点对；同一端点对的多份来源在首次改动时复制。路径重新计算遍历受影响的下游及其直接来源，不枚举所有路径。结算沿后继和解除索引推进，写入位置时会复制该位置的前置、后继和等待索引。每个目标等待多个条件时按实际配对数存储。大范围变化、查环、全量快照与恢复最坏可触及整张图。

在内核根目录运行 [`node workflows/relations.ts`](../../workflows/relations.ts)，核对等待不改序、迟到与退出的需求、预演与拒绝、共同停止、阻断和恢复。示例不验证外部确认或宿主落盘。
