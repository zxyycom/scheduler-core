# State 操作参考

从[最短示例](../../README.md#从一次选择开始)开始。公开入口是 [src/state.ts](../../src/state.ts)，输入、返回类型及快照校验见 [src/model.ts](../../src/model.ts)。调用同步完成；无效的图变更会抛错，正常的空选与无效回执分别返回 `null` 和 `false`。

## 编辑任务图

`new State({ conditions, limits, maxParallel })` 的三个选项均可省略。`add(task)` 等价于 `edit({ add: [task] })`。一项任务只要求非空白字符串 `id`，其余字段按需组合：

| 字段 | 含义 |
| --- | --- |
| `priority` | 安全整数，默认 `0`。较大值优先，同级按首次加入顺序 |
| `dependsOn` | 任务 ID 数组，全部成功才可选。任一失败、停止或被阻断，待发下游转为 `blocked`，沿依赖继续传播 |
| `observes` | 任务 ID 数组，只等全部结束，不要求成功 |
| `requires` | 共享开关名数组，未开启的开关视为关闭 |
| `mutex` | 互斥名数组，同名只能有一个在途持有者 |
| `uses` | 额度名到正安全整数的映射。须先定义额度；申请量超过当前上限时等待 |

`edit({ add, update, remove })` 可组合新增声明、带 `id` 的字段补丁与移除 ID 列表。省略字段沿用旧值，传入数组或额度表会整项替换，清空用 `[]` 或 `{}`。例如改边、提高优先级并移除旧前置：

```ts
import { State } from './src/state.ts';

const state = new State();
state.add({ id: 'old' });
state.add({ id: 'job', dependsOn: ['old'] });
console.log(state.edit({
  add: [{ id: 'new' }],
  update: [{ id: 'job', dependsOn: ['new'], priority: 2 }],
  remove: ['old'],
}));
console.log(state.query({ dependsOn: 'new' })); // ['job']
console.log(state.eligible()); // ['new']
```

先解析组内引用，再按最终图联合检查依赖和观察边。重复或冲突的 ID、悬空引用、环、未知额度和非法状态都会使整组被拒绝。成功返回 `{ changed, removed, blocked }`，分别列出新增或更新项、移除项和新阻断项。只有 `pending`、`paused` 可更新或移除；改优先级不改变原加入顺序。

## 控制与清理

批量操作传入不重复的 ID 数组。例如 `state.pause(state.query({ status: 'pending', requires: 'A' }))` 先确定本次成员再暂停。之后追加的任务不在这批 ID 内；若要持续限制新任务，用共享开关。

| 调用 | 效果与返回 |
| --- | --- |
| `pause(ids)`、`resume(ids)` | 在 `pending` 和 `paused` 之间切换，返回实际变化的 ID。已在目标状态的项跳过。暂停不阻止依赖失败传播 |
| `stop(ids)` | 先将目标中的待发项一起转为 `stopped`，再向其他依赖者传播阻断。返回 `{ stopped, running, blocked }`。在途目标只列入 `running`，仍需结算；已结束项不重写 |
| `cleanup(ids)` | 只接受终态 `succeeded`、`failed`、`blocked`、`stopped`。组外仍有依赖或观察引用则整组拒绝；成功返回已清理 ID |

结算后默认保留终态，后到任务可依赖或观察。移除或清理后，任务查不到、不能再引用，ID 也不能在这张图中复用。已退役 ID 随快照保留。清理图内任务不删除宿主文件。

## 查询与诊断

| 要查什么 | 调用与结果 |
| --- | --- |
| 单项声明与执行 | `get(id)` 返回 `{ task, order, status, run }` 或 `null`。`run` 在未执行时为 `null` |
| 谁引用某对象 | `query(filter)` 返回按优先级和加入顺序排列的 ID；`count(filter)` 统计同一批成员。省略筛选时包含所有未清理项 |
| 当前能选谁 | `eligible()` 返回按默认顺序排列的合法 ID，不占用资源 |
| 为什么不能选 | `diagnose(id)` 返回原因数组，空数组表示此刻可选。未知 ID 抛错 |
| 谁在占用 | `usage()` 返回在途数 `running`、全局上限 `maxParallel`、各额度的 `quotas[name].used` 与 `limit`、互斥持有者 `mutex[name]` |

`filter` 可组合 `status` 和五类关系，每类关系填一个目标名，字段间取交集。例如 `query({ status: 'pending', uses: 'submit' })` 找出声明该额度的待发任务，即使额度不足也返回。重复引用不重复计数；同名开关、任务、互斥和额度分开查。

诊断按 `kind` 读取：`status` 给出当前状态；`dependsOn`、`observes` 给出前置 `id` 和 `status`；`condition` 给出关闭的 `name`；`mutex` 给出 `name` 和 `owner`；`global` 给出 `used`、`limit`；`quota` 另有 `name`、`amount`。可能同时出现多个原因。诊断是当下事实，不是对后续选择的预留。

## 准入与结算

- `setCondition(name, enabled)` 切换布尔开关。关闭只挡新派发，不把等待者标成失败。
- `setLimit(name, limit)` 定义或调整具名额度；`setMaxParallel(limit)` 限制所有在途任务数，包括未声明额度的任务。上限为非负安全整数，全局上限用 `null` 取消。降额不追撤，`used` 可暂时高于 `limit`。
- `select(policy?)` 只看本次可选项。没有候选时返回 `null`；有候选时同步策略只能返回其中一个 ID 或 `null`。返回其他 ID 或重入修改当前实例会抛错。选中即进入 `running`，一次取得所有互斥和额度。
- `settle(ticket, ok = true)` 有效时返回 `true`，转为 `succeeded` 或 `failed`，释放该执行的全部占用。若要分时释放，由宿主划分可分别结算的操作。内核不自动选择下一项。

## 快照与分支

1. `snapshot()` 返回可 JSON 往返的版本化数据。宿主另存外部请求与执行身份的对应关系，决定何时持久化。
2. `State.restore(data)` 从解析后的对象建立新实例，校验版本、引用、状态和执行身份，重建关系索引、互斥及额度占用。无效输入抛错，不修改原实例。
3. 将 `run` 作为不透明字符串完整保存。`ticket(id, run)` 只返回当前实例中匹配的在途票据，否则返回 `null`。字段副本、其他实例的票据和已结算票据均不能结算。见[恢复示例](../../README.md#在途票据与恢复)。
4. `fork()` 从当前状态建立独立分支。分支可调图、选择和假设结算，使用分支自己的票据。对同一在途项的分支结算不释放原实例的占用。宿主不要把推演结果当作真实派发。

## 公开接口走查

2026-12-14，使用 Node 24.20.0 对本地工作树中的 `State` 做内存走查。以下是观察到的中间结果，未接入真实执行器、存储或上游。

| 操作 | 观察 |
| --- | --- |
| A 依赖同组后列的 B，A 两次要求开关 S，B、C 也要求 S，另有同名任务 S。把 A 的要求改为 T | `get` 的声明随之改变；按 S 反查从 A、B、C 变为 B、C，计数从 3 变为 2；按 T 查到 A |
| 同组把 A 改回 S 并让 B 观察 A | 依赖与观察混合成环，整组被拒，前后快照相同，T 仍指向 A |
| 批量暂停按 S 查出的待发项，再恢复并成功结算 B | 暂停后 S 的待发计数为零，仅同名任务 S 可选。关闭 T 时 A 仍可反查但不可选，恢复 T 后高优先级 A 排首位 |
| A 占用一份 `submit`，上限降至零后 JSON 往返 | 恢复后仍占一份。原实例票据、字段副本、恢复实例重新取出的票据、重复交回依次得到 `false`、`false`、`true`、`false`。原实例的原票据仍可单独结算 |
| 分支内将前置判失败，原图上停止待发项并处理在途回执 | 分支中依赖项被阻断，观察项可选，原图仍占用资源。原图单独清理被引用前置被拒，连同已结束引用者整组清理成功，旧 ID 不可复用 |
