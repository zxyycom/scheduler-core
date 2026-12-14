# scheduler-core

`State` 管理一张可在线修改的任务图。宿主串行操作它，可以并行执行选中的任务。内核只管理图内状态；实际派发、保存、对账和何时再选由宿主决定。

## 从一次选择开始

在本仓根目录用 Node 24 直接引用 [State](src/state.ts)。本例把下游写在前面，同组的前向引用有效：

```ts
import { State } from './src/state.ts';

const state = new State({ limits: { submit: 1 }, conditions: { A: true } });
state.edit({ add: [
  { id: 'publish', dependsOn: ['prepare'], requires: ['A'], uses: { submit: 1 } },
  { id: 'prepare' },
] });

const first = state.select();
if (first) state.settle(first); // 模拟 prepare 成功
console.log(state.eligible()); // ['publish']，尚未派发
```

`select()` 按优先级从高到低、同级按加入顺序选出一个可用项，立即占用资源。可传同步策略，从本次只读候选 ID 中选一项或返回 `null` 等待。没有候选或主动等待都会得到 `null`，不代表整张图已经结束。

## 按操作查阅

| 要做什么 | 入口与关键区别 |
| --- | --- |
| [追加、改边、移除和重排](docs/resources/state.md#编辑任务图) | `add`、`edit`。按整组最终图校验，只修改待发项 |
| [暂停、恢复、停止和清理](docs/resources/state.md#控制与清理) | `pause`、`resume`、`stop`、`cleanup`。停止不打断在途执行 |
| [查成员、占用和受阻原因](docs/resources/state.md#查询与诊断) | `get`、`query`、`count` 查声明和状态；`usage` 查占用，`eligible`、`diagnose` 查当前资格 |
| [调整开关和容量](docs/resources/state.md#准入与结算) | `setCondition`、`setLimit`、`setMaxParallel`。降额只限制新派发 |
| [推演和恢复](docs/resources/state.md#快照与分支) | `fork` 独立推演；`snapshot` 和 `State.restore` 保存与还原图内事实 |

## 在途票据与恢复

同一实例直接用 `select` 返回的原票据调用 `settle(ticket, ok)`。`ok` 默认为 `true`，失败传 `false`。有效结算一次释放整张票据的占用。复制字段不能复制票据身份。

先将外部结果与保存的执行身份核对，再用完整的 `id`、`run` 向恢复后的实例取票。下面模拟收到已核实的成功结果：

```ts
import { State } from './src/state.ts';

const state = new State();
state.add({ id: 'upload' });
const sent = state.select();
if (sent) {
  const saved = JSON.stringify(state.snapshot());
  const restored = State.restore(JSON.parse(saved));
  const current = restored.ticket(sent.id, sent.run);
  if (current) console.log(restored.settle(current)); // true
}
```

`ticket` 返回 `null` 时没有匹配的在途执行。不要改用任务 ID 猜测或重新派发。恢复不会启动任务，也不能证明上游是否已受理。

## 按需手动调试

用 Node 24 在本仓根目录任选一条命令。脚本在内存中模拟宿主，无需安装依赖。观察点和改参方法见[工作流说明](workflows/README.md)。

- `node workflows/site.ts`：关闭共享开关、追加任务和重送回执。
- `node workflows/policy.ts`：在相同约束下对比主动等待和允许补位。
- `node workflows/restore.ts`：改边后恢复在途任务，重新取票，比较前置失败时依赖项和观察项的状态。

## 设计依据

维护时查[为什么允许在线改图](docs/decisions/261214-rebuild-for-dynamic-graphs.md)、[内核与宿主的分工](docs/decisions/261214-keep-scheduling-in-passive-state.md)、[为什么共用稀疏索引](docs/decisions/261214-share-sparse-relation-index.md)和[为什么按需观察](docs/decisions/261214-observe-host-workflows-on-demand.md)。另见[旧仓固定版本与反例](docs/resources/vibe-check.md)和[本库公开接口走查](docs/resources/state.md#公开接口走查)。
