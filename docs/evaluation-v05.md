# 发布评测

本页记录 v0.5.0 的初筛基线。新版日常初筛使用 Jev，这里的指标对应当次 GPT 评测。

> **用量警告**：这次评测用的是高档模型 `gpt-6.2-sol`，目的是得到质量基线，不是推荐配置，额度消耗很快。没有 Jev Key、让 Agent 自己做粗筛时，请用价格低的模型，选择方法见 [README](../README.md#没有-typesafe-key-怎么办)。

在 PowerShell 7 的独立本地运行记录中，用当时的兴趣配置跑了 250 条。先取首页 200、关注 50，按 BV 去重。命令支持有限次补取，遇到平台错误即停止并保留发现审计。

```powershell
.\scrollless.cmd discover v05-release-eval 200 50 250
.\scrollless.cmd screen v05-release-eval
.\scrollless.cmd evaluation-preview v05-release-eval
```

使用 `tools/evaluate-preview-v05.ps1 -Run <ID> -Model <模型 ID>` 跑初筛，脚本会保存 Codex CLI 事件流。整片可先使用 `tools/evaluate-full-compact-v05.ps1`，每批共享评分规则和分类。超出批次材料上限的任务再用 `tools/evaluate-full-v05.ps1` 按区间读取。两种方式都将整片用量记录到同一份单独事件流。使用模型复核时，`tools/evaluate-check-v05.ps1` 可保存复核标签和单独的事件流。跑完后以同一份兴趣配置复核，逐条给 `[{bvid,expected}]`，采用 PASS_V2、SKIPPED 或 UNKNOWN。对证据不足的候选保留 UNKNOWN。复核者优先检查跳过项，区分主题不符和应放行。记录复核方式和使用的证据范围。用同模型复核时，按模型复核一致性解读数字。

```powershell
node tools/evaluation-v05.mjs RUN_JSON LABELS_JSON PREVIEW_JSONL FULL_REVIEW_JSONL POST_CHECK_JSONL
```

准确率为一致数除以可判定数，误删率为复核应放行却被首次跳过的数量除以复核应放行数。待定和未知分别计数。Token 按客户端 `turn.completed` 真实用量累计，缓存输入是输入的一部分。未采集到的阶段留空。实际进整片、完成整片、模型版本和分类快照一并记录。

## 当前记录

运行 `v05-release-eval`，模型 `gpt-6.2-sol`，有效分类 SHA-256 为 `7e81f4a4169a851ab7a283424be4c3f64b4bc183e03ca21c3c7c7363bee1b30c`。本批实际取到首页 200、关注 50，共 250 个 BV。

| 阶段 | 完成回合 | 输入 token | 缓存输入（已含在输入） | 输出 token |
| --- | ---: | ---: | ---: | ---: |
| 初筛 | 34 | 1,106,314 | 173,312 | 29,568 |
| 整片评审 | 29 | 2,977,061 | 1,748,864 | 89,335 |
| 跑后复核 | 5 | 181,983 | 0 | 6,744 |

首次分类为放行 114 条、跳过 123 条、待补证据 13 条。跑后复核用同一模型的新会话，复核者能看到首次决定，依据标题和可用片头独立判断主题门槛。235 条可判定，229 条一致。117 条应放行，其中 4 条被初筛跳过。另有 1 条误放和 1 条在可判定样本中首次待定。15 条复核证据不足，不进入比率分母。

用量只累计 Codex 返回 `turn.completed` 的实测字段。缺少用量事件的中断回合没有计入。初筛和取证交错推进，包含小批次和一次返回格式重试。重跑时先完成 screen，再按最多 15 条的完整批次送审，能减少小批次重复加载上下文。兼容性自检和真实视频评测的用量分开。

整片阶段共提交 100 条。其中达到推荐资格 1 条，评审后淘汰 16 条，待事实或画面核查 83 条。另有 14 条在准备全文证据时受阻。最终榜单推荐 1 条，运行状态为 PARTIAL。整片 token 汇总前期逐段调用和后期批量完整证据包，保留了相同的评分与引文校验。
