# scheduler-core

`scheduler-core` 是可嵌入的 TypeScript 调度内核。一个 [State](src/state.ts) 管理一张可在线编辑的任务图，决定哪些任务可以运行，记录各项资源的持有者。宿主串行调用同一实例，可以在调用之外并行执行已选任务，并负责保存状态和核对外部回执。

最初的需求来自静态检查：一组检查共享调度额度，还要能比较不同执行顺序。常驻服务还会在运行中收到新任务。为保留已派发任务的身份和占用，本库允许[按组编辑任务图](docs/decisions/261214-rebuild-for-dynamic-graphs.md)，由宿主驱动执行。

检出本仓即可运行示例和工作流。内核只用 Node.js 内置模块。复核历史实验时，使用本仓的完整 Git 历史和各报告标明的版本。

## 从一次选择开始

在本库根目录用 Node 24 直接引用源码，无需安装依赖。下面同批加入两项任务，`publish` 虽然写在前面，仍要等 `prepare` 成功。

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

`eligible()` 只列出当前可选项。`select()` 选中一项就把它记为在途，同时取得全部所需的互斥锁和具名额度。宿主拿到票据后派发任务，收到回执后用原票据结算。`result` 为 `null` 只表示这次没有选中任务，宿主根据条件变化、新任务或回执决定何时再选。

## 按操作查阅

| 宿主的问题 | [State 操作参考](docs/resources/state.md) |
| --- | --- |
| 如何读取 `result`？恢复时要保存哪些 `delta`？ | [操作结果与状态增量](docs/resources/state.md#操作结果与状态增量) |
| 已有任务运行时，怎样追加、替换前置或重排？ | [编辑任务图](docs/resources/state.md#编辑任务图) |
| 暂停一批任务、关闭共享开关和停止任务有什么区别？ | [控制与清理](docs/resources/state.md#控制与清理) |
| 查得到任务，为什么选不到？谁还在占用额度？ | [查询与诊断](docs/resources/state.md#查询与诊断) |
| 怎样限制并发、选择任务或报告失败？ | [准入与结算](docs/resources/state.md#准入与结算) |
| 如何用 `setUsage` 归还、追加或转交在途额度？ | [运行中调整占用](docs/resources/state.md#运行中调整占用) |
| 怎样预演一次操作，确认后再提交？ | [单操作预演](docs/resources/state.md#单操作预演) |
| 怎样从快照续接增量，或独立推演多步？ | [快照与分支](docs/resources/state.md#快照与分支) |
| 恢复后怎样结算原来的执行？ | [在途票据与恢复](docs/resources/state.md#在途票据与恢复) |

## 调试与设计依据

按问题选一条[手动工作流](workflows/README.md)，对照候选、在途占用和回执看中间结果。例如，[降额后转交在途占用](workflows/README.md#降额后转交在途占用)对比整批拒绝、等量转交和恢复后的结算。

| 设计问题 | 决策依据 |
| --- | --- |
| 任务已发出，图和占用还能怎样变？ | [在线改图](docs/decisions/261214-rebuild-for-dynamic-graphs.md)与[宿主驱动、按声明调整占用](docs/decisions/261215-adjust-running-usage.md) |
| 哪些变化可以保存，哪些只能在原实例提交？ | [状态增量与预演](docs/decisions/261214-return-state-deltas-to-host.md) |
| 怎样从任务声明找到下一项？ | [关系反查](docs/decisions/261214-share-sparse-relation-index.md)、[就绪排序与实时准入](docs/decisions/261215-select-by-declared-constraints.md)、[受阻项的延迟复查](docs/decisions/261214-defer-blocked-candidates.md) |

回查形成时的证据：[动态准入原型对照](docs/investigations/261214-integrate-admission.md)、[接口走查（8a788a4）](docs/resources/state-walkthrough.md)、[vibe-check 来源与反例](docs/resources/vibe-check.md)。
