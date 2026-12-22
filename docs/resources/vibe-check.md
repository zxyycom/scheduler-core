# 调度器来源：vibe-check 的静态检查任务图

静态检查工具 `zxyycom/vibe-check` 需要让多项检查共享额度，并在同一张计划图上比较执行顺序。下面保留影响本库设计的约束和反例。接入本库见 [State 操作参考](state.md)，复核本库实验见[用本仓历史复跑准入实验](replay-admission.md)。

## 为什么改为按组校验

`vibe-check` 在执行前验证并冻结计划，以便统一预算、预检依赖和确定取消边界（归档决策 `260805-use-static-check-task-plans-with-shared-scheduling`、`260815-execute-check-scopes-through-one-task-graph`）。

在线追加或调整顺序时，宿主仍要按原票据接收已发出任务的回执。因此本库[保留已发出的执行，校验每组变更的最终图](../decisions/261214-rebuild-for-dynamic-graphs.md)。[改边走查](state-walkthrough.md#改边与批量控制)记录了同组前向引用获准、依赖与观察混合成环被拒的结果。

## 关系索引与共享条件

以下两项静态图调查供[双向稀疏索引决策](../decisions/261214-share-sparse-relation-index.md)对照。本库原型的操作计数见[动态准入调查](../investigations/261214-survey-dynamic-admission.md)。

- **反查**：`261015-audit-scheduler-incremental-state-model` 分析反向关系如何把更新范围缩小到相关成员。
- **共享**：`261017-evaluate-scheduler-shared-condition-state` 区分共享条件的判断和各任务的独立结算成本。

## 为什么没有默认采用通用增量覆盖层

`261017-evaluate-scheduler-delta-overlay-materialization` 基于 `313c3830aa3af33c76131614776134f6a9dc60a9`，比较先积累变化、达到阈值再写回的成本。

该调查附件 `metrics-node.json` 中，Node 24.18.0 的宽图点读样本（`shape=wide`、`read=point`、`n=2048`、`steps=2048`）记录如下：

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
- **额度**：`260906-enforce-static-named-resource-capacities` 要求一次取得全部额度，静态申请超过总量时拒绝定义。本库按[初次超限模式](state.md#初次超限模式)处理超出容量的声明，派发时检查余量。`vibe-check` 另设根并行上限；本库用任务声明的具名额度限制并发，选中后可[调整占用](state.md#运行中调整占用)。
- **策略**：`260903-adopt-invocation-scoped-custom-admission-strategy-authoring` 让策略表达偏好，旧宿主负责排空计划。判断本库能否补位时，先看策略实际收到的候选，再区分资源受限和[主动等待](../../workflows/README.md#等待还是补位)。

## 来源版本

- **工具发布版**：`@zxyycom/vibe-check@0.0.5`，标签 `v0.0.5`，提交 `a2737ff47b457e178f32fa1d89b435067c39ddf1`。公开推演入口为 `createAdmissionGraph`。
- **历史资料**：上述决策、调查和附件取自该工具的 `f43226c29838141e687167babde0eeac4de38f05`，静态调度器目录与发布版一致。实验基线以各段标注为准。
