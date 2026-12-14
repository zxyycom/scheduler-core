# scheduler-core

`scheduler-core` 是可嵌入的 TypeScript 调度内核。一个 [State](src/state.ts) 管理一张可在线编辑的任务图，决定哪些任务能运行并记录在途占用。宿主串行调用它，可以并行执行已选任务，负责实际派发、保存和对账。

## 从一次选择开始

在本库根目录用 Node 24 直接引用源码。下面同批加入两项任务，`publish` 虽然写在前面，仍要等 `prepare` 成功。

```ts
import { State } from './src/state.ts';

const state = new State({ limits: { submit: 1 }, conditions: { A: true } });
state.edit({ add: [
  { id: 'publish', dependsOn: ['prepare'], requires: ['A'], uses: { submit: 1 } },
  { id: 'prepare' },
] });

const { result: ticket } = state.select();
console.log(ticket?.id); // 'prepare'
if (ticket) state.settle(ticket); // 模拟宿主收到成功结果
console.log(state.eligible()); // ['publish']，等待宿主再次选择
```

`eligible()` 只查看候选。`select()` 选中时立即占用所需额度，宿主用返回的原票据结算。票据为 `null` 表示没有候选或策略主动等待。宿主根据条件变化和回执决定何时再选。

## 按操作查阅

| 宿主的问题 | [State 操作参考](docs/resources/state.md) |
| --- | --- |
| 如何读取 `result`？哪些 `delta` 值需要保存？ | [操作结果与状态增量](docs/resources/state.md#操作结果与状态增量) |
| 已有任务运行时，怎样追加、替换前置或重排？ | [编辑任务图](docs/resources/state.md#编辑任务图) |
| 暂停一批任务、关闭共享开关和停止任务有什么区别？ | [控制与清理](docs/resources/state.md#控制与清理) |
| 查得到任务，为什么选不到？谁还在占用额度？ | [查询与诊断](docs/resources/state.md#查询与诊断) |
| 怎样调额、指定选择策略或报告失败？ | [准入与结算](docs/resources/state.md#准入与结算) |
| 怎样预演一次操作，确认后再提交？ | [单操作预演](docs/resources/state.md#单操作预演) |
| 怎样从快照续接增量，或独立推演多步？ | [快照与分支](docs/resources/state.md#快照与分支) |
| 恢复后怎样结算原来的执行？ | [在途票据与恢复](docs/resources/state.md#在途票据与恢复) |

## 调试与设计依据

| 目的 | 阅读入口 |
| --- | --- |
| 手动观察调度 | [工作流命令与观察点](workflows/README.md)涵盖重复回执、策略等待和在途恢复 |
| 理解宿主与内核的分工 | [被动调度](docs/decisions/261214-keep-scheduling-in-passive-state.md)、[在线改图](docs/decisions/261214-rebuild-for-dynamic-graphs.md)、[状态增量与预演](docs/decisions/261214-return-state-deltas-to-host.md) |
| 查已采用的索引设计 | [双向稀疏索引](docs/decisions/261214-share-sparse-relation-index.md)负责关系反查，[有序就绪索引](docs/decisions/261214-derive-ordered-ready-index.md)加速选择 |
| 评估候选优化 | [动态准入综合实验](docs/investigations/261214-integrate-admission.md)说明何时能跳过整组等待项、何时仍须逐项检查。实验原型仅供复核 |
| 回查历史依据 | [接口走查（8a788a4）](docs/resources/state-walkthrough.md)、[vibe-check 来源与反例](docs/resources/vibe-check.md) |
