# 静态兼容基线

先固定任务声明与结算顺序，逐次对比选择、拒绝原因、执行中占用和结算效果。仅对比最后的成功或失败会漏掉中间错误。下列是验收目标，尚未在本库运行。

## 依据

行为对照使用 `@zxyycom/vibe-check@0.0.5` 的公开模拟入口 `createAdmissionGraph`。下表路径相对于 `zxyycom/vibe-check` 的 `f43226c29838141e687167babde0eeac4de38f05`，在原仓执行 `git show <提交>:<路径>` 即可回查，不要求两个仓库相邻。

| 原仓入口 | 用途 |
| --- | --- |
| `docs/guides/simulating-admission.md` | 构造同一初态，控制 `select` 与 `settle` 的顺序，检查旧视图 |
| `docs/development/scheduler.md` | 核对准入、强制结算及真实执行与推演的边界 |
| `docs/testing/cases/scheduler-runtime.md` | 定位原仓用例；分开记录公开推演能观察的事实和须由宿主验证的行为 |

## 首批对照

| 输入与操作 | 必须观察的行为 |
| --- | --- |
| 一项前置失败，下游分别声明依赖和观察 | 依赖项被阻断，观察项只等结束。首次观察不能把前置已失败的依赖项算作可行项 |
| 两项额度同时申请，其中一项不足 | 另一项不被部分占用。未声明该额度的任务仍受根上限限制 |
| 受限作用域与普通候选同时等待 | 对比作用域收紧全局上限、受限层主动等待和普通层补位。自定义策略也不能绕过准入 |
| 同一旧视图分别选择不同任务 | 两个后继互不影响，旧视图仍可复查。选中只表示图内开始，不证明外部已受理 |
| 停止待发依赖链后再结算在途项 | 每项只结算一次，旧队首不得再发阻断效果，额度只释放一次 |

## 容易遗漏的历史依据

- `260903-provide-immutable-admission-graph-state`，`docs/decisions/provide-immutable-admission-graph-state.md`：推演与实际准入使用相同判断，不等于旧版已支持图的在线编辑和序列化。
- `260906-enforce-static-named-resource-capacities`，`docs/decisions/enforce-static-named-resource-capacities.md`：多项额度同时取得，避免持有部分额度再等待其他额度。动态降额另验。
- `261016-correct-scheduler-seed-viability`，`docs/investigations/correct-scheduler-seed-viability.md`：终态相同也可能污染首次采样。
- `261016-correct-scheduler-cancel-forced-settlement`，`docs/investigations/correct-scheduler-cancel-forced-settlement.md`：只看二值结果会漏掉取消后的重复阻断。

上述条目用于构造对照，不是本库已经通过的决策或实验。迁入源码前核对具体文件、原仓 `LICENSE` 的版权及许可声明、第三方依赖与许可；本次未引入上游代码。
