# State 操作参考

从 [src/state.ts](../../src/state.ts) 导入 `State` 及公开类型。调用同步完成，宿主对同一实例串行操作。下文示例均从仓库根目录运行，首次使用见[选择与结算示例](../../README.md#从一次选择开始)。

`pending` 和 `paused` 合称为**待发项**。判断能否派发分两步：

1. **就绪**：任务是 `pending`，`dependsOn` 指向的任务都已成功，`observes` 指向的任务都已结束。
2. **满足约束**：就绪项要求的开关全开、互斥锁都可用、每项额度都够。暂时不满足时仍是 `pending`，可用 [`diagnose(id)`](#查询与诊断) 查原因。超过容量见[初次超限模式](#初次超限模式)；与运行项竞争时还要看[排队次序](#动态排队)。

选中即转为 `running`，结算后为 `succeeded` 或 `failed`。待发项被停止时转为 `stopped`；若 `dependsOn` 指向的任务结束但未成功，待发项转为 `blocked`。这四种终态都能满足结束观察。

## 操作结果与状态增量

普通修改和 `apply` 返回 `{ result, delta }`。只读查询直接返回数据，[单操作预演](#单操作预演)直接返回拟提交的增量或 `null`。

- `result` 是操作结果。例如 `select().result` 是票据或 `null`，`settle(ticket).result` 表示回执是否受理。回执被拒时，`result` 为 `false`，外层对象仍为真值。
- `delta` 记录本次提交的变化。每次提交只推进一次 `state.revision`；无变化时 `delta` 为 `null`，修订号不变。改边也会推进修订号，执行身份另看票据的 `run`。

按 `delta.change.kind` 查看变化，如 `running` 记录选中的 `id` 和 `run`，`failed` 记录失败项和新阻断的下游。完整字段见 [Change 和 Delta](../../src/delta.ts)。保存顺序见[快照与分支](#快照与分支)。调用意图、未改变状态的尝试和外部回执证据由宿主另记。

## 编辑任务图

`new State()` 创建空图。用 `new State({ conditions, limits }, initial)` 设置[初始约束](#准入与结算)和[初次超限模式](#初次超限模式)。两个参数都可省略。

`add(task)` 等价于 `edit({ add: [task] })`。任务只必填 `id`，在同一张图中唯一。ID 和各类名称都用非空白字符串。其余字段按需组合：

| 字段 | 含义 |
| --- | --- |
| `dependsOn` | 任务 ID 数组，全部成功才可选。任一失败、停止或被阻断，待发下游转为 `blocked`，沿依赖继续传播 |
| `observes` | 任务 ID 数组，只等全部结束，不要求成功 |
| `requires` | 共享开关名数组，全部开启才可选。未定义的开关视为关闭 |
| `mutex` | 互斥名数组，同名只能有一个在途持有者 |
| `uses` | 已定义的额度名到正安全整数的映射，默认 `{}`。待发时是初始需求，运行时是[当前占用](#运行中调整占用) |

`edit({ add, update, remove })` 的三个列表均可省略。`add` 传新任务，`update` 传带 `id` 的字段补丁，`remove` 传 ID。只有待发项可以更新或移除。要同时指定位置，传入 [`move` 和 `revision`](#调整准入顺序)。

更新时，省略字段表示保留原值。数组和额度表整体替换，清空分别传 `[]` 和 `{}`。补丁中显式传 `undefined` 会使整批失败，错误指出字段路径，如 `edit.update[0].requires`。

`update` 中的 `dependsOn` 和 `observes` 也可以只传差异。例如 `state.edit({ update: ids.map(id => ({ id, observes: { add: ['main'] } })) })` 为每个目标追加一次观察，增量也只记录这些差异。两种字段都可在同一次编辑中组合使用：

- `{ remove: ['old'], add: ['new'] }` 先按次数从头移除匹配的引用，再按所给顺序追加。移除多于已有次数、同一字段又加又删同一个目标，整组拒绝。只改一侧时可省略另一侧。
- 这两列保留重复引用，不是集合。再次提交 `add` 会再加一次，重试可传原始 `revision` 防止重复生效。内核按引用次数推进就绪，反查只列一次任务 ID。
- 直接维护原反向索引；正向声明仍为不可变数组，更新会复制受影响的列。验环、就绪刷新和必要的队序修复也有成本；[对照工作流](../../workflows/bulk.ts)的引用数和增量字节不代表总耗时。

单项追加只能引用已登记的任务。同组允许前向引用，按整组变更后的图校验，合并依赖与观察两类边查环。重复或冲突的 ID、悬空引用、环、未知额度或不允许编辑的状态会使整组抛错，原图和占用不变。

以下示例一次替换前置并移除旧前置：

```ts
import { State } from './src/state.ts';

const state = new State();
state.add({ id: 'old' });
state.add({ id: 'job', dependsOn: ['old'] });
const { result } = state.edit({
  add: [{ id: 'new' }],
  update: [{ id: 'job', dependsOn: ['new'] }],
  remove: ['old'],
});
console.log(result.removed); // ['old']
console.log(state.query({ dependsOn: 'new' })); // ['job']
console.log(state.eligible()); // ['new']
```

`add` 和 `edit` 返回的 `result` 中，`changed` 列出 `add` 和 `update` 指定的 ID（含同值更新）以及[工作限制](#控制与清理)实际变化的 ID，不重复列出。`removed` 列出移除项，`blocked` 列出本次阻断项。判断是否实际改图看 `delta`。

换入已失败的前置是合法编辑：依赖它的待发项立即转为 `blocked`，只观察它结束则这条关系已满足。同一前置向多个直接下游传播阻断时，按下游的加入顺序处理。

## 调整准入顺序

要改变**先尝试谁**，移动申请。要等另一项成功或结束，声明 `dependsOn` 或 `observes`。只要两端都待发，这两种关系都要求前置排在前面。初次获配后任务离队，在途票据上的[调额申请](#动态排队)有自己的位置。

调用 `admissionQueue()` 取得 `{ revision, entries }`。`entries` 依次列出全部 `pending` 和 `paused` 申请。前置未齐、暂停或余量不足的申请保留位置，后项仍可补位。终态 `blocked` 已离队。

| 申请 | 作为目标或锚点时只传这些身份字段 |
| --- | --- |
| 待发项 | `{ kind: "start", id }` |
| 原票上的调额 | `{ kind: "usage", id, run, requestId }` |

每行另有 `status` 和 `reasons`。初次申请列出未满足的[任务约束](#查询与诊断)，调额申请说明是否暂停、各池余量是否足够净增。恢复时还可标出[暂时无法交付的申请](#接收方还未接回时)。

按查询结果构造 `move` 数组，连同本次查询的 `revision` 传给 `edit`。每步传 `target`，用 `before` 或 `after` 指定一个锚点。下面在登记 C 时把它放到 B 前面，保留 A → C 的成功依赖：

```ts
import { State } from './src/state.ts';

const state = new State();
state.edit({ add: [{ id: 'A' }, { id: 'B' }] });
const { revision } = state.admissionQueue();
const delta = state.edit({
  revision,
  add: [{ id: 'C', dependsOn: ['A'] }],
  move: [{ target: { kind: 'start', id: 'C' }, before: { kind: 'start', id: 'B' } }],
}, { preview: true });
if (delta) state.apply(delta);
console.log(state.admissionQueue().entries.map(row => row.id)); // A C B
console.log(state.eligible()); // A B；C 还不能派发
```

- **只改图**：新增项默认追加到队尾。遇到前向引用或修改前置时，内核按最终关系调整到合法顺序。
- **显式移动**：按数组顺序执行，目标不能重复或以自身为锚点。移动保留暂停状态、现有占用和未移动项的相对次序。最后校验整个排列；若 C 仍在待发的 A 前面，整组抛错，原状态不变。只移动且最终次序未变时，普通调用返回 `delta: null`。
- **移动并同时限制工作**：只组合 `move` 和 `control` 时，即使没有换位，限制变化也会产生增量。需要实际换位才接受时，先预演并确认 `change.kind === 'graph'` 且 `change.move.length > 0`，否则放弃预演。
- **修订或身份失效**：例如查询后另有提交，或原调额已撤销又重新申请。整组被拒后重新查队，按当前身份和修订决定是否重试。

## 控制与清理

批量操作传入已登记且不重复的 ID 数组。`state.pause(state.query({ status: 'pending', requires: 'A' }))` 只暂停本次查出的成员。若要连后到任务一起限制，用 `state.setCondition('A', false)` 关闭它们共同要求的开关。

| 调用 | 效果与 `result` |
| --- | --- |
| `control({ pause, resume })` | 给待发或运行中的工作设置或解除限制，两个列表均可省略。等价于 `edit({ control: { pause, resume } })`，结果同 `edit` |
| `isPaused(id)` | 仅查询 `control` 施加的工作限制。没有该限制时返回 `false`，不代表当前申请可获配 |
| `pause(ids)`、`resume(ids)` | 只切换待发项自身的申请暂停，返回该来源实际变化的 ID。暂停不阻止依赖失败传播 |
| `stop(ids)` | 先将目标中的待发项一起转为 `stopped`，再向其他依赖者传播阻断。返回 `{ stopped, running, blocked }`。在途目标只列入 `running`，仍需结算；已结束项不重写 |
| `cleanup(ids)` | 只接受终态 `succeeded`、`failed`、`blocked`、`stopped`。组外仍有依赖或观察引用则整组拒绝；成功返回已清理 ID |

终态默认保留，后到任务可依赖或观察。`edit` 移除待发项或 `cleanup` 清理终态后，任务退出查询，ID 退役并随快照保存，在这张图中不能再引用或复用。宿主文件由宿主清理。

**限制工作和暂停申请是两个来源。** `control` 禁止启动或在任一池中增加占用，包括限制生效后新登记的调额，不改变已有占用、票据和队序。归还、撤销和结算仍可进行；工作结束或移除时清除其限制。待发项和未决调额的查询结果包括这两种暂停的共同效果；运行项本身仍为 `running`。

例如 `state.edit({ add: [{ id: 'new' }], control: { pause: ['new', 'old'] } })` 可在登记时一起限制新旧工作。也可以同组改边、带修订号移动。目标在最终图中须仍待发或在途，列表间也不能重复；一项无效就整组拒绝。`graph` 增量的可选 `control` 只列实际变化的 `pause` 和 `resume`。重复同一工作限制无变化；已暂停的申请再加工作限制则有增量。之后仅 `resume(['new'])` 不能解除工作限制，须用 `control({ resume: ['new'] })`。

## 查询与诊断

| 要查什么 | 调用与结果 |
| --- | --- |
| 单项声明与执行 | `get(id)` 返回 `{ task, order, status, run }` 或 `null`。`order` 是登记序号，移动后不变；`run` 在未执行时为 `null` |
| 完整尝试次序 | [`admissionQueue()`](#调整准入顺序) 返回当前修订和初次、动态申请的混合队列，不发票或记账 |
| 谁引用某对象 | `query(filter)` 返回按任务登记顺序排列的 ID（不是准入队列）；`count(filter)` 统计同一批成员。省略筛选时包含仍在图中的所有任务，包括终态 |
| 当前能选谁 | `eligible()` 返回可由 `select` 选择的初次任务 ID，不占用资源。有[动态排队](#动态排队)时只列排在首个可获配动态申请之前的候选 |
| 哪条约束未满足 | `diagnose(id)` 返回原因数组，空数组表示该任务自身约束满足，不代表排在动态申请之前。未知 ID 抛错 |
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

这两种设置的 `result` 均为 `undefined`，是否有变化看 `delta`。关闭开关或降低上限都保留在途占用。初次派发要求每个池都满足 `申请量 <= limit - used`。上限为零与余量为零的区别见[初次超限模式](#初次超限模式)。

**限制并发**：例如定义 `limits: { parallel: 2 }`，让组内每项从选中到结算一直持有 `uses: { parallel: 1 }`，该组就最多同时运行两项。`parallel` 是普通额度名，未声明它的任务不受此限制。`usage().running` 只统计在途数。

| 需要什么 | 调用与行为 |
| --- | --- |
| 只取初次票据 | `select()` 按[队列顺序](#调整准入顺序)选择。受阻项恢复后按原顺序竞争。若首个能获配的是动态申请则返回空结果 |
| 自行选择或等待 | `select(policy)` 将 `eligible()` 所列的全部 ID 按相同顺序交给同步策略。策略从只读数组中选一个 ID 或返回 `null`。非法选择或重入修改当前实例会抛错 |
| 同时处理初次和动态申请 | [`admit()`](#动态排队) 每次最多提交一次变更。检查 `delta` 和 `result`，不接收 `policy` |

按 `select` 的 `result` 决定下一步：

- **拿到票据**：任务进入 `running`，一次取得全部互斥锁和初始额度。宿主负责派发，并保留原票据 `{ id, run }` 以便结算。
- **返回 `null`**：本次未占用资源。没有可选项时策略不会被调用；有候选时策略也可[主动等待](../../workflows/README.md#等待还是补位)。宿主根据回执、条件变化或新增任务决定何时再选。

**结算**：`settle(ticket, ok = true)` 的 `ok` 表示执行是否成功，`result` 表示回执是否受理。本实例的在途原票据首次结算返回 `true`，任务转为 `succeeded` 或 `failed`，归还剩余占用和互斥。票据副本、其他实例的票据或重复回执返回 `false`。

### 初次超限模式

容量是 `limit`，余量是 `limit - used`。申请 1 份，容量为 1 但已用完，可以等归还；容量为 0，全部归还也不够。临时停发用开关或暂停，不要用降额代替。构造时的第二个参数 `initial` 决定谁处理**待发项**的超限：

| 模式 | 新增或修改初始需求、降低上限时 |
| --- | --- |
| `"strict"` | 新增或改出的超限需求使整次编辑抛错。降额时超限的待发项（含暂停项）转为 `stopped`；`limit` 增量的 `initialExceeded` 列出这些 ID，`blocked` 列出受阻下游。再扩容不复活 |
| `"auto"`（默认） | 只用 `select()` 时，允许超限声明等扩容。登记过动态申请后，后续编辑和降额按严格模式处理。仅调用 `admit()` 不会永久切换模式 |
| `"host"` | 宿主自行拒绝新超限需求、处理降额。内核仍检查额度名和派发余量，不自动停止初次超限项 |

**从 `select()` 切换到 `admit()`**：`auto` 下，待发项的超限记录会随快照保存。只扩容、不改需求，`select()` 可以在条件满足后发票；`admit()` 会先按记录停止这些待发项。要在统一准入下保留它们等待，用 `host` 并由宿主处理。各模式都保留已获配的在途票据，[动态申请的超限](#控制等待)另行处理。

## 组合换算

用 [compileResources](../../src/resources.ts) 固定本次采用的池名、组合关系与映射。每次输入逻辑需求，返回给任务的实际 `uses`。容量变化用 `setLimit` 处理，组合定义变化则为后续调用重新编译，保留原票据的换算规则。

```ts
import { compileResources } from "./src/resources.ts";

const limits = { gpu: 2, memory: 16, preview: 1 };
const demand = compileResources(limits, {
  preview: { render: 1 }, render: { gpu: 1, memory: 8 },
}, { gpu: "preview" });
const uses = demand({ gpu: 1, memory: 1 }); // preview: 1、gpu: 1、memory: 9
```

映射只作用一次，组合内部按原名展开。列在 `limits` 中的节点即使容量为零也计入自身；仅有组合定义的别名只换算。多个来源到同一池时累加，倍率和结果必须是正安全整数。编译时检查环、未知引用和空别名；换算不检查当前容量，也不扣减。宿主限制允许的映射，向 `State` 提交换算后的实际用量。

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

**整批准入**：先逐票检查本次是否在任一池增加占用。受[工作限制](#控制与清理)的票据不能接收增加量，即使同组有其他票据归还等量资源。各票均获准后，才对每个额度名分别计算 `净增量 = 批内新用量之和 - 批内原用量之和`，只检查净增为正的池。降额后即使已超限，仍允许净减或等量转交，批内先写接收方也可以。

`setUsage` 不入队，也不替宿主派发。使用统一准入时，先驱动 [`admit()`](#动态排队) 分配，再取余量。若未先分配，内核会为当前能获配的候选扣除竞争份额 `queued`，净增量须不超过 `limit - used - queued`。这是保守检查，不是实际记账。

| 普通调用 | 结果与状态 |
| --- | --- |
| 所有申请满足 | `result.ok` 为 `true`。表有变化时只提交一份增量，`delta.change.kind` 为 `usage`，`delta.change.update` 只列变动项。全部同值时 `delta` 为 `null` |
| 受限票据要求增加 | `result` 为 `{ ok: false, paused: true, reasons: [] }`，`delta` 为 `null`，整批不变 |
| 任一额度不足 | `result.ok` 为 `false`，`delta` 为 `null`，整批保持原状。`result.reasons` 按额度列出 `kind: 'quota'`、`name`、调整前的 `used`、`limit` 和整批净增量 `amount`（超出安全整数范围时为十进制字符串）；因竞争被拒时另有 `queued` |
| 票据无效或重复、额度未定义、用量不是正安全整数 | 抛错，整批不变。票据副本、跨实例或已结算的票据都无效 |

等量转交需要双方都在运行。要让待发项使用额度，先归还再由宿主选择；归还不为指定任务预留。余额不足时由宿主决定何时重试。见[降额后转交在途占用](../../workflows/README.md#降额后转交在途占用)。

## 动态排队

用 `queueUsage(ticket, target, requestId)` 提交完整目标。需要指定位置时，第三个参数换成 `{ requestId, revision, before }` 或 `{ requestId, revision, after }`，锚点与[移动申请](#调整准入顺序)相同。每张在途原票至多挂一份未决申请；在它结束前不能用 `setUsage` 改变原占用。宿主提供全图唯一的申请编号，检查 `result.status`：

- `pending`：登记成功，尚未获配。即使余量足够也要再驱动准入。默认按本次登记顺序与初次任务竞争，不继承原票的位置。
- `paused`：登记成功，但工作已有暂停限制且此次有正增量。纯归还不会因此暂停。
- `exceeded` 或 `deadlock`：净增加的池中有目标总量超容量，或新申请造成资源互等。拒绝不产生增量，不登记编号，不改原占用。票据无效、编号重复、额度未知等输入错误则抛错。

**宿主循环调用 `admit()`**。逐次处理并保存非空增量，直到 `delta === null`，再让立即调整使用余量。不为尚不能满足的申请积攒零散份额。

| `delta.change.kind` | `result` 与宿主操作 |
| --- | --- |
| `running` | 新票据，派发初次任务 |
| `granted` | 含 `requestId` 的申请记录。目标已记到原票，通知原执行继续；不再取票、扣减或派发 |
| `initialExceeded` | `result` 为 `null`，但已停止 `ids` 中的待发项并传播阻断。处理后继续选择，不能据此退出循环 |

```ts
import { State } from './src/state.ts';

const state = new State({ limits: { gpu: 1 } }, 'strict');
state.add({ id: 'job' });
const { result: ticket } = state.select();
if (ticket) {
  console.log(state.queueUsage(ticket, { gpu: 1 }, 'claim-1').result.status); // pending
  console.log(state.select().result); // null：select 只发初次票据
  const { result } = state.admit();
  if (result && 'requestId' in result) console.log(result.status); // granted
  state.settle(ticket); // 模拟原执行完成
}
```

### 接收方还未接回时

恢复时，若原执行还不能接收调额结果，把对应 `pending` 或 `paused` 申请的 `requestId` 放入不重复的数组 `deferred`。查队和准入时传同一组：

| 操作 | 调用 |
| --- | --- |
| 查顺序和受阻依据 | `state.admissionQueue(deferred)` |
| 预演一次准入 | `state.admit({ preview: true }, deferred)` |
| 直接准入一次 | `state.admit(undefined, deferred)` |

查队时，所列项的 `reasons` 增加 `{ kind: 'delivery' }`。按队列次序，只有原本能获配的暂缓项才为本次选择保留正净增量。后项因而受阻时，`quota` 原因中的 `queued` 表示这部分份额。它不计入 `used`，其他池或同池剩余份额仍可补位。

暂缓只对本次调用有效，申请状态保持不变。下次按接收方是否就绪重新确定清单。成功补位时，`running` 或 `granted` 增量的 `deferred` 只记录实际跳过的可获配申请号，供重放核验。

## 控制等待

| 目的 | 操作与边界 |
| --- | --- |
| 查申请 | `queuedUsage(requestId)` 查已登记记录，`queuedUsages()` 列出全部。按任务 ID 用 `pendingUsage(id)` 查未决申请（含暂停）；`pendingUsageIds(name)` 返回要净增该池的**任务 ID** |
| 暂停与恢复 | `pauseUsage(requestId)`、`resumeUsage(requestId)` 只修改该申请的暂停，不改变工作限制，原任务仍在运行。扩容不解除暂停。降额导致净增池的目标超限时，即使暂停也以 `exceeded` 结束，编号列在 `limit` 增量的 `exceeded` 中 |
| 撤销与竞态 | 宿主计时或接收事件后调用 `cancelUsage(requestId)`。先提交撤销则为 `cancelled`，不释放原占用；已经获配则仍返回 `granted`。控制操作的 `result` 是申请记录，查无记录为 `null`。已知申请在登记前就撤销，用 `recordCancellation(ticket, target, requestId)` 直接记录撤销 |
| 结算与清理 | 原票结算会撤销未决申请。清理终态任务时申请记录随之清理，已登记的编号退役，不能复用 |

**诊断停滞**：对持有并等待的申请，内核模拟可独立完成者归还，再逐步消除能继续的等待者。仅出现环不等于死锁。用 `setResident(ticket, true)` 标识不能假定会自行释放的长期持有者；它不能登记动态等待，有未决申请时也不能切换此标记。

`stalledUsages()` 的 `reason` 区分暂停（`paused`）、等待外部条件（`external`）、互等（`deadlock`）和受牵连的等待（`blocked`）。诊断只覆盖已声明的资源关系，不自动撤销旧申请或搜索联合交换。显式转交先解除相关等待，再用[批量调整](#运行中调整占用)。

## 单操作预演

预演直接返回 `Delta | null`，不改变任务图、占用、票据或 `revision`。非空预演的 `identity` 为 `null`，描述拟发生的变化；返回 `null` 表示没有变化可提交。连续试多步时用[分支](#快照与分支)。

将 `{ preview: true }` 传给操作的 `mode` 参数。统一准入用 `state.admit({ preview: true })`，有[暂缓交付的申请](#接收方还未接回时)时再传第二个参数。默认选择用 `state.select(undefined, { preview: true })`，指定策略时用策略替换 `undefined`。结算用 `state.settle(ticket, ok, { preview: true })`。调整占用时用 `state.setUsage(ticket, uses, { preview: true })` 或 `state.setUsage(requests, { preview: true })`；余额不足与全部同值都返回 `null`，不提供拒绝原因。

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

快照与增量的格式版本 `version` 均须为 `2`，与每次提交递增的 `revision` 分开。快照可选的 `suspended` 保存工作限制；任务和申请在快照中仅记录自身状态，组合后的有效状态应从恢复实例查询。没有工作限制的既有版本 2 快照和整列增量可继续读取。旧实现不识别新字段和改边差异，不可直接用它读取含这些变化的数据。

**从数值优先级版升级**：先用旧版排空并另存旧状态，再用新版创建空实例。新版拒绝旧快照、旧增量以及任务或补丁中的 `priority` 字段，包括 `0`。用[队列位置](#调整准入顺序)表达尝试次序。

恢复和推演都建立新实例，保留已有在途执行的身份和占用。新实例有自己的票据。

1. **保存**：`snapshot()` 返回可 JSON 往返的版本化数据。宿主保留该快照及其后连续的非空增量，另存外部请求对应的 `id` 和 `run`。`run` 是不透明字符串，应完整保存。
2. **恢复**：`State.restore(snapshot, deltas?, initial?)` 接收 JSON 解析后的数据。省略增量时回到快照时点；提供时按顺序续接，不重跑策略或外部任务。保留已记录的队列次序、`run`、占用和申请状态，重建索引。默认沿用快照的 `initialCapacity`，缺省为 `"auto"`。第三个参数只覆盖[初次超限模式](#初次超限模式)，例如 `State.restore(snapshot, [], "host")`。
3. **核对回执**：确认外部结果对应同一次执行，再用 `ticket(id, run)` 取当前实例的在途票据，见[在途票据与恢复](#在途票据与恢复)。

快照的 `admission` 保存完整待准入请求身份和顺序。恢复时校验状态身份 `identity`、内容摘要 `checksum` 和[引用、状态及执行身份](../../src/model.ts)。已执行任务要求的开关可以关闭，但必须存在于快照中；尚未执行的任务可以等待未定义的开关。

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
