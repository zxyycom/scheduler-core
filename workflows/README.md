# 手动观察调度过程

在 `scheduler-core` 根目录用 Node 24 运行所选脚本，无需安装依赖。作为子模块使用时先进入内核目录。[组合与等待](#组合与等待)和[触发与唤醒](#触发与唤醒)带断言。其余脚本按下文对照日志中的中间结果，正常退出只表示脚本跑完；每节末尾的“对照”是单独改变一个条件后的预期。

`State` 脚本用内存宿主模拟派发和回执，把取票视为发出。实际接入时，取票只确认内核已记为在途；上游受理、持久化和重启后的对账由宿主验证。见 [State 操作参考](../docs/resources/state.md)与[观察范围](../docs/decisions/261214-observe-host-workflows-on-demand.md)。

## 组合与等待

- [`node workflows/relations.ts`](relations.ts)：核对[按位置暂停和结算](../docs/resources/relations.md)。在长短两路间切换许可，原图与恢复图中的共享工作都保持放行，不在 `changed` 中。需求方恢复许可时，工作自身的暂停仍有效。另验同一对端点换来源、部分解除、整组拒绝和预演过期。
- [`node workflows/bulk.ts`](bulk.ts)：给 32 个目标各追加一个观察对象。对比整列替换和[差异编辑](../docs/resources/state.md#编辑任务图)的输入引用数 `refs`、增量字节 `bytes`，核对正反查、队序和恢复。另验重复引用、整组拒绝、失败阻断、两种暂停叠加和降额后等量转交。
- [`node workflows/resources.ts`](resources.ts)：验证资源映射、汇合路径、循环、溢出与修订隔离。
- [`node workflows/queue.ts`](queue.ts)：核对[改图与移动](../docs/resources/state.md#调整准入顺序)、预演与重放、[初次超限模式](../docs/resources/state.md#初次超限模式)和调额。对照默认与策略选择、[暂缓交付](../docs/resources/state.md#接收方还未接回时)与暂停时的补位顺序。另验[清理任务和额度池](../docs/resources/state.md#控制与清理)：即使占用归零，组外终态声明或撤销回执仍能阻止整组清理。
- [`node workflows/waiting.ts`](waiting.ts)：核对[停滞原因](../docs/resources/state.md#诊断停滞)。对照常驻票等量接收前后、环外等待与多池互等。同池样本中，C、Y 和 X 都要净增 2 份 `p`，未持有 `p` 的 C 和 Y 参与互等，已持有 1 份的 X 只受牵连。另验[旧版登记重放](../docs/resources/state.md#快照与分支)：E 只等 C，E 空手时可重放 C 的登记，持有磁盘份额时则拒绝。

`queue.ts` 还核对[重试依据](../docs/resources/state.md#等待立即调整的重试机会)。GPU 余量 2，两项各竞争 1 份。预演撤销第二项不产生失效键；提交后再试，增 2 仍被拒，改为增 1 则成功。另验候选声明不变时跨修订复用依赖键；将 CPU 换成磁盘后，CPU 降额只命中旧依据，磁盘降额只命中新依据。

读 `queue.ts` 的单池争用输出时，区分唤醒后逐个重试（`retry`）、按登记顺序排空（`queued`）和整批移动后反序排空（`reverse`）。脚本断言各组的获配次序和最终零占用。先对齐 `grants`，再比较 `attempts`、`retries` 和候选检查数 `checks`。计数从初次取票后开始，`checks` 不衡量改序和保存成本。

## 触发与唤醒

`node workflows/triggers.ts` 用[合成时间和观测](triggers.ts)核对[触发器](../README.md#可选触发器)，不启动服务或等待真实时间。断言失败时命令非零退出。

- 连续运行和中途从 JSON 还原各自与预期轨迹比较，核对触发记录和下一时刻。例如巡检迟至第 16 分钟唤醒时，只补第 15 分钟，下一次仍在第 20 分钟。
- 用可控时钟模拟早醒与迟醒，并在重排、撤销和关闭后手动调用旧回调，检查宿主只收到有效唤醒。实际派发次数和落盘恢复由宿主另验。

## 共享开关与重复回执

`node workflows/site.ts` 对比[正常回收和重送旧回执](site.ts)。A1、A2 共用开关 A，B1 使用开关 B，三项共用一个 `submit` 名额。看“宿主在途”：脚本按实际发出和回收记账，不从内核反查。

1. 发出 A1 后关闭 A，追加 B1。此时应选不到新任务，只有 A1 在途。
2. 回收 A1 后应跳过 A2，发出 B1。再开启 A，第二组额外重送 A1 的回执，结算的 `result` 应为 `false`，`delta` 应为 `null`。
3. 开启 A 后再选，两组都应只有 B1 在途；回收 B1 后才发出 A2。若 B1 和 A2 同时在途，即使重送返回 `false`，也发生了错派。

对照：只把 `setCondition('A', false)` 改为传 `true`。回收 A1 后，先登记的 A2 应早于 B1 发出。

## 等待还是补位

`node workflows/policy.ts` 从相同初态运行[两种策略](policy.ts)。S1 占用唯一的 `submit`，首选 S2 也需要它，`local` 不占额度。先看策略收到的候选，再对照策略返回值与实际选择。

| 时点 | 只等首选 | 允许补位 |
| --- | --- | --- |
| S1 在途 | 只收到 `local`，返回 `null`，不发出任务，无增量 | 只收到 `local`，发出 `local`，有增量 |
| 回收 S1 后 | 收到 `local`、`S2`，应发出排第二的 `S2` | `local` 已在途，只收到并发出 `S2` |

对照：只把 `limits.submit` 改为 `2`，S1 在途时两组就应发出 S2。

## 调额与改锁

`node workflows/admission.ts` 观察[默认选择如何跳过受阻的队首](admission.ts)。脚本在 [`auto` 模式](../docs/resources/state.md#初次超限模式)下只用 `select()`，因此降至零后仍能等扩容。`large` 移到队首，需要两份 `submit`；`small` 只要一份。两项都要求开关 A 和互斥锁 `writer`。

| 观察时点 | 预期结果 | 区分的行为 |
| --- | --- | --- |
| A 关闭、额度 2，再改为 A 开启、额度 0 | 两次均为 `null` | 开关和额度各自都能阻止派发 |
| 恢复两份额度，预演选择 | `large`，实际在途数为 0 | 显式移动改变队列次序，预演不派发 |
| 降至一份，实际选择 | `small` | 排在前面的大额任务不能挡住小额任务 |
| 上限升到 3，分支把 `large` 的锁从 `writer` 改为 `backup` | 改前 `null`，改后 `large` | 余额够两份，仍须等锁或换锁 |
| 原图回收 `small` | 回收前 `null`，回收后 `large` | 分支改锁不影响原图，结算后锁可用 |

对照：只把 `expanded` 改为 `2`。分支改锁后仍只剩一份，应空选；原图回收后有两份，仍能选中 `large`。

## 降额后转交在途占用

`node workflows/usage.ts` 观察[在途额度转交](usage.ts)。A 占满三份 GPU 和一份 CPU，B 无需额度，也能取票。GPU 上限降至一份时保存快照。日志中的“版本”指 `revision`，此时为 4。

| 操作 | 看什么 |
| --- | --- |
| A 保留一份 CPU，把 GPU 减到两份 | `ok: true`，版本 5。两份仍超上限，净减应获准 |
| A 归还全部，B 申请三份 GPU | `ok: false`、`delta: null`，版本仍为 5。只报 GPU 不足（`used: 2`、`limit: 1`、`amount: 1`）。A 仍持有两份 GPU 和一份 CPU，B 为空表，`nextCPU` 仍不可选 |
| 先写接收方 B，再写只留 CPU 的 A | 预演后仍为版本 5，GPU 归 A。提交后 `ok: true`，版本 6。GPU 总量仍是两份，持有者从 A 变为 B |
| 从快照依次应用净减和转交的增量 | 版本 6，A 只占 CPU，B 只占 GPU。两个候选都应受阻，首次实际选择也应为空 |
| 依次结算 A、B | 结算 A 后只有 `nextCPU` 可选且应派发它，B 仍持有两份 GPU。脚本立即回收新票；结算 B 后才派发 `nextGPU`。各次结算应返回 `true`，最终两种用量均归零 |

对照：只把结算顺序从 `[a, b]` 改为 `[b, a]`。应先派发 `nextGPU`，此时 A 仍占 CPU；再结算 A 才派发 `nextCPU`。

## 改边与在途恢复

`node workflows/restore.ts` 观察[快照续接增量与单次预演](restore.ts)。在 `source`、`publish` 都待发时保存快照并分出推演图。两边分别选中 `source`，只保存原图的选择和改边两次增量。

1. `source` 在途时，给可选的 `publish` 加上成功依赖，同时追加只等结束的 `report`。从 JSON 恢复后，版本应与改边后相同，候选仍为空。在回执前查看，才能发现 `report` 是否因丢失观察边而提前可选。
2. 两边在分叉后分别选中 `source`，`id` 相同但 `run` 不同。用分支的 `id`、`run` 向恢复实例取票应得到 `null`。直接交回原图的旧票据应被拒绝且无增量，`source` 仍在途。用原图的完整 `id`、`run` 则应能取回恢复实例的票据。
3. 用取回的票据报告 `source` 失败。`result` 应为 `true`，表示回执被受理。结算后首次查看候选就应只有 `report`，`publish` 已阻断。
4. 预演选择 `report`，候选和版本应不变。提交后才拿到 `report` 的票据，在途列表应只有它，版本改变。从预演到提交只应看到一次“调用策略”。

对照：只把 `succeeded` 改为 `true`。结算后两项都应可选，无阻断项；提交仍应选中策略指定的 `report`。
