# vibe-check 来源与反例

本页保留 `zxyycom/vibe-check` 静态调度器的来源、实验和反例，用于回查本库的设计依据。当前接口见 [State 操作参考](state.md)，核对当前行为按需运行[手动工作流](../../workflows/README.md)。[接口走查](state-walkthrough.md)只记录 `8a788a4` 的观察。

下文直接列出静态图的约束、反例和本库的处理方式。只有核对旧实现的原始代码时才需要另查公开工具 `vibe-check`。

## 旧仓定位

在原仓执行 `git show <提交>:<路径>`。下列代码格式的路径均相对原仓根目录。决策和调查用完整 ID 定位：去掉开头的六位日期和连字符，加 `.md`，分别在 `docs/decisions/` 和 `docs/investigations/` 下查找。已归档决策在 `docs/decisions/archive/`。

- **发布版本**：`@zxyycom/vibe-check@0.0.5` 对应标签 `v0.0.5`，提交 `a2737ff47b457e178f32fa1d89b435067c39ddf1`。`src/index.ts` 导出公开模拟入口 `createAdmissionGraph`。
- **资料版本**：本页引用的文档与附件取自较后的 `f43226c29838141e687167babde0eeac4de38f05`。两次提交的 `src/project-run/task-scheduler/` 目录相同。实验使用的代码版本另列。

| 原仓入口 | 用途 |
| --- | --- |
| `docs/guides/simulating-admission.md` | 从同一静态图比较假设选择，检查旧视图是否保持不变 |
| `docs/guides/scheduling.md` | 区分根并行上限、检查作用域的约束和策略主动等待 |
| `docs/development/scheduler.md` | 查准入、强制结算与真实执行循环的分工 |
| `docs/testing/cases/scheduler-runtime.md` | 定位旧用例，区分公开推演可观察的结果和须在宿主核对的行为 |

## 为什么改为按组校验

原仓归档决策 `260805-use-static-check-task-plans-with-shared-scheduling` 要求执行前验证并冻结计划，便于统一预算、预检依赖和确定取消边界。它后来归并到同样已归档的 `260815-execute-check-scopes-through-one-task-graph`。

在线追加时，重放选择可能让新来的高优先级项取代已经发出的任务。本库[保留已发出的执行，校验每组变更的最终图](../decisions/261214-rebuild-for-dynamic-graphs.md)。[改边走查](state-walkthrough.md#改边与批量控制)记录了同组前向引用获准、依赖与观察混合成环被拒的结果。

## 关系索引与共享条件

以下调查分析旧版静态图，供[双向稀疏索引决策](../decisions/261214-share-sparse-relation-index.md)对照。本库原型的操作计数见[动态准入调查](../investigations/261214-survey-dynamic-admission.md)。

- **反查**：`261015-audit-scheduler-incremental-state-model` 分析反向关系如何把更新范围缩小到相关成员。
- **共享**：`261017-evaluate-scheduler-shared-condition-state` 区分共享条件的判断和各任务的独立结算成本。

## 为什么没有默认采用通用增量覆盖层

`261017-evaluate-scheduler-delta-overlay-materialization` 基于 `313c3830aa3af33c76131614776134f6a9dc60a9`，比较先积累变化、达到阈值再写回的成本。

在 `docs/investigations/_resources/261017-evaluate-scheduler-delta-overlay-materialization/` 查 `README.md` 和 `metrics-node.json`。Node 24.18.0 的宽图点读样本（`shape=wide`、`read=point`、`n=2048`、`steps=2048`）记录如下：

| 变体 | 固化次数 `operations.flushes` | 复制旧增量条目数 `operations.copiedEntries` |
| --- | --- | --- |
| `overlay8` | 1,060 | 43,724 |
| `overlay32` | 258 | 166,786 |

这个样本中，提高阈值减少了写回，却增加了复制。[索引决策](../decisions/261214-share-sparse-relation-index.md)因此同时考虑复制、反查与枚举。样本只比较旧版操作次数，不能据此推断本库耗时或局部批处理的收益。

## 可回查的历史问题

以下两份调查都用 `d4dc896c01a373cf9c3e9709d744a86202373f18` 作为修正前的源码基线。它们解释了[按需观察工作流](../decisions/261214-observe-host-workflows-on-demand.md)为何关注中间结果。

- **首次候选**：`261016-correct-scheduler-seed-viability`。`source` 预准入失败，`doomed` 最终被阻断，但首次采样曾把它计为可行项。本库的[改边与在途恢复](../../workflows/README.md#改边与在途恢复)在结算前后分别看候选，区分成功依赖和结束观察。
- **逐次结算**：`261016-correct-scheduler-cancel-forced-settlement`。取消 `first` 和 `second` 后，`running` 的回执又触发对 `second` 的阻断。本库的[重复回执工作流](../../workflows/README.md#共享开关与重复回执)核对每次回收后的实际在途项，能看出只查最终结果会漏掉的重复释放。

## 旧版约束的适用范围

- **推演**：`260903-provide-immutable-admission-graph-state` 通过保留旧视图比较假设分支。旧版推演句柄不能控制真实执行。本库用 [`fork()`](state.md#快照与分支) 隔离分支。
- **额度**：`260906-enforce-static-named-resource-capacities` 要求一次取得全部额度，静态申请超过总量时拒绝定义。本库允许登记超过当前上限的需求，[选择时才检查余额](state.md#准入与结算)。原仓另设根并行上限。本库用任务声明的具名额度限制并发，选中后可[调整占用](state.md#运行中调整占用)。
- **策略**：`260903-adopt-invocation-scoped-custom-admission-strategy-authoring` 让策略表达偏好，旧宿主负责排空计划。判断本库能否补位时，先看策略实际收到的候选，再区分资源受限和[主动等待](../../workflows/README.md#等待还是补位)。

若要迁入源码，先核对具体文件、原仓 `LICENSE` 的版权及许可声明、第三方依赖与许可。
