# vibe-check 来源与反例

回查旧调度器的设计背景、失败案例或代码来源时使用本页。本库取舍见[动态图重写决策](../decisions/261214-rebuild-for-dynamic-graphs.md)，可用接口见[使用说明](../../README.md)。

## 旧仓定位

旧版 `@zxyycom/vibe-check@0.0.5` 的公开模拟入口是 `createAdmissionGraph`。下表和文末路径相对于 `zxyycom/vibe-check` 的 `f43226c29838141e687167babde0eeac4de38f05`，在原仓执行 `git show <提交>:<路径>` 即可回查，不要求两个仓库相邻。

| 原仓入口 | 用途 |
| --- | --- |
| `docs/guides/simulating-admission.md` | 构造同一初态，控制 `select` 与 `settle` 的顺序，检查旧视图 |
| `docs/development/scheduler.md` | 核对准入、强制结算及真实执行与推演的边界 |
| `docs/testing/cases/scheduler-runtime.md` | 定位原仓用例；分开记录公开推演能观察的事实和须由宿主验证的行为 |

## 可回查的历史问题

以下是旧方案曾关注的问题，不是本库的功能清单、实现顺序或验收结果。

| 旧场景 | 值得追问的问题 |
| --- | --- |
| 前置失败，下游分别依赖成功或只观察结束 | 首次采样会不会把已阻断的依赖项也算作可行项？ |
| 同时申请两项额度，其中一项不足 | 会不会部分占用另一项？未申请这项额度的任务是否仍受旧版根上限约束？ |
| 受限作用域与普通候选同时等待 | 是全局上限收紧，还是策略主动等待？普通候选能否补位？ |
| 从同一旧视图选出不同任务 | 两条分支会不会互相影响或改写旧视图？图内开始能否证明外部已受理？ |
| 停止待发依赖链后再结算在途项 | 旧队首会不会重复阻断下游或重复释放额度？ |

## 容易遗漏的历史依据

- `260903-provide-immutable-admission-graph-state`，`docs/decisions/provide-immutable-admission-graph-state.md`：推演与实际准入使用相同判断，不等于旧版已支持图的在线编辑和序列化。
- `260906-enforce-static-named-resource-capacities`，`docs/decisions/enforce-static-named-resource-capacities.md`：多项额度同时取得，避免持有部分额度再等待其他额度。动态降额另验。
- `261016-correct-scheduler-seed-viability`，`docs/investigations/correct-scheduler-seed-viability.md`：终态相同也可能污染首次采样。
- `261016-correct-scheduler-cancel-forced-settlement`，`docs/investigations/correct-scheduler-cancel-forced-settlement.md`：只看二值结果会漏掉取消后的重复阻断。

旧仓结论只适用于当时的实现。若要迁入源码，先核对具体文件、原仓 `LICENSE` 的版权及许可声明、第三方依赖与许可。
