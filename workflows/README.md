# 手动观察调度过程

在 `app/scheduler-core` 下用 Node 24 按需运行一条命令。对照下方预期读日志或打断点。脚本只模拟内存宿主，缺少继续观察所需的票据时会报错；正常退出仍需人工判断。

## 共享开关与重复回执

`node workflows/site.ts` 运行[正常回收和重送旧回执](site.ts)两组场景。A1、A2 共用开关 A，B1 使用开关 B，三项共用一个 `submit` 名额。

1. A1 发出后关闭 A，追加 B1。A1 仍在途，B1 等待名额。
2. 回收 A1 后应发出 B1，跳过仍关闭的 A2。
3. 恢复 A，对比两组日志。即使重送 A1 的回执，也应等到回收 B1 后才发出 A2。若 B1 和 A2 同时在途，单看 `settle` 返回 `false` 会漏掉错派。

把关闭 A 的 `setCondition` 改为传 `true`。回收 A1 后，先登记的 A2 应早于 B1 发出。

## 等待还是补位

`node workflows/policy.ts` 从相同初态运行[两种策略](policy.ts)。S1 占满 `submit` 时，两组策略都应只收到不占额度的 `local`。只等首选时返回 `null`，允许补位时发出 `local`。回收 S1 后，两组都应发出 S2。

把 `limits.submit` 改为 `2`，S1 在途时两组就能选到 S2。也可只把 `preferred` 改为 `local`，两组此时都会选它。

## 改边与在途恢复

`node workflows/restore.ts` 观察[从 JSON 恢复的在途任务](restore.ts)。`source` 在途时，给原本可选的 `publish` 加上成功依赖，同时追加只等结束的 `report`。改边后两项都应等待。

1. 恢复后用旧实例的票据结算应返回 `false`，`source` 仍在途。用原 `id` 和 `run` 向新实例取票。
2. 用新票据报告 `source` 失败。结算应被受理，第一次查看候选就应只有 `report`，`publish` 已阻断。把 `succeeded` 改成 `true`，两项都应可选。

这里的回执由脚本给出。实际受理、快照落盘与外部结果对账由宿主另行验证。
