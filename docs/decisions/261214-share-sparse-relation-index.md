---
title: 任务查询与调度共用一套双向稀疏索引
id: 261214-share-sparse-relation-index
status: active
alignment: aligned
createdAt: 2026-12-14T03:47:25Z
purpose: 让关系反查、批量操作、统计和调度使用一致的成员信息。
background: 逐项扫描不利于反查，维护多份成员表又容易在动态改动后产生分歧。
decision: 按关系维护正向声明和反向成员，按需检查当前准入；排序只加速访问，不另定成员资格。
tags:
  - dynamic-graph
  - indexing
  - scheduling
relations: []
---

## 目的

让“哪些待发任务引用站点 S”在查询、统计、批量控制和调度中指向相同成员，同时保留“此刻能否发出”这一独立判断。

## 背景

只有正向声明时，按任务查条件和额度很直接，反查某个条件影响了谁却要扫描待发项。让每个调用方各自维护反向名单，会使同一次变更需要更新多套成员信息。

旧仓 `zxyycom/vibe-check` 的 `f43226c29838141e687167babde0eeac4de38f05` 提供以下依据：

- `261015-audit-scheduler-incremental-state-model`（`docs/investigations/audit-scheduler-incremental-state-model.md`）梳理了反向关系如何把更新缩小到相关成员。这是静态图的操作量分析，不是本库的性能测量。
- `261017-evaluate-scheduler-shared-condition-state`（`docs/investigations/evaluate-scheduler-shared-condition-state.md`）区分共享判断与逐项结算的成本。共享一个开关并不能消除任务各自的状态变化，也不足以证明所有关系都应分组。
- `261017-evaluate-scheduler-delta-overlay-materialization`（`docs/investigations/evaluate-scheduler-delta-overlay-materialization.md`）中，延后固化减少了写回，却增加了旧增量条目的复制。见[原实验与适用范围](../resources/vibe-check.md#为什么没有默认采用通用增量覆盖层)。

## 决策

- 采用: 由 `State` 维护一套双向稀疏索引。正向保存任务声明，反向按关系种类和目标定位引用者，只为存在的关系维护成员。查询、统计、批量操作和调度共用这些成员，排序结构只加速访问，不决定资格。
- 声明发生变化时，先校验，再一并更新正向声明、反向差异和受影响的成员；拒绝时都不变。调用方不用另行登记或通知。关闭 S 只改变共享值，把任务从 S 改到 T 才需要移动反向成员。
- 引用者不等于占用者或合法候选。查找引用 S 的待发任务，取引用者与待发成员的交集；批量操作先固定命中 ID，准入仍按当时的前置、条件和可用额度检查。
- 不默认叠加通用增量覆盖层。只有实测表明重复写入的收益能抵消复制、反查与枚举成本时才重议。具体容器和查询签名不是这项取舍的前提。
- [State](../../src/state.ts) 按声明差异更新反向关系，以状态成员集同时支撑筛选和选择，依赖失败沿反向关系传播。选择仍需检查当下可用性。对齐依据见[改边、整组拒绝、批量暂停和恢复走查](../resources/state.md#公开接口走查)，不据此宣称选择或完整查询具有固定成本。
