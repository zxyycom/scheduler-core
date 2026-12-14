# State 操作参考

从 [src/state.ts](../../src/state.ts) 导入 `State` 及公开类型。调用同步完成，宿主对同一实例串行操作。第一次使用见[选择与结算示例](../../README.md#从一次选择开始)。

`pending` 和 `paused` 合称为**待发项**。只有 `pending` 可能入选。区分以下两步：

1. **就绪**：`pending` 项的成功依赖和结束观察都已满足。
2. **可选**：就绪项还须通过当前的全局并行数、开关、互斥和额度检查。暂时受阻仍是 `pending`，不会因此变成 `blocked`。

任务怎样离开待发状态：

- 选中后任务进入 `running`，宿主结算后转为 `succeeded` 或 `failed`。
- 待发项被停止时转为 `stopped`；若 `dependsOn` 指向的任务已结束但未成功，待发项转为 `blocked`。这两种都是终态。

## 操作结果与状态增量

普通修改操作返回 `{ result, delta }`。下文编辑、控制、准入与结算的操作结果均指 `result`。只读查询仍直接返回数据。

- `result` 回答这次操作得到什么。例如用 `state.select().result` 取票，用 `state.settle(ticket).result` 判断是否受理。不要用返回对象本身判断成功。
- `delta` 只描述这次图内状态变化。无变化时为 `null`，例如策略等待或重复交回票据。空选和拒收的 `result` 分别是 `null` 和 `false`。
- `state.revision` 是状态修订号，每次提交实际变化时加一，无变化不推进。它和票据的 `run` 用途不同：改边可以改变版本而不产生新执行。

查看变化时按 `delta.change.kind` 区分类型。例如 `running` 记录选中的 `id` 和 `run`，`failed` 记录失败项和本次传播阻断的 ID。完整字段见 [Change 和 Delta](../../src/delta.ts)。保存时保留整个增量，不要只摘取 `change`。

要留历史，由宿主按提交顺序保存非空增量。操作意图、调用人、未改变状态的尝试、外部受理与业务结果的原始证据由宿主另记。增量不是审计日志。

## 编辑任务图

`new State()` 初始没有任务、开关或具名额度，全局并行数不限。可传 `{ conditions, limits, maxParallel }` 设置[初始约束](#准入与结算)。

`add(task)` 等价于 `edit({ add: [task] })`。任务只必填 `id`，在同一张图中唯一。ID 和各类名称都用非空白字符串。其余字段按需组合：

| 字段 | 含义 |
| --- | --- |
| `priority` | 安全整数，默认 `0`。较大值优先，同级按首次加入顺序 |
| `dependsOn` | 任务 ID 数组，全部成功才可选。任一失败、停止或被阻断，待发下游转为 `blocked`，沿依赖继续传播 |
| `observes` | 任务 ID 数组，只等全部结束，不要求成功 |
| `requires` | 共享开关名数组，全部开启才可选。未定义的开关视为关闭 |
| `mutex` | 互斥名数组，同名只能有一个在途持有者 |
| `uses` | 额度名到正安全整数的映射。须先定义额度；申请量超过当前上限时等待 |

`edit({ add, update, remove })` 的三个列表均可省略。`add` 传新任务，`update` 传带 `id` 的字段补丁，`remove` 传 ID。只可更新或移除待发项。改优先级保留原加入顺序。

更新时，省略字段表示保留原值。数组和额度表整体替换，清空分别传 `[]` 和 `{}`。直接调用 JS 时，补丁中显式传入 `undefined` 会使整组变更失败，错误指出字段路径，例如 `edit.update[0].requires`。

单项追加只能引用已登记的任务。同组允许前向引用，按整组变更后的图校验，合并依赖与观察两类边查环。重复或冲突的 ID、悬空引用、环、未知额度或不允许编辑的状态会使整组抛错，原图和占用不变。

例如在本库根目录运行以下示例，一次替换前置、提高优先级并移除旧前置：

```ts
import { State } from './src/state.ts';

const state = new State();
state.add({ id: 'old' });
state.add({ id: 'job', dependsOn: ['old'] });
const { result } = state.edit({
  add: [{ id: 'new' }],
  update: [{ id: 'job', dependsOn: ['new'], priority: 2 }],
  remove: ['old'],
});
console.log(result.removed); // ['old']
console.log(state.query({ dependsOn: 'new' })); // ['job']
console.log(state.eligible()); // ['new']
```

`add` 和 `edit` 的 `result` 为 `{ changed, removed, blocked }`，分别列出新增或更新、移除和本次被阻断的任务 ID。换入已失败的前置是合法编辑，依赖它的待发项立即转为 `blocked`；只观察它结束则已满足这条关系。沿同一前置向多个下游传播阻断时，按下游的加入顺序处理。

## 控制与清理

批量操作传入已登记且不重复的 ID 数组。`state.pause(state.query({ status: 'pending', requires: 'A' }))` 只暂停本次查出的成员。若要连后到任务一起限制，用 `state.setCondition('A', false)` 关闭它们共同要求的开关。

| 调用 | 效果与 `result` |
| --- | --- |
| `pause(ids)`、`resume(ids)` | 只接受待发项。在 `pending` 和 `paused` 之间切换，返回实际变化的 ID。暂停不阻止依赖失败传播 |
| `stop(ids)` | 先将目标中的待发项一起转为 `stopped`，再向其他依赖者传播阻断。返回 `{ stopped, running, blocked }`。在途目标只列入 `running`，仍需结算；已结束项不重写 |
| `cleanup(ids)` | 只接受终态 `succeeded`、`failed`、`blocked`、`stopped`。组外仍有依赖或观察引用则整组拒绝；成功返回已清理 ID |

结算后默认保留终态，后到任务可依赖或观察。移除或清理后，任务查不到、不能再引用，ID 也不能在这张图中复用。已退役 ID 随快照保留。清理图内任务不删除宿主文件。

## 查询与诊断

| 要查什么 | 调用与结果 |
| --- | --- |
| 单项声明与执行 | `get(id)` 返回 `{ task, order, status, run }` 或 `null`。`run` 在未执行时为 `null` |
| 谁引用某对象 | `query(filter)` 返回按优先级和加入顺序排列的 ID；`count(filter)` 统计同一批成员。省略筛选时包含仍在图中的所有任务，包括终态 |
| 当前能选谁 | `eligible()` 返回按默认顺序排列的合法 ID，不占用资源 |
| 为什么不能选 | `diagnose(id)` 返回原因数组，空数组表示此刻可选。未知 ID 抛错 |
| 谁在占用 | `usage()` 返回在途数 `running`、全局上限 `maxParallel`、各额度的 `quotas[name].used` 与 `limit`、互斥持有者 `mutex[name]` |

`filter` 可组合 `status`、`dependsOn`、`observes`、`requires`、`mutex`、`uses`。每类关系填一个目标名，字段间取交集。重复引用只计一个成员；同名开关、任务、互斥和额度分开查。

例如 `query({ status: 'pending', uses: 'submit' })` 命中声明该额度且未暂停的待发项，即使前置未齐或余额不足也会返回。`eligible()` 只列此刻可选的项。释放额度或重开开关后可直接查询，无需先调用 `select()` 刷新。

诊断按 `kind` 读取：`status` 给出当前状态；`dependsOn`、`observes` 给出前置 `id` 和 `status`；`condition` 给出关闭的 `name`；`mutex` 给出 `name` 和 `owner`；`global` 给出 `used`、`limit`；`quota` 另有 `name`、`amount`。可能同时出现多个原因。诊断是当下事实，不是对后续选择的预留。

## 准入与结算

| 初始选项 | 运行中调整 | 影响范围 |
| --- | --- | --- |
| `conditions`：名称到布尔值 | `setCondition(name, enabled)` | 只影响要求该开关的后续选择。重开后可直接再选 |
| `limits`：名称到非负安全整数 | `setLimit(name, limit)` | 定义或调整具名额度。只限制声明该额度的任务 |
| `maxParallel`：非负安全整数或 `null` | `setMaxParallel(limit)` | 限制全部在途任务数，包括未声明额度的任务。`0` 暂停新派发，`null` 取消上限 |

这三个设置操作的 `result` 为 `undefined`，是否有变化看 `delta`。关闭开关或降低上限都保留在途占用。任务在每个申请的额度池中都须满足 `申请量 <= limit - used`。降额后余额可为负，未申请该池的任务不受它限制。

1. `select()` 取当前可选项中优先级最高的一项，同级按首次加入顺序。受阻项恢复后按原顺序竞争，不排到队尾。`select(policy)` 将与 `eligible()` 相同的完整有序 ID 列表以只读数组交给同步策略。策略返回其中一个 ID 或 `null`；非法选择或重入修改当前实例会抛错。
2. 全局满载或没有可选项时不调用策略。此时以及策略主动等待时，`result` 都为 `null`，不预留资源。选中时一次取得全部互斥和额度，任务进入 `running`，`result` 为原票据 `{ id, run }`。宿主负责实际执行。
3. `settle(ticket, ok = true)` 的 `ok` 指任务是否成功，`result` 指结算是否受理。原票据首次结算时 `result` 为 `true`，任务转为 `succeeded` 或 `failed`，释放该次全部占用。副本、其他实例的票据或重复回执得到 `false`，占用不变。

例如 `large` 优先级更高，申请两份 `submit`，`small` 只申请一份，两者共用 `writer`。其他条件都满足、余额只有一份时，默认选中 `small`。随后把上限升至三份，扣除 `small` 占用的一份，余额刚好够 `large`。但它仍要等 `small` 释放互斥，或改用空闲的锁。见[调额与改锁示例](../../workflows/admission.ts)。

只需下一项时直接用 `select()`。默认选择能跳过已知仍受阻的项，找到首个合法项即停。`eligible()` 和自定义策略需要完整列表，不能按取首项估算成本。

宿主若需分时释放资源，应划分可单独结算的操作。结算后由宿主再次调用 `select()`。

## 单操作预演

预演直接返回 `Delta | null`，不改变任务图、占用、票据或 `revision`。非空预演的 `identity` 为 `null`，描述拟发生的变化；返回 `null` 表示没有变化可提交。连续试多步时用[分支](#快照与分支)。

预演选择按调用时的条件和余额判断，不签发票据。内部等待位置可在预演时更新，不写入快照或增量。

把 `{ preview: true }` 放在操作参数之后。默认选择写作 `state.select(undefined, { preview: true })`，指定策略时用策略函数替换 `undefined`。结算写作 `state.settle(ticket, ok, { preview: true })`，其中 `ok` 是任务是否成功。

```ts
import { State } from './src/state.ts';

const state = new State();
state.add({ id: 'job' });
const preview = state.pause(['job'], { preview: true });
console.log(state.eligible()); // ['job']
if (preview) state.apply(preview);
console.log(state.eligible()); // []
```

`apply(preview)` 要求同一实例、同一基础状态和未用过的预演原件。序列化副本、其他实例的预演和过期预演都会被拒绝。放弃时丢弃即可；状态变化后应重新预演。

提交返回 `{ result, delta }`。预演选择时策略已经运行，提交不再调用它。派发时用提交所得的 `result` 票据，留历史时用提交所得的 `delta`，不能用预演对象代替其中任何一个。见[选择预演示例](../../workflows/restore.ts)。

## 快照与分支

恢复和推演都建立新实例，保留已有在途执行的身份和占用。新实例有自己的票据。

1. **保存**：`snapshot()` 返回可 JSON 往返的版本化数据。宿主保留该快照及其后连续的非空增量，另存外部请求对应的 `id` 和 `run`。`run` 是不透明字符串，应完整保存。
2. **恢复**：`State.restore(snapshot, deltas?)` 接收 JSON 解析后的数据。省略增量时回到快照时点；提供时从该快照按顺序续接，不重跑策略或外部任务。不要漏项、重复、乱序或混入其他分支的历史。恢复保留已记录的 `run`，重建索引、互斥和额度占用。
3. **核对回执**：确认外部结果对应同一次执行，再用 `ticket(id, run)` 取当前实例的在途票据，见[在途票据与恢复](#在途票据与恢复)。

恢复只接受 `version: 1` 的完整快照，必须包含修订号 `revision`、状态身份 `identity` 和内容摘要 `checksum`。恢复时校验摘要，并按[快照校验规则](../../src/model.ts)检查引用、状态和执行身份。已执行任务要求的开关可以关闭，但必须存在于快照中；尚未执行的任务可以等待未定义的开关。

每个增量须接上前一状态的修订号和身份，不能只按修订号拼接。无效输入抛错，原实例不变。

**独立推演**：直接调用 `fork()`，无需先保存或恢复。分支可改图、选择和假设结算。结算分支票据只释放分支的占用，宿主应将模拟结果与真实派发分开。

### 在途票据与恢复

下面先保存选择前的快照，再把选择产生的增量和执行身份一起做 JSON 往返。假设宿主已确认外部执行失败，恢复后用新实例签发的票据结算：

```ts
import { State } from './src/state.ts';

const state = new State();
state.add({ id: 'upload' });
const snapshot = state.snapshot();
const { result: sent, delta } = state.select();
if (sent && delta) {
  const saved = JSON.parse(JSON.stringify({ snapshot, deltas: [delta], id: sent.id, run: sent.run }));
  const restored = State.restore(saved.snapshot, saved.deltas);
  const current = restored.ticket(saved.id, saved.run);
  if (current) console.log(restored.settle(current, false).result); // true：已受理失败回执
}
```

`ticket()` 返回 `null` 表示没有匹配的在途执行。此时应核对外部记录，不能只凭任务 ID 结算或重发。要观察原票据、分支票据与恢复实例的区别，运行[改边与在途恢复](../../workflows/README.md#改边与在途恢复)。
