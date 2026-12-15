# 用本仓历史复跑准入实验

2026-12-14 的准入实验使用 Node 24.20.0。报告标明的是源码基线，脚本可能在之后才入库。本仓提交 `87aedac` 同时包含下表的脚本和配套源码；其 `src/` 与 `7a1e07d`、`6b64d92` 相同。

1. 在包含该提交的本仓根目录，选一个未占用的归档文件名，运行 `git archive --format=zip -o admission-87aedac.zip 87aedac src package.json docs/investigations`，将归档解压到新目录。
2. 在解压目录根部按下表选择报告，使用报告或附件中的命令和参数。保留脚本与 `src/` 的相对位置，部分脚本会读取源码并校验指纹或计数位置。
3. 对照同一场景、规模和计数项。操作次数用于比较对应算法在该输入下的工作量，不能换算成当前版本的耗时。

| 复核对象 | 源码基线 | 命令与计数口径 |
| --- | --- | --- |
| 等待队首与额度剪枝 | `7a1e07d` | [队首](../investigations/261214-evaluate-waiting-queue-heads.md) · [剪枝](../investigations/261214-measure-quota-pruning.md)。加 `--state` 才同时核对当时的 `State` |
| 开关与约束分组 | `7a1e07d` | [稳定开关](../investigations/261214-count-stable-requires.md) · [准入分组](../investigations/261214-compare-admission-groups.md) |
| 动态准入原型 | `7a1e07d` | [分项实验明细](../investigations/_resources/261214-survey-dynamic-admission/measurements.md) |
| 综合实验 | `6b64d92` | [版本对照与操作计数](../investigations/_resources/261214-integrate-admission/measurements.md) |

[静态图与动态图的成本比较](../investigations/261214-compare-scheduler-algorithm-costs.md)按源码和既有计数推导，另查该报告的证据。观察当前实现用[手动工作流](../../workflows/README.md)。
