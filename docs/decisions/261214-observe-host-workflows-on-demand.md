---
title: 按需运行轻量宿主工作流，观察调度行为
id: 261214-observe-host-workflows-on-demand
status: active
alignment: aligned
createdAt: 2026-12-14T03:47:24Z
purpose: 让维护者能从发出、回收和下一次选择看出具体改动是否破坏调度约束。
background: 只比较终态或回执返回值会漏掉中间的重复释放；不同策略也可能产生不同的合法顺序。
decision: 把实现、用法和关键观察点一起交接；按问题选用内存工作流，不把这些脚本设为例行门禁。
tags:
  - scheduling
  - verification
  - workflows
relations: []
---

## 目的

让接手者能改动一个输入，从宿主看见的候选、发出和回收过程判断调度是否符合预期，并分清脚本能证明什么。

## 背景

旧仓 `zxyycom/vibe-check` 在 `f43226c29838141e687167babde0eeac4de38f05` 保留了两类反例：

- `261016-correct-scheduler-seed-viability`（`docs/investigations/correct-scheduler-seed-viability.md`）：最终结算相同，首次采样却把依赖已失败的任务计入可行项。
- `261016-correct-scheduler-cancel-forced-settlement`（`docs/investigations/correct-scheduler-cancel-forced-settlement.md`）：取消后旧队首再次阻断同一任务，只检查二值结果看不出重复效果。

这些反例说明要挑能暴露错误的中间时点，并不要求本库复制旧统计或取消机制。反过来，把某一次完整输出固定为答案，也会把不同策略的合法选择误报成故障。

## 决策

- 采用: 调度能力的实现、用法、设计理由和关键观察点一起交接。首次联调、排查问题或核对相关行为时，按[手动调试说明](../../workflows/README.md)选一个轻量内存宿主，控制输入和回执先后，对照具体预期读日志或打断点。
- 核对重复释放时，在[站点工作流](../../workflows/site.ts)比较正常回收与重送旧回执两组。即使旧回执返回 `false`，若 B1 仍在途时 A2 也拿到了唯一名额，仍是错派。核对策略时，在[策略工作流](../../workflows/policy.ts)先看候选；有合法的 `local` 时，等待首选和让它补位都可以成立。
- 这些脚本不接入统一运行器、例行检查、提交钩子或 CI。正常退出不证明行为正确，内存模拟也不证明真实站点受理或持久化成功。此取舍只针对这类调试工作流，不禁止针对具体风险编写测试，也不改变其他项目的验证规则。
