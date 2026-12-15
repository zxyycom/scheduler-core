# scheduler-core

`scheduler-core` 是可嵌入的 TypeScript 调度内核。[State](src/state.ts) 管理一张可在运行中编辑的任务图，按依赖、开关、互斥锁和额度选择任务并记录占用。宿主串行调用同一实例，可并行执行已选任务，负责派发、核对回执和保存状态。

## 从一次选择开始

用 Node 24 在仓库根目录运行以下示例（保存为 `example.ts` 后执行 `node example.ts`），无需安装依赖。同一批任务中，`publish` 虽排在前面，仍要等 `prepare` 成功。

```ts
import { State } from './src/state.ts';

const state = new State();
state.edit({ add: [
  { id: 'publish', dependsOn: ['prepare'] },
  { id: 'prepare' },
] });

const { result: ticket } = state.select();
console.log(ticket?.id); // 'prepare'
if (ticket) state.settle(ticket); // 模拟宿主收到成功结果
console.log(state.eligible()); // ['publish']，等待宿主再次选择
```

`eligible()` 只列候选。`select()` 返回票据时，内核已将任务记为在途，并按声明占用资源。宿主拿票派发，收到回执后用原票据结算。`result` 为 `null` 只表示本次未选中，任务图可能还有待发项。

## 接入与调试

| 要做什么 | 入口 |
| --- | --- |
| 声明任务、调整前置或暂停一批任务 | [编辑任务图](docs/resources/state.md#编辑任务图) · [控制与清理](docs/resources/state.md#控制与清理) |
| 定位受阻原因、限制并发或调整在途额度 | [查询与诊断](docs/resources/state.md#查询与诊断) · [准入与结算](docs/resources/state.md#准入与结算) · [运行中调整占用](docs/resources/state.md#运行中调整占用) |
| 预演操作、保存变化或恢复在途任务 | [单操作预演](docs/resources/state.md#单操作预演) · [操作结果与状态增量](docs/resources/state.md#操作结果与状态增量) · [快照与分支](docs/resources/state.md#快照与分支) |
| 对照脚本观察候选、占用和回执 | [手动工作流](workflows/README.md) |

## 设计与来源

调度需求最初来自静态检查工具 [vibe-check](docs/resources/vibe-check.md)：多项检查共享额度，需要比较不同执行顺序。常驻服务还会在执行中收到新任务，因此本库按组校验变更，保留已派发任务的身份和占用。

| 设计问题 | 决策依据 |
| --- | --- |
| 任务已发出，图和占用还能怎样变？ | [在线改图](docs/decisions/261214-rebuild-for-dynamic-graphs.md)与[宿主驱动、按声明调整占用](docs/decisions/261215-adjust-running-usage.md) |
| 哪些变化可以保存，哪些只能在原实例提交？ | [状态增量与预演](docs/decisions/261214-return-state-deltas-to-host.md) |
| 怎样从任务声明找到下一项？ | [关系反查](docs/decisions/261214-share-sparse-relation-index.md)、[就绪排序与实时准入](docs/decisions/261215-select-by-declared-constraints.md)、[受阻项的延迟复查](docs/decisions/261214-defer-blocked-candidates.md) |

历史参考：[接口走查（8a788a4）](docs/resources/state-walkthrough.md) · [用本仓历史复跑准入实验](docs/resources/replay-admission.md)。
