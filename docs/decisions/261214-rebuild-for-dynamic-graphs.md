---
title: 从动态图重写，按能力取舍旧版行为
id: 261214-rebuild-for-dynamic-graphs
status: active
alignment: aligned
createdAt: 2026-12-14T03:47:24Z
purpose: 让运行中追加任务的宿主复用调度能力，同时允许新库和 vibe-check 独立优化。
background: 旧版在执行前冻结计划；后到任务和变化的条件无法用固定目录和逐步选择对照充分表达。
decision: 直接围绕在线变更设计，以业务需要的调度保证为准，不要求复刻旧接口、选择轨迹或内部实现。
tags:
  - compatibility
  - dynamic-graph
  - scheduling
relations: []
---

## 目的

一次性检查可以先给出全部任务，常驻服务可以在已有任务运行时继续追加。两者需要共享的是依赖、占用和结算的保证，而非某个宿主的任务模型和执行顺序。

## 背景

在 `zxyycom/vibe-check` 的 `f43226c29838141e687167babde0eeac4de38f05`，旧方案有两个不同的出发点：

- 历史决策 `260805-use-static-check-task-plans-with-shared-scheduling`（`docs/decisions/archive/use-static-check-task-plans-with-shared-scheduling.md`）用统一计划避免各检查自行并行造成超额。执行前冻结计划，便于一次查完整性、确定输出和取消边界。
- `260903-provide-immutable-admission-graph-state`（`docs/decisions/provide-immutable-admission-graph-state.md`）让推演和真实准入共用判断，保留旧视图即可分支。这解决了模拟器重复实现的问题，不等于推演句柄能修改正在运行的图。旧版 `@zxyycom/vibe-check@0.0.5` 的入口见[旧仓定位](../resources/vibe-check.md#旧仓定位)。

后到任务不在冻结目录里。每次重建目录再重放旧选择，会让在途占用依赖历史重演，还会把原策略当时的偏好误作新宿主必须遵守的约束。

## 决策

- 采用: 直接从可在线变更的图重写。按宿主需要逐项保留能力和反例，不以移植旧源码、先做静态兼容层或复现旧接口和逐步选择轨迹为前提。
- 对照的是可以区分对错的行为。例如追加任务不能丢失已有占用；前置失败时，要求成功的下游不能发出，只观察结束的下游可以继续。多个合法项之间选谁可以不同。
- 把完整性检查从“执行前冻结一次”移到[每批编辑](../resources/state.md#编辑任务图)的最终图。单项追加只能引用已登记项，同组任务可以前向引用；依赖与观察联合查环。这样既能同组替换前置，也不会暴露中间的悬空关系。拒绝后保留原图、顺序和占用。
- 已发出的执行是事实，不能让后来加入的高优先级项改写它。只编辑待发项，保留终态供后到任务引用，显式清理时保护组外引用。分支从已有事实推演，恢复从快照重建，二者都不重放历史选择。见[本库走查](../resources/state.md#公开接口走查)。
- `vibe-check` 可独立优化检查策略和接入方式。原仓保留业务取舍和历史验证；本库独立判断通用能力，既不自动追随旧仓变更，也不继承其验证结论。
