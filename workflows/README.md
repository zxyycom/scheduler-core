# 手动观察调度过程

在 `app/scheduler-core` 下用 Node 24 按问题选一条命令，对照预期读日志或打断点。缺少继续观察所需的票据时脚本会报错；正常退出不代表行为正确。各例只模拟内存宿主，不验证上游受理、落盘或外部对账。参见 [State 操作参考](../docs/resources/state.md)和[按需观察的理由](../docs/decisions/261214-observe-host-workflows-on-demand.md)。

## 共享开关与重复回执

`node workflows/site.ts` 对比[正常回收和重送旧回执](site.ts)。A1、A2 共用开关 A，B1 使用开关 B，三项共用一个 `submit` 名额。看“宿主在途”：脚本按实际发出和回收记账，不从内核反查。

1. 发出 A1 后关闭 A，追加 B1。此时应选不到新任务，只有 A1 在途。
2. 回收 A1 后应跳过 A2，发出 B1。再开启 A，第二组额外重送 A1 的回执，结算应返回 `false`。
3. 两组都应只有 B1 在途，回收 B1 后才发出 A2。若 B1 和 A2 同时在途，即使重送返回 `false` 也发生了错派。

对照：只把 `setCondition('A', false)` 改为传 `true`。回收 A1 后，先登记的 A2 应早于 B1 发出。

## 等待还是补位

`node workflows/policy.ts` 从相同初态运行[两种策略](policy.ts)。S1 占用唯一的 `submit`，首选 S2 也需要它，`local` 不占额度。先看策略收到的候选，再对照策略返回值与实际选择。

| 时点 | 只等首选 | 允许补位 |
| --- | --- | --- |
| S1 在途 | 只收到 `local`，返回 `null`，不发出任务 | 只收到 `local`，发出 `local` |
| 回收 S1 后 | 收到 `local`、`S2`，应发出排第二的 `S2` | `local` 已在途，只收到并发出 `S2` |

等待组第一次返回 `null` 时有候选；第二次若发出队首 `local`，就没有按首选派发。对照：只把 `limits.submit` 改为 `2`，S1 在途时两组就应发出 S2。

## 改边与在途恢复

`node workflows/restore.ts` 观察[改边后从 JSON 恢复在途任务](restore.ts)。在 `source` 发出前分出一份推演图，两边分别选择同名任务。只保存和恢复原图。

1. `source` 在途时，给可选的 `publish` 加上成功依赖，同时追加只等结束的 `report`。改边后和恢复后收到回执前，候选都应为空。若恢复时丢了观察边，`report` 会提前出现，等结算后再看就分辨不出来。
2. 用推演分支的 `id`、`run` 向恢复实例取票应得到 `null`。原图的旧票据也不能直接结算，应返回 `false`，`source` 仍在途。用原图的完整 `id`、`run` 则应能取回恢复实例的票据。
3. 用取回的票据报告 `source` 失败，结算应返回 `true`，表示回执被受理。结算后首次查看候选就应只有 `report`，`publish` 已阻断。

对照：只把 `succeeded` 改为 `true`，两项都应可选，无阻断项。
