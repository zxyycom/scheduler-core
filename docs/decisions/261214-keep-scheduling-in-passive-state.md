---
title: 由被动的 State 统一准入与结算，宿主负责执行和持久化
id: 261214-keep-scheduling-in-passive-state
status: active
alignment: aligned
createdAt: 2026-12-14T03:47:24Z
purpose: 让一次性检查和常驻服务共享同一套调度事实，同时各自控制何时执行、保存和继续。
background: 共享开关会反复变化，额度被在途任务持有，策略偏好和迟到回执都不能改变硬约束。
decision: 宿主串行操作 State；内核检查条件，原子占用和释放额度；策略只可选择合法项或等待。
tags:
  - admission
  - scheduling
  - state
relations: []
---

## 目的

让宿主能并行执行任务，又能从一次明确的状态变更判断谁已占用额度。无论谁选择任务，都不能让迟到回执释放别人的占用。

## 背景

一次性检查关心何时收尾，常驻服务还要等新任务或站点恢复。内核只知道图中发生了什么，无法从一次选中推断外部已受理，也无法从一次空选判断宿主应当退出。

旧仓 `zxyycom/vibe-check` 固定于 `f43226c29838141e687167babde0eeac4de38f05`，有两项理由仍适用：

- `260906-enforce-static-named-resource-capacities`（`docs/decisions/enforce-static-named-resource-capacities.md`）：只数任务无法表达不同用量；先占一部分再等另一部分会让任务相互等待。
- `260903-adopt-invocation-scoped-custom-admission-strategy-authoring`（`docs/decisions/adopt-invocation-scoped-custom-admission-strategy-authoring.md`）：策略可以表达偏好，不能接管调度。旧执行循环有排空责任，本库不把它的等待限制套给常驻宿主。

## 决策

- 采用: 以一个 [State](../../src/state.ts) 作为一张任务图的唯一调度事实。宿主串行调用它，调用顺序决定追加、开关变化、选择与结算的先后。宿主可以记录外部执行情况，但不另建一套队列或占用计数决定准入。
- `requires` 是可反复开关的共享条件。关闭只挡住新的选择，不结算任务、不撤回在途项。`uses` 是可计量的占用；选中即在图中开始，同时取得全部所需额度，任一不足都不占用。未声明该额度的任务不消耗它。
- 内核决定能否发出。默认跳过不可用项，选择最早可用项；同步策略只能从只读的合法 ID 中选一个，或返回 `null` 主动等待。非法选择和重入修改都拒绝。等待不预留额度，`null` 也不代表图已结束。
- 宿主负责实际派发、持久化、外部对账和再次调用。内核只按本实例发出的原票据结算一次，成功或失败都释放该次占用；重复或过期回执无效。结算不触发下一次派发。票据对象不是可持久化的恢复凭证，见[选择与结算示例](../../README.md#从一次选择开始)。
