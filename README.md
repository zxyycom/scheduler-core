# scheduler-core

`State` 是嵌入宿主的 TypeScript 调度内核。它记录待发任务、判断谁能执行、管理在途占用。宿主串行调用它，自行并行执行任务、接收结果和决定何时再选。

## 从一次选择开始

在本仓根目录直接引用 [State](src/state.ts)。下面用一次成功回执演示选择与结算：

```ts
import { State } from './src/state.ts';

const state = new State({ limits: { submit: 1 } });
state.add({ id: 'A', requires: ['online'], uses: { submit: 1 } });
state.setCondition('online', true);
const ticket = state.select();
if (ticket) state.settle(ticket);
```

| 调用 | 宿主需要知道的行为 |
| --- | --- |
| `add(task)` | 运行中可逐项追加，ID 在实例内唯一。`dependsOn` 等前置成功，`observes` 只等结束。两者都引用已登记项。 |
| `setCondition(name, enabled)` | `requires` 中的开关默认关闭，全部打开才可入选。关闭开关只影响后续选择。 |
| `select(policy?)` | 默认选最早可用的一项，一次取得 `uses` 声明的全部额度。同步策略从只读候选 ID 中选一项，或返回 `null` 等待。 |
| `settle(ticket, ok)` | 用本实例返回的原票据结算，成功默认 `true`，失败传 `false`。重复、复制或来自其他实例的票据返回 `false`，占用不变。 |

`select()` 返回 `null` 只说明本次没有选中任务。结果或条件变化后，由宿主再次调用。每个实例独立维护内存状态，选择时按需扫描待发项。改写已有依赖、快照恢复与分支推演尚未提供。

## 按需手动调试

用 Node 24 在本仓根目录任选一条命令。脚本在内存中模拟宿主，无需安装依赖。观察点和改参方法见[工作流说明](workflows/README.md)。

- `node workflows/site.ts`：关闭共享开关、追加任务和重送回执。
- `node workflows/policy.ts`：在相同约束下对比主动等待和允许补位。

## 设计依据

维护时按问题查阅[动态图重写](docs/decisions/261214-rebuild-for-dynamic-graphs.md)、[内核与宿主的分工](docs/decisions/261214-keep-scheduling-in-passive-state.md)、[按需观察工作流](docs/decisions/261214-observe-host-workflows-on-demand.md)和[索引设计方向](docs/decisions/261214-share-sparse-relation-index.md)。旧版案例见 [vibe-check 来源与反例](docs/resources/vibe-check.md)。
