# State 操作参考

从 [src/state.ts](../../src/state.ts) 导入 `State` 及公开类型。调用同步完成，宿主对同一实例串行操作。下文示例均从仓库根目录运行，首次使用见[选择与结算示例](../../README.md#从一次选择开始)。

`pending` 和 `paused` 合称为**待发项**。判断能否派发分两步：

1. **就绪**：任务是 `pending`，`dependsOn` 指向的任务都已成功，`observes` 指向的任务都已结束。
2. **可选**：就绪项要求的开关全开、互斥锁都可用、每项额度都够。开关、锁或额度暂时不满足时仍是 `pending`，可用 [`diagnose(id)`](#查询与诊断) 查原因。

选中即转为 `running`，结算后为 `succeeded` 或 `failed`。待发项被停止时转为 `stopped`；若 `dependsOn` 指向的任务结束但未成功，待发项转为 `blocked`。这四种终态都能满足结束观察。

## 操作结果与状态增量

普通修改和 `apply` 返回 `{ result, delta }`。只读查询直接返回数据，[单操作预演](#单操作预演)直接返回拟提交的增量或 `null`。

- `result` 是操作结果。例如 `select().result` 是票据或 `null`，`settle(ticket).result` 表示回执是否受理。回执被拒时，`result` 为 `false`，外层对象仍为真值。
- `delta` 记录本次提交的变化。每次提交只推进一次 `state.revision`；无变化时 `delta` 为 `null`，修订号不变。改边也会推进修订号，执行身份另看票据的 `run`。

按 `delta.change.kind` 查看变化，如 `running` 记录选中的 `id` 和 `run`，`failed` 记录失败项和新阻断的下游。完整字段见 [Change 和 Delta](../../src/delta.ts)。保存顺序见[快照与分支](#快照与分支)。调用意图、未改变状态的尝试和外部回执证据由宿主另记。

## 编辑任务图

`new State()` 创建空图。可用 `new State({ conditions, limits })` 设置[初始约束](#准入与结算)。

`add(task)` 等价于 `edit({ add: [task] })`。任务只必填 `id`，在同一张图中唯一。ID 和各类名称都用非空白字符串。其余字段按需组合：

| 字段 | 含义 |
| --- | --- |
| `priority` | 安全整数，默认 `0`。较大值优先，同级按首次加入顺序 |
| `dependsOn` | 任务 ID 数组，全部成功才可选。任一失败、停止或被阻断，待发下游转为 `blocked`，沿依赖继续传播 |
| `observes` | 任务 ID 数组，只等全部结束，不要求成功 |
| `requires` | 共享开关名数组，全部开启才可选。未定义的开关视为关闭 |
| `mutex` | 互斥名数组，同名只能有一个在途持有者 |
| `uses` | 已定义的额度名到正安全整数的映射，默认 `{}`。待发时是初始需求，运行时是[当前占用](#运行中调整占用) |

`edit({ add, update, remove })` 的三个列表均可省略。`add` 传新任务，`update` 传带 `id` 的字段补丁，`remove` 传 ID。只可更新或移除待发项。改优先级保留原加入顺序。

更新时，省略字段表示保留原值。数组和额度表整体替换，清空分别传 `[]` 和 `{}`。补丁中显式传 `undefined` 会使整批失败，错误指出字段路径，如 `edit.update[0].requires`。

单项追加只能引用已登记的任务。同组允许前向引用，按整组变更后的图校验，合并依赖与观察两类边查环。重复或冲突的 ID、悬空引用、环、未知额度或不允许编辑的状态会使整组抛错，原图和占用不变。

以下示例一次替换前置、提高优先级并移除旧前置：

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

`add` 和 `edit` 返回的 `result` 中，`changed` 列出 `add` 和 `update` 指定的 ID（含同值更新），`removed` 列出移除项，`blocked` 列出本次阻断项。判断是否实际改图看 `delta`。

换入已失败的前置是合法编辑：依赖它的待发项立即转为 `blocked`，只观察它结束则这条关系已满足。同一前置向多个直接下游传播阻断时，按下游的加入顺序处理。

## 控制与清理

批量操作传入已登记且不重复的 ID 数组。`state.pause(state.query({ status: 'pending', requires: 'A' }))` 只暂停本次查出的成员。若要连后到任务一起限制，用 `state.setCondition('A', false)` 关闭它们共同要求的开关。

| 调用 | 效果与 `result` |
| --- | --- |
| `pause(ids)`、`resume(ids)` | 只接受待发项。在 `pending` 和 `paused` 之间切换，返回实际变化的 ID。暂停不阻止依赖失败传播 |
| `stop(ids)` | 先将目标中的待发项一起转为 `stopped`，再向其他依赖者传播阻断。返回 `{ stopped, running, blocked }`。在途目标只列入 `running`，仍需结算；已结束项不重写 |
| `cleanup(ids)` | 只接受终态 `succeeded`、`failed`、`blocked`、`stopped`。组外仍有依赖或观察引用则整组拒绝；成功返回已清理 ID |

终态默认保留，后到任务可依赖或观察。`edit` 移除待发项或 `cleanup` 清理终态后，任务退出查询，ID 退役并随快照保存，在这张图中不能再引用或复用。宿主文件由宿主清理。

## 查询与诊断

| 要查什么 | 调用与结果 |
| --- | --- |
| 单项声明与执行 | `get(id)` 返回 `{ task, order, status, run }` 或 `null`。`run` 在未执行时为 `null` |
| 谁引用某对象 | `query(filter)` 返回按优先级和加入顺序排列的 ID；`count(filter)` 统计同一批成员。省略筛选时包含仍在图中的所有任务，包括终态 |
| 当前能选谁 | `eligible()` 返回按默认顺序排列的合法 ID，不占用资源 |
| 为什么不能选 | `diagnose(id)` 返回原因数组，空数组表示此刻可选。未知 ID 抛错 |
| 占用汇总 | `usage()` 返回在途数 `running`、各额度的 `quotas[name].used` 与 `limit`、互斥持有者 `mutex[name]` |

`filter` 可组合 `status`、`dependsOn`、`observes`、`requires`、`mutex`、`uses`。每类关系填一个目标名，字段间取交集。重复引用只计一个成员；同名开关、任务、互斥和额度分开查。

以 `submit` 为例，`query({ uses: 'submit' })` 查声明中含该键的全部任务。按目的再筛选：

- 查当前持有者用 `query({ status: 'running', uses: 'submit' })`，单项用量见 `get(id)?.task.uses`。结算会释放占用，终态仍保留最后的声明。
- 查未暂停的待发项用 `query({ status: 'pending', uses: 'submit' })`，前置未齐或余额不足也会命中。查此刻能发谁用 `eligible()`，条件或占用改变后即可重查。

`diagnose(id)` 按 `kind` 区分原因。非 `pending` 项会给出 `status`；待发项和 `blocked` 项还会列出未满足的 `dependsOn`、`observes`（前置 `id` 和 `status`）。只有待发项继续检查开关 `condition`（`name`）、互斥 `mutex`（`name`、`owner`）和额度 `quota`（`name`、`used`、`limit`、本项需求 `amount`）。多个原因可以同时返回。

## 准入与结算

| 初始选项 | 运行中调整 | 影响范围 |
| --- | --- | --- |
| `conditions`：名称到布尔值 | `setCondition(name, enabled)` | 只影响要求该开关的后续选择。重开后可直接再选 |
| `limits`：名称到非负安全整数 | `setLimit(name, limit)` | 定义或调整具名额度。只限制声明该额度的任务 |

这两种设置的 `result` 均为 `undefined`，是否有变化看 `delta`。关闭开关或降低上限都保留在途占用。任务可以声明超过当前上限的需求，只要额度已定义；选中时每项都须满足 `申请量 <= limit - used`。

**限制并发**：例如定义 `limits: { parallel: 2 }`，让组内每项从选中到结算一直持有 `uses: { parallel: 1 }`，该组就最多同时运行两项。`parallel` 是普通额度名，未声明它的任务不受此限制。`usage().running` 只统计在途数。

| 需要什么 | 调用与行为 |
| --- | --- |
| 只取下一项 | `select()` 按优先级从高到低、同级按首次加入顺序选择，找到首个可选项即停。受阻项恢复后按原顺序竞争 |
| 自行选择或等待 | `select(policy)` 将 `eligible()` 所列的全部 ID 按相同顺序交给同步策略。策略从只读数组中选一个 ID 或返回 `null`。非法选择或重入修改当前实例会抛错 |

按 `select` 的 `result` 决定下一步：

- **拿到票据**：任务进入 `running`，一次取得全部互斥锁和初始额度。宿主负责派发，并保留原票据 `{ id, run }` 以便结算。
- **返回 `null`**：本次未占用资源。没有可选项时策略不会被调用；有候选时策略也可[主动等待](../../workflows/README.md#等待还是补位)。宿主根据回执、条件变化或新增任务决定何时再选。

**结算**：`settle(ticket, ok = true)` 的 `ok` 表示执行是否成功，`result` 表示回执是否受理。本实例的在途原票据首次结算返回 `true`，任务转为 `succeeded` 或 `failed`，归还剩余占用和互斥。票据副本、其他实例的票据或重复回执返回 `false`。

## 运行中调整占用

`setUsage` 替换运行项的 `task.uses`。单项调用 `setUsage(ticket, uses)`；批量调用 `setUsage(requests)`，数组每项为 `{ ticket, uses }`。`ticket` 必须是本实例的在途原票据，每批每张票据只传一次。

`uses` 是**完整的新占用表**。保留的额度也要写，省略键即归还，`{}` 归还全部。可以申请此前未持有的已定义额度。调整不改变 `running` 状态、票据或互斥锁。

```ts
import { State } from './src/state.ts';

const state = new State({ limits: { submit: 1, in_flight: 2 } });
state.add({ id: 'job', uses: { submit: 1, in_flight: 1 } });
const { result: ticket } = state.select();
if (ticket) {
  state.setUsage(ticket, { in_flight: 1 }); // 提交结束，仍持有在途名额
  console.log(state.usage().quotas.submit.used); // 0
  console.log(state.usage().quotas.in_flight.used); // 1
  state.settle(ticket); // 上游结束，归还最后一份
}
```

**整批准入**：对每个额度名分别计算 `净增量 = 批内新用量之和 - 批内原用量之和`。仅净增量为正时，才要求它不超过调整前的 `limit - used`。降额后即使已超限，仍允许净减或等量转交，批内先写接收方也可以。

| 普通调用 | 结果与状态 |
| --- | --- |
| 所有申请满足 | `result.ok` 为 `true`。表有变化时只提交一份增量，`delta.change.kind` 为 `usage`，`delta.change.update` 只列变动项。全部同值时 `delta` 为 `null` |
| 任一额度不足 | `result.ok` 为 `false`，`delta` 为 `null`，整批保持原状。`result.reasons` 按额度列出 `kind: 'quota'`、`name`、调整前的 `used`、`limit` 和整批净增量 `amount`（超出安全整数范围时为十进制字符串） |
| 票据无效或重复、额度未定义、用量不是正安全整数 | 抛错，整批不变。票据副本、跨实例或已结算的票据都无效 |

等量转交需要双方都在运行。要让待发项使用额度，先归还再由宿主选择；归还不为指定任务预留。余额不足时由宿主决定何时重试。见[降额后转交在途占用](../../workflows/README.md#降额后转交在途占用)。

## 单操作预演

预演直接返回 `Delta | null`，不改变任务图、占用、票据或 `revision`。非空预演的 `identity` 为 `null`，描述拟发生的变化；返回 `null` 表示没有变化可提交。连续试多步时用[分支](#快照与分支)。

将 `{ preview: true }` 作为最后一个参数。默认选择用 `state.select(undefined, { preview: true })`，指定策略时用策略替换 `undefined`。结算用 `state.settle(ticket, ok, { preview: true })`。调整占用时用 `state.setUsage(ticket, uses, { preview: true })` 或 `state.setUsage(requests, { preview: true })`；余额不足与全部同值都返回 `null`，不提供拒绝原因。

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

提交返回 `{ result, delta }`。若预演选择时已调用策略，提交时不会再调用。派发时用提交所得的 `result` 票据，留历史时用提交所得的 `delta`，不能用预演对象代替其中任何一个。见[选择预演示例](../../workflows/restore.ts)。

## 快照与分支

恢复和推演都建立新实例，保留已有在途执行的身份和占用。新实例有自己的票据。

1. **保存**：`snapshot()` 返回可 JSON 往返的版本化数据。宿主保留该快照及其后连续的非空增量，另存外部请求对应的 `id` 和 `run`。`run` 是不透明字符串，应完整保存。
2. **恢复**：`State.restore(snapshot, deltas?)` 接收 JSON 解析后的数据。省略增量时回到快照时点；提供时从该快照按顺序续接，不重跑策略或外部任务。恢复保留已记录的 `run`，重建索引、互斥和额度占用。
3. **核对回执**：确认外部结果对应同一次执行，再用 `ticket(id, run)` 取当前实例的在途票据，见[在途票据与恢复](#在途票据与恢复)。

快照与增量的格式版本 `version` 均须为 `1`，与每次提交递增的 `revision` 分开。快照必须包含修订号 `revision`、状态身份 `identity` 和内容摘要 `checksum`。恢复时校验摘要，并按[快照校验规则](../../src/model.ts)检查引用、状态和执行身份。已执行任务要求的开关可以关闭，但必须存在于快照中；尚未执行的任务可以等待未定义的开关。

只续接同一条历史：每个增量的 `baseRevision` 和 `baseId` 须分别匹配前一状态的 `revision` 和 `identity`。无效输入抛错，原实例不变。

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

`ticket(id, run)` 返回 `null` 表示没有匹配的在途执行。此时应核对外部记录，不能只凭任务 ID 结算或重发。要观察原票据、分支票据与恢复实例的区别，运行[改边与在途恢复](../../workflows/README.md#改边与在途恢复)。
