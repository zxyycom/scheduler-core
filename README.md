# scheduler-core

`scheduler-core` 是可嵌入的 TypeScript 调度内核。[State](src/state.ts) 管理一张可在运行中编辑的任务图，按依赖、开关、互斥锁和额度选择任务并记录占用。宿主串行调用同一实例，可并行执行已选任务，负责派发、核对回执和保存状态。

## 从一次选择开始

用 Node 24 在仓库根目录运行以下示例（保存为 `example.ts` 后执行 `node example.ts`），无需安装依赖。先声明 `publish`，再声明它依赖的 `prepare`，观察谁先入选。

```ts
import { State } from './src/state.ts';

const state = new State();
state.edit({ add: [
  { id: 'publish', dependsOn: ['prepare'] },
  { id: 'prepare' },
] });

console.log(state.admissionQueue().entries.map(row => row.id)); // ['prepare', 'publish']
const { result: ticket } = state.select();
console.log(ticket?.id); // 'prepare'
if (ticket) state.settle(ticket); // 模拟宿主收到成功结果
console.log(state.eligible()); // ['publish']，等待宿主再次选择
```

`admissionQueue()` 列出尝试顺序，`eligible()` 只列此刻可选的初次任务。上例中 `publish` 已在队里，但要等 `prepare` 成功才会成为候选。

`select()` 返回票据时，内核已将任务记为在途，并按声明占用资源。宿主拿票派发，收到回执后用原票据结算。`select().result` 为 `null` 只表示本次没取到新票。

运行项也要排队调整占用时，先选[初次超限模式](docs/resources/state.md#初次超限模式)，再用 [`admit()` 驱动混合队列](docs/resources/state.md#动态排队)。每次检查返回的增量，区分新票、原票调额和初次超限。

## 接入与调试

| 要做什么 | 入口 |
| --- | --- |
| 查询或移动初次与动态申请 | [调整准入顺序](docs/resources/state.md#调整准入顺序) |
| 声明任务、调整前置或暂停一批任务 | [编辑任务图](docs/resources/state.md#编辑任务图) · [控制与清理](docs/resources/state.md#控制与清理) |
| 多个位置支持同一份工作，或只等待某个位置结束 | [Relations：无票位置、需求路径和独立限制](docs/resources/relations.md) |
| 定位受阻原因、限制并发或调整在途额度 | [查询与诊断](docs/resources/state.md#查询与诊断) · [准入与结算](docs/resources/state.md#准入与结算) · [运行中调整占用](docs/resources/state.md#运行中调整占用) |
| 组合多个资源，或让在途项排队调整占用 | [组合换算](docs/resources/state.md#组合换算) · [动态排队](docs/resources/state.md#动态排队) · [控制等待](docs/resources/state.md#控制等待) |
| 预演操作或保存变化 | [单操作预演](docs/resources/state.md#单操作预演) · [操作结果与状态增量](docs/resources/state.md#操作结果与状态增量) |
| 从数值优先级版升级或接回在途任务 | [快照格式与升级](docs/resources/state.md#快照与分支) · [在途票据与恢复](docs/resources/state.md#在途票据与恢复) · [暂缓交付](docs/resources/state.md#接收方还未接回时) |
| 从时间、数值越界或命名事件产生新一轮工作 | [可选触发器](#可选触发器) · [时序工作流](workflows/README.md#触发与唤醒) |
| 对照脚本观察候选、占用和回执 | [手动工作流](workflows/README.md) |

## 可选触发器

[Triggers](src/triggers.ts) 只判断何时产生工作，不改变 `State`、不派发、不自动计时。宿主串行调用，按 `(rule, object)` 分开记进度。把绑定及规则修订纳入稳定的 `rule` 名；同一规则的不同对象各声明一项。

```ts
import { Triggers } from './src/triggers.ts';

// 用从 0 开始的模拟时钟，不启动后台计时器。
const key = { rule: 'balance-v1', object: 'A' };
const t = new Triggers([
  { ...key, kind: 'threshold', below: 20, reset: 30 },
  { rule: 'poll-v1', object: 'A', kind: 'time', at: 300_000, everyMs: 300_000 },
]);
console.log(t.observe({ ...key, at: 0, version: 1, value: 19 })); // 首次提醒
const restored = Triggers.restore(JSON.parse(JSON.stringify(t.snapshot())));
console.log(restored.tick(960_000)); // 第 16 分钟只补第 15 分钟
console.log(restored.next()); // 1_200_000，第 20 分钟
```

`at`、`now` 和 `next()` 用同一时钟的绝对毫秒，`everyMs`、`debounceMs` 是毫秒时长。时间和输入版本均为非负安全整数。`plan` 和 `observe` 的 `version` 按规则和对象递增，重复或更旧的版本无效。`observe` 的 `preview: true` 不改变任何进度。

| 规则 | 输入与行为 |
| --- | --- |
| `time` | `at` 指定单次时刻，正整数 `everyMs` 使其按原节奏重复。`tick` 只补最新到期轮次。策略用 `plan({ rule, object, version, at })` 替换该对象的下一时刻，`at: null` 停检。接受计划返回 `true`，忽略旧版本返回 `false`。 |
| `threshold` | 在有效提交处捕获有限数值 `value`，调用示例中的 `observe`。首次低于 `below` 提醒，达到 `reset` 才能再次提醒（`reset >= below`）。不要到异步派发时才回读数值。 |
| `event` | 每个新版本都是一次事件，调用 `observe` 时省略 `value`。若事件表示状态变化，宿主先排除同值写入。`debounceMs` 省略或为 0 时立即触发；正数表示最后一次事件后的静默期。若定时器迟到，`observe` 会返回已到期记录并开启下一窗口。 |

### 宿主如何接续

- **保存与派发**：`tick(now)` 和 `observe(...)` 返回记录数组。每条记录的 `at` 是应触发时刻，`occurrence` 是该规则和对象的发生序号，从 1 起。宿主把对应工作和 `snapshot()` 一起保存，成功后再派发。空数组也可能伴随版本推进或下次唤醒变化。
- **暂停与恢复**：`setPaused(rule, true, object?)` 暂停指定对象，省略对象暂停整条规则。暂停仍接收新计划和观测，不输出记录。传 `false` 恢复后用 `tick` 检查保留的到期时刻；暂停期的即时事件、阈值提醒不重发。
- **后台唤醒**：`next()` 返回未暂停对象中最早的到期时刻，没有则返回 `null`。从同一模块导入 `TriggerDriver`，用 `new TriggerDriver(now => { /* 串行处理 t.tick(now) */ })`。驱动只唤醒一次；初建、还原和每次变更（包括 `tick`）后调用 `driver.arm(t.next())` 替换上次唤醒。`arm(null)` 撤销，`close()` 永久关闭。

默认驱动使用 Unix 毫秒。要用示例中的模拟时间，需传入第二参数 [TriggerClock](src/triggers.ts)，提供 `now()` 和返回撤销函数的单次 `schedule(at, wake)`。

## 设计与来源

调度需求最初来自静态检查工具 [vibe-check](docs/resources/vibe-check.md)：多项检查共享额度，需要比较不同执行顺序。常驻服务还会在执行中收到新任务，因此本库按组校验变更，保留已派发任务的身份和占用。

| 设计问题 | 决策依据 |
| --- | --- |
| 任务已发出，图和占用还能怎样变？ | [在线改图](docs/decisions/261214-rebuild-for-dynamic-graphs.md)与[宿主驱动、按声明调整占用](docs/decisions/261215-adjust-running-usage.md) |
| 哪些变化可以保存，哪些只能在原实例提交？ | [状态增量与预演](docs/decisions/261214-return-state-deltas-to-host.md) |
| 初次派发与在途调额怎样竞争？ | [关系反查](docs/decisions/261214-share-sparse-relation-index.md)、[拓扑队列与实时准入](docs/decisions/261222-order-admission-by-topology.md) |
| 暂停工作、暂停申请与降低容量有什么区别？ | [独立的限制和接收资格](docs/decisions/261223-separate-work-and-request-pauses.md) |

历史参考：[接口走查（8a788a4）](docs/resources/state-walkthrough.md) · [用本仓历史复跑准入实验](docs/resources/replay-admission.md)。
