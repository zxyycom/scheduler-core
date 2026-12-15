# 静态图与动态图的源码路径和计数依据

对应调查：[动态图调度的复杂度回退与新增风险](../../261214-compare-scheduler-algorithm-costs.md)。

## 版本与计数口径

- 本库 `d4251064bbd298e6b18881415ae78d4c83b7fd64`：从[旧仓来源与反例](../../../resources/vibe-check.md)核对[动态图编辑](../../../decisions/261214-rebuild-for-dynamic-graphs.md)、[稀疏关系索引](../../../decisions/261214-share-sparse-relation-index.md)和[被动调度](../../../decisions/archive/261214-keep-scheduling-in-passive-state.md)。下文行号对应 `git show d425106:src/state.ts` 与 `git show d425106:src/model.ts`。
- 旧仓 `zxyycom/vibe-check` 固定于 `f43226c29838141e687167babde0eeac4de38f05`。以下 `S/` 代指 `src/project-run/task-scheduler/`，`A/` 代指 `S/admission-core/`。按仓内路径用 `git show <提交>:<路径>` 复查。旧决策、调查分别位于 `docs/decisions/`、`docs/investigations/`，文件名为所列 ID 去掉日期及首个连字符后加 `.md`。
- 以源码推导为主。下列实测计数由主线程于 2026-12-14 提供，本报告核对路径与算式，未重跑。Node 24.20.0，`node:inspector/promises` 调用 `Profiler.startPreciseCoverage({callCount:true,detailed:true})`，建图后用 `takePreciseCoverage` 清零，执行后读取对应函数或循环块的 `count`。旧仓直接执行 `admission-core` 源码，进程内解析到工作区已有的 pnpm 依赖 `immutable` 5.1.9、`mnemonist` 0.40.4，后者从 CJS 默认对象适配 `Heap` 命名导出，源码未改。

以下按定长标识、普通数据、哈希访问平均常数、常规比较排序上界估算。`N` 为图内任务数（含保留的终态），`P` 为 `pending` 数，`K` 为本次合法候选数，`R` 为待发项五类声明的条目总数（含重复），`E` 为全图依赖与观察边的出现次数。计数只覆盖指定代码块，不包含两仓建图、索引维护或执行总成本的比较。

## 默认派发与满载空选

两仓均设 `maxParallel: 1`，同优先级，无作用域、额度和互斥约束。分别建 `n` 个独立项、前置在先的 `n` 项单链。连续选一项立即成功结算，共 `n` 轮，逐轮核对顺序相同且均受理。

- 旧仓 `compileAdmissionGraphInput → createInitialAdmissionCoreState` 后清零，逐轮 `staticAdmissionCandidateForCore → selectAdmissionCore → settleAdmissionCore('satisfied')`。计 `A/static-selection-query.ts` 的 `candidateForLayer` 中 `while (node !== undefined)` 循环体。
- 本库逐轮 `select() → settle(ticket, true)`。分别计 `state.ts:365` 的 `#candidates` 待发循环体和 `state.ts:332` 的 `#reasons` 调用。另对独立项改用 `select(ids => ids[0])`。

| n | 旧默认：队首检查 | 本库默认：待发项访问 | 本库默认：调用 `#reasons` | 本库自定义选首：调用 `#reasons` |
| ---: | ---: | ---: | ---: | ---: |
| 256 | 256 | 32,896 | 256 | 32,896 |
| 512 | 512 | 131,328 | 512 | 131,328 |
| 1,024 | 1,024 | 524,800 | 1,024 | 524,800 |

前三个计数列在两种图上各自相同，末列仅测独立项。**队首检查和待发项访问是不同单位**，只说明找下一项时遍历范围的增长，不能相除当作耗时倍数。

旧仓真实派发从 `S/scheduler.ts:63 runPreparedTaskGraph` 经 `S/scheduler-decision.ts:74 decideSchedulerFromCore` 到 `S/scheduler-admission-decision.ts:37 decideAdmission`。默认分支 `decideStaticAdmission` 按需才展开完整候选。`A/constraint-groups.ts` 预编译同约束组和偏好次序，`A/ready-frontier.ts` 与 `A/static-frontier.ts` 维护组首和版本，`A/persistent-task-queue.ts:38 mergeTaskQueues` 沿堆的右脊复制更新路径。

`staticAdmissionCandidateForCore` 按收紧、延续、普通三层查看组首，校验版本、互斥和容量。样本每轮首个组首即命中。遇过期或互斥受阻的前缀，或普通层需找能补位的组，仍可能用临时堆继续查找；受限层不按普通层补位。作用域变化还可能更新多组、复制活跃顺序（`A/selection-seed.ts`）。不能据此说旧版整轮恒为常数或对数成本。

本库 `select()` 不排序，但 `firstOnly` 只让排名不占优的项跳过资格检查，仍取出每个待发项。单次至少访问 `P` 项，含检查与占用上界 `O(P + R)`。上述两图首项即最优，累计仍访问 `n(n+1)/2` 项。另有两种放大方式：

- **满载空选（实测）**：1,024 个独立项选首项后不回执，连续 64 次空选均为 `null`，待发循环和 `#reasons` 各 `64 × 1,023 = 65,472` 次。全局上限检查在前置和共享条件之后；状态不变反复空选 `Q` 次，独立项成本 `Θ(QP)`。
- **高扇入（推导）**：把依赖 `n` 个独立前置的汇合项排在最前。它每轮先受检；即使只取首个阻塞原因，`state.ts:28 distinct` 已为长列表构造整份 `Set`。仅 `n` 条边，前置逐个成功期间仍累计处理 `Θ(n²)` 个依赖条目。

最小建议：全局已满时先让选择直接返回，保留 `diagnose` 的完整原因；宿主等有效变化再重试。随后优先评估按关系就绪维护默认有序候选，验证改边、暂停恢复、优先级变化和动态约束下仍按实时资格、同级加入顺序选取。只优化 `#reasons` 消不掉待发遍历。

## 策略与依赖：哪些成本能省

本库 `eligible()` 和 `select(policy)` 都检查全部待发项、按 `rank` 排序合法项；后者还冻结 ID 列表并查回所选项。除回调外单次上界 `O(P + R + K log(K+1))`。宽图逐项排空，仅完整列表输出就需 `Θ(n²)`，排序上界累计 `O(n² log n)`，有序样本并不证明必付对数因子。单链 `K=1`，平方遍历则不是输出要求。只取默认首项可直接用 `select()`。

旧仓自定义分支也先构造内部候选。`A/selection-query.ts:121 admissionCandidatesForCore` 从关系就绪集枚举，剔除互斥受阻项，保留 `canAdmit:false` 的容量受限项；`A/state-query.ts:85 declaredSlots` 按集合身份缓存声明序，冷读需展开排序。宽图也可能累计平方，不能套用组首计数。旧策略可对受限项主动等待，本库策略只看合法 ID，可返回 `null`，两者信息不同。

旧决策 `260907-provide-learned-admission-through-public-strategy` 的学习策略是可选项。`src/package-tools/learned-critical-path/critical-path-ranking.ts` 的 `createSchedulerCriticalPathSnapshot` 在准入前沿两类边记忆化求下游得分，同目录 `strategy.ts` 的 `createLearnedDecisionIndexes`、`selectLearnedCandidate` 分层查表。静态预计算不能直接沿用到改边后的图；未内置该策略不算默认派发回退。旧调查 `260908-compare-simple-admission-algorithms` 比较完工时间，不能证明控制开销。

成功与失败需分开看：

- **成功后谁就绪**：旧仓 `A/compiled-graph.ts:161 compileRelationStaticIndexes` 保存反向边，`A/selection-transition.ts:141 applySettlementRelationDelta` 按出现次数更新未结依赖、未结观察及未成功依赖计数，`relationThresholdEffects` 在归零时触发成员与组首更新。无改边时各前置只结算一次，关系增量总量按边计，另付持久结构维护费。本库 `state.ts:421 settle` 成功只释放占用、转终态，把就绪判断留到下次选择。反向桶并未替代就绪计数。
- **失败或停止**：旧仓等全部依赖结算且有未成功项，再由 `A/core.ts:257 reconcileForcedBlocks` 强制结算。本库 `stop` 停止等待项，或在途项失败结算后，`state.ts:259 #propagate` 立即沿 `dependsOn` 反查，入队前标为 `blocked`，每项只阻断一次；`observes` 只等结束。除种子检查外，成本为访问的反向成员数加各父项新增阻断数 `b` 的排序成本 `Σ O(b log(b+1))`。链式级联线性，星形排序上界 `O(n log n)`。这是阻断时机的差异，不是每层重扫全图。

## 连续改边反复验旧链

`state.ts:160 #edit` 先校验整批最终图。`model.ts:178 validateEdges` 对纯追加遇到旧节点即停；给旧任务新增此前没有的目标会令 `editedEdges` 为真，沿依赖与观察深入旧图。`done` 仅本批共享。单次可达 `O(N + E)` 的验环工作，连续小改没有跨批摊销保证。

实测已有 `n=1,024` 项长链，另有 `n` 个孤立待发项，逐一或合批给每项加一条指向链尾的 `dependsOn`。两种编辑后反查均命中 1,024 项，`eligible()` 仅链首。对照从同一长链起步，直接带边逐个 `add` 新项。计 `validateEdges` 中 `while (stack.length)` 的**弹栈次数**，含退出和跳过记录，不是节点数或毫秒。

| 操作 | 如何累计 | 弹栈次数 |
| --- | --- | ---: |
| 逐项 `edit` | 每次新根及整条旧链各进出一次，`n × 2(n+1)` | 2,099,200 |
| 单组 `edit` | 首根走全链，其余根各进出并跳过已访问链尾，`2(n+1) + 3(n−1)` | 5,119 |
| 带边逐个 `add` | 各根进出，遇旧链尾即停，`3n` | 3,072 |

最终只有 `2n` 个任务、`2n−1` 条边。逐项改旧任务累计 `Θ(n²)`，另两种线性。旧版图在准入前冻结，缺少同义的在线改边操作。这不是所有小改的成本：

- `model.ts:135 readTask`、`definition` 复用未提供字段；无删除且两类边引用未变时跳过验边。`state.ts:103 #index` 跳过同引用字段，替换字段则用 `weights` 扫过新旧整列。逐次扩长并提交完整列表，输入本身就可能累计平方。
- `#checkReferences` 查被移除目标的反向桶，同批删除会让更改项重新核对引用。编辑只给依赖列表改变且非空的项做失败传播种子，级联另计。

最小建议：关系已知时随追加声明；允许同一原子边界时合批。若中间状态必须可见，不能以合批替代，先量可达旧图大小与重复率，再评估安全的拓扑次序快检，保留混合环拒绝与整批回滚语义。

## 按使用频率评估：查询、快照与分支

**索引查询**。 `state.ts:294 #matching` 从至多六个桶选最小者。无筛选或单桶 `count` 读大小；复合 `count` 扫最小桶 `m`，`query` 还对 `k` 个命中排序，合计上界 `O(m + k log(k+1))`。两组各占一半任务且互不相交的条件与互斥桶，交集恒空，重复查 `n` 次仍扫描 `Θ(n²)` 项。`get` 点读，`diagnose` 查单项声明，`usage` 复制全部额度和持锁记录。优先按需取列表，已有同一时点的列表时直接读长度。

**保存与恢复**。 令 `L` 为全部在图声明条目数，`H` 为退休 ID 数，`C` 为配置条目数。`state.ts:435 #snapshotHeader` 和 `snapshot` 复制配置、退休表并深拷贝任务；`restore` 经 `model.ts:271 readSnapshot` 验图、`validateHistory` 验历史，再 `#rebuild` 重建索引和在途占用。各次工作量按 `N + L + H + C` 计。即使每轮只加一项、选中、结算后 `cleanup`，`#drop` 仍保留退休 ID 防复用；每轮存档或分支，仅历史复制就累计 `Θ(n²)`。

**分支推演**。 `state.ts:474 fork` 共享冻结声明，跳过外部快照解析，但复制全部可变条目、退休表和配置，仍重建索引与独立票据。在无边宽图每轮为每个合法候选建一个分支试一步，主图每轮完成一项且保留终态，共 `n(n+1)/2` 个分支，每次重建 `Θ(n)`，仅重建即 `Θ(n³)`。这是特定调用方式的推导，不是一次 `fork` 或默认调度的成本。

旧决策 `260903-provide-immutable-admission-graph-state` 对应 `A/core.ts:216 admissionStateForCore` 的 `select(taskId)`：验证指定项并返回不可变后继，不负责找下一项。`A/selection.ts:135 transitionState` 可共享前态，免去每个假设先复制全图；`A/projection.ts` 的 `catalogForCore`、`inspectionForCore` 全量投影及实际级联仍须另计。建议按恢复要求设快照时点、限制推演分支数；若推演是主负载，再评估局部共享，不能牺牲票据隔离或 ID 防复用。
