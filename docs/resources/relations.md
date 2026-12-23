# 按位置判断前置、需求和暂停

多个调用方共用一份工作时，为每个调用方保留一个**位置**，把直接需求和已确认的结果交给 [`Relations`](../../src/relations.ts)。位置可以没有票据。宿主按关系图算出的许可，用 [`State.control`](state.md#控制与清理) 限制工作启动和增额。申请排位、票据和占用由 `State` 管理。

## 两个位置共用一份工作

例如，`old` 须等 `main` 结束，二者都需要 W，W 又需要 Y。暂停 `old` 时，`main` 仍能让 W 和 Y 运行。将下例保存到内核根目录的 `example.ts`，用 Node 24 执行 `node example.ts`。

```ts
import { Relations } from './src/relations.ts';

const graph = new Relations();
graph.edit({
  add: [
    { id: 'old' }, { id: 'main' }, { id: 'report', observes: ['main'] },
    { id: 'W', onDemand: true }, { id: 'Y', onDemand: true },
  ],
  needs: [{ from: 'old', to: 'W' }, { from: 'main', to: 'W' }, { from: 'W', to: 'Y' }],
  holds: [{ id: 'old', source: 'insert', until: 'main' }],
});
console.log(graph.allowed('old'), graph.allowed('Y')); // false true
graph.edit({ holds: [{ id: 'old', source: 'manual' }] });
const result = graph.edit({ settle: [{ id: 'main', ok: false }] });
console.log(result.ready, result.released); // ['report']，只解除 old 的 insert
console.log(graph.needed('Y'), graph.allowed('Y')); // true false
graph.edit({ holds: [{ id: 'old', source: 'manual', remove: true }] });
console.log(graph.allowed('Y')); // true
```

`main` 失败后，`report` 已等到结果，`old` 仍有手动暂停。此时 Y 仍有人需要（`needed`），但所有需求路径都受限（`allowed` 为 `false`）。解除手动暂停后，Y 才重新获得许可。

## 一次变更

`graph.edit({ revision?, add?, needs?, holds?, settle?, remove? })` 整组校验并提交。各数组可组合，新增位置可前向引用。ID 和来源用非空白字符串，同一数组内每个目标身份只写一次。传入的 `revision` 须与当前关系图一致。

| 字段 | 输入和约束 |
| --- | --- |
| `add` | `{ id, onDemand?, dependsOn?, observes? }`。默认位置自身就有需求；`onDemand: true` 的工作需要上游提出需求。成功前置和结束观察合计只能引用同一前置一次 |
| `needs` | `{ from, to, source?, remove? }`。从需求方指向工作，新增需求时两端都须未结算。同一对端点可有多个来源，省略 `source` 表示默认来源。按原来源加 `remove: true` 单独撤回 |
| `holds` | `{ id, source, until? }`。按来源限制未结算的位置。省略 `until` 表示持续暂停；传一个 ID 或非空、无重复的 ID 数组，等全部结算自动解除。手动解除用 `{ id, source, remove: true }` |
| `settle` | `{ id, ok }`。成功传 `true`，确认失败或取消传 `false`。停止意向、断线或超时不足以结算。先固定本次所有直接结果，再传播依赖阻断和结束观察 |
| `remove` | 传要清理的 ID。自动拆下需求和手动暂停；仍有未解除的条件、等它结束的位置或未解除的后继时拒绝。不能在同次变更中新增或修改被清理的对象 |

需求路径单独查环；`until` 和未满足的前置合在一起检查互等。`until` 不改变队序。结算会撤下该位置的需求和手动暂停，尚未等齐的 `until` 仍保留。

重复声明相同需求、限制或终态，或撤回不存在的来源，均不改变修订。增加独立来源即使许可不变，也会推进修订。一次提交至多推进一次关系图修订，与队列修订分开。

## 消费变更结果

| 返回字段 | 宿主如何使用 |
| --- | --- |
| `changed` | 新增位置，以及 `needed(id)` 或 `allowed(id)` 改变的位置。只保证成员，准入顺序查 [`State` 队列](state.md#调整准入顺序) |
| `lost` | 最后一份需求刚消失且自身未结算的工作。宿主据此决定是否通知停止，不能据此归还占用 |
| `ready`、`blocked` | 前者列出刚等齐前置的位置，后者以 `{ id, by }` 指出直接阻断它的前置。新建且无前置的位置由宿主直接检查 |
| `released` | 以 `{ id, source }` 列出已解除的原有限制。该位置可能仍受其他来源限制 |

按位置查现状：

- **工作许可**：`allowed(id)` 为真，表示从有自身需求的位置到该工作，至少有一条需求路径上的位置都未受限。前置、资源和接收方是否就绪须另查。
- **前置和结果**：`waiting(id)`、`prerequisites(id)`、`successors(id)` 和 `hasSuccessors(id)` 只看未解除前置。用 `has(id)` 确认对象存在后，`settled(id)` 返回 `true`、`false` 或 `undefined`（尚未结算）。
- **需求**：`needs(id)` 和 `needers(id)` 查不重复的直接端点。逐份撤回用 `demands(id)` 取 `{ from, to, source? }` 列表，给每项加 `remove: true` 后一次交给 `edit({ needs })`。
- **限制**：`held(id, source?)` 查该位置是否受直接限制，`holding(id)` 列来源和剩余条件。`hasHolds` 表示图中仍有直接限制。

## 和 State 一起预演

1. 用 `const plan = graph.preview(change)` 预演关系变更。从 `plan.changed` 找到对应的工作，按 `graph.allowed(id, plan)` 决定解除还是施加工作限制。
2. 若要逐项比较控制增量，先为实际变动的工作确定稳定顺序。恢复会从需求边重建求值顺序，`changed` 的排列可能随之改变。
3. 在 `State` 中[预演](state.md#单操作预演)工作限制和需要的改序。任一检查失败就放弃两份预演。
4. 在同一段串行操作内分别应用预演。`graph.apply(plan)` 只接受同一实例、同一修订下未用过的原预演。两份状态由宿主共同保存，确认保存后再派发。

## 保存、恢复与成本

`Relations.restore(graph.snapshot())` 从位置、未解除前置、直接需求、限制及其剩余条件、结算结果和修订重建关系图。要用增量恢复，保存每次已接受的原始变更及变更前修订，按原顺序调用 `edit`。仅保存 `changed` 会丢失许可未变时新增的限制来源。

按变更范围估算成本，验证见[组合与等待](../../workflows/README.md#组合与等待)：

- **局部编辑**：预演按索引键暂存增删，提交时一并更新正反两端。差异表空间随改动的键数增长。一次编辑只替换同一对端点的需求来源时，即使先撤完再补入，最终仍有来源就保留原边，无须重算下游。
- **只改限制**：从本次目标开始[求最终许可](../decisions/261223-propagate-final-permissions.md)，许可翻转才向直接下游传播，每个位置至多求值一次。上例建图后，给已暂停的 `old` 再加一个来源，只算 `old`；若改为暂停 `main`，W 失去最后一路许可，才继续检查 Y。
- **查找放行的需求方**：只改限制时，先确认按需工作仍有需求且自身未受限。若本轮已有直接需求方恢复许可，即可放行。否则优先复查曾放行的直接需求方本轮是否仍获许可，最坏要查遍所有直接需求方。每个位置至多保留一个这样的提示，不写入快照。
- **许可求值成本**：只改限制且求值 K 个位置时，待办占 `O(K)` 空间，入堆和出堆共需 `O(K log(K+1))` 次层号比较。另计查阅的直接边和等待条件的查环。
- **改图和结算**：沿受影响的下游重算需求与许可。每个位置保存一个派生层号，新增需求边可能抬高一整条链的层号，删除时保留仍合法的顺序。结算还沿后继和解除索引推进。多目标等待按实际配对数存储，提前解除整组等待须逐个移除条件的反查。
- **全图操作**：完整快照和恢复遍历整图，查环和大范围变化最坏也可触及整图。
