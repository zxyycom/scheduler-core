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

const ticket = state.select();
console.log(ticket?.id); // 'prepare'
if (ticket) state.settle(ticket); // 模拟宿主收到成功结果
console.log(state.eligible()); // ['publish']，等待宿主再次选择
```

`eligible()` 只查看候选。`select()` 选中一项就立即占用资源并返回票据。返回 `null` 表示当前没有候选或策略主动等待，不能据此判断整张图已结束。条件变化或收到回执后，由宿主决定何时再选。

## 按操作查阅

| 宿主的问题 | [State 操作参考](docs/resources/state.md) |
| --- | --- |
| 已有任务运行时，怎样追加、替换前置或重排？ | [编辑任务图](docs/resources/state.md#编辑任务图) |
| 暂停一批任务、关闭共享开关和停止任务有什么区别？ | [控制与清理](docs/resources/state.md#控制与清理) |
| 查得到任务，为什么选不到？谁还在占用额度？ | [查询与诊断](docs/resources/state.md#查询与诊断) |
| 怎样调额、指定选择策略或报告失败？ | [准入与结算](docs/resources/state.md#准入与结算) |
| 怎样恢复在途任务，或独立推演另一种结果？ | [快照与分支](docs/resources/state.md#快照与分支) |

## 在途票据与恢复

原实例用 `select` 返回的原票据结算。恢复后，宿主先核对外部结果与保存的执行身份，再用完整的 `id` 和 `run` 向新实例取票。下面模拟一次已确认的失败回执：

```ts
import { State } from './src/state.ts';

const state = new State();
state.add({ id: 'upload' });
const sent = state.select();
if (sent) {
  const restored = State.restore(JSON.parse(JSON.stringify(state.snapshot())));
  const current = restored.ticket(sent.id, sent.run);
  if (current) console.log(restored.settle(current, false)); // true：已受理失败回执
}
```

`ticket` 返回 `null` 表示没有匹配的在途执行。此时应核对外部记录，不能只凭任务 ID 结算或重发。恢复图内状态本身不会发出任务。

## 按需手动调试

按问题选择内存工作流：[共享开关与重复回执](workflows/README.md#共享开关与重复回执)、[等待还是补位](workflows/README.md#等待还是补位)、[改边与在途恢复](workflows/README.md#改边与在途恢复)。各节给出运行命令和人工观察点，无需安装依赖。

## 设计依据

设计取舍见[在线改图](docs/decisions/261214-rebuild-for-dynamic-graphs.md)、[内核与宿主的分工](docs/decisions/261214-keep-scheduling-in-passive-state.md)、[双向稀疏索引](docs/decisions/261214-share-sparse-relation-index.md)和[按需观察](docs/decisions/261214-observe-host-workflows-on-demand.md)。

查验证结果看[本库公开接口走查](docs/resources/state-walkthrough.md)；追溯旧方案看 [vibe-check 来源与反例](docs/resources/vibe-check.md)。
