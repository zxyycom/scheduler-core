# vibe-check 来源与反例

回查旧调度器的设计背景、失败案例或代码来源时使用本页。本库取舍见[动态图重写决策](../decisions/261214-rebuild-for-dynamic-graphs.md)，可用接口见[使用说明](../../README.md)。

## 旧仓定位

旧版 `@zxyycom/vibe-check@0.0.5` 的公开模拟入口是 `createAdmissionGraph`。原仓 `zxyycom/vibe-check` 的 `v0.0.5` 指向 `a2737ff47b457e178f32fa1d89b435067c39ddf1`。下列资料固定于较后的 `f43226c29838141e687167babde0eeac4de38f05`，原仓执行 `git show <提交>:<路径>` 即可回查。两版的 `src/project-run/task-scheduler/` 目录无差异，不代表整包或文档相同。

| 原仓入口 | 用途 |
| --- | --- |
| `docs/guides/simulating-admission.md` | 构造同一初态，控制 `select` 与 `settle` 的顺序，检查旧视图 |
| `docs/development/scheduler.md` | 核对准入、强制结算及真实执行与推演的边界 |
| `docs/testing/cases/scheduler-runtime.md` | 定位原仓用例；分开记录公开推演能观察的事实和须由宿主验证的行为 |

## 为什么改为按组校验

`260805-use-static-check-task-plans-with-shared-scheduling`（`docs/decisions/archive/use-static-check-task-plans-with-shared-scheduling.md`）要求执行前验证并冻结计划。运行前知道全部任务时，这可统一预算、预检依赖和确定取消边界。后到项打破了这个前提。若新来的高优先级任务抢到原有空位，重放策略就可能推导出与宿主实际派发不同的在途集合。

本库保留统一预算和图完整性，改为[校验每组变更的最终图](../decisions/261214-rebuild-for-dynamic-graphs.md)。[本库走查](state.md#公开接口走查)分别验证了同组前向引用可接受、改边引入混合环时原状态不变。

## 为什么没有默认采用通用增量覆盖层

`261017-evaluate-scheduler-delta-overlay-materialization`（`docs/investigations/evaluate-scheduler-delta-overlay-materialization.md`）试图先积累变化，达到阈值后再写回基础结构。旧版宽图点操作中，阈值从 8 提至 32，固化次数从 1,060 降至 258，复制的旧增量条目却从 43,724 增至 166,786。附件位于 `docs/investigations/_resources/261017-evaluate-scheduler-delta-overlay-materialization/`，可从 `README.md` 和 `metrics-node.json` 回查。

这解释了为何[索引决策](../decisions/261214-share-sparse-relation-index.md)没有按写回次数选择通用覆盖层。旧实验不排除局部批处理的收益，也不能代替本库的性能测量。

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
