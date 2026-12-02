# Agent 兼容与手动交接

用同一份 Skill 调用项目命令。下文省略 Windows 命令前缀 `.\scrollless.cmd`。在 Windows 项目根目录执行命令，结果文件保存为 UTF-8 JSON，放在 `.video-scout/`。手动交接只把用户授权提供的任务证据交给评审客户端。

| 操作 | 输入与输出 |
| --- | --- |
| `self-check` | 离线验证任务读取、结果写入、校验与报告。 |
| `discover RUN 100 20`；`screen RUN` | 按默认规模发现候选（首页 100 条、关注流 20 条），准备最多 20 秒的片头证据。可显式指定其他条数。 |
| `preview RUN [条数]` | 调用 Jev 初筛并逐条保存结果。已有决定会被复用。 |
| `recheck-preview RUN [条数]` | 复核已有 Jev 待定候选一次，B 站 AI 字幕改用本机音频转写。 |
| `repair-preview-evidence RUN BV` | 用本机 ASR 替换指定候选的错配片头并重新初筛，放行后整片也用 ASR。适用于还未生成整片评审任务的候选。 |
| `resume RUN` | 继续未完成的 Jev 初筛、待定复核与放行后的全文证据准备。 |
| `taxonomy RUN`；`preview-queue RUN` | 读取版本固定的分类与一批任务。重复领取会返回仍待处理的任务。 |
| `import-preview RUN FILE REVIEWER` | 提交 `[{task_id,decision,subcategory,reason}]`。有效决定为 PASS_V2、SKIPPED、NEEDS_MORE_EVIDENCE。 |
| `prepare RUN`；`review-batch RUN`；`review-queue RUN` | 准备通过初筛的视频全文。批量入口返回共享规则和完整证据包，单任务入口支持长材料分段。 |
| `read-review RUN TASK` | 返回题目、评分规则、schema、分类和材料或逐集进度。 |
| `read-review-part RUN TASK PAGE`；`save-review-parts RUN FILE REVIEWER` | 逐集读取。返回 `next_offset` 时附在命令最后继续读。以返回的分集哈希提交 `{task_id,parts:[{page,hash,note,evidence:[{page,start,end,quote}]}]}`。 |
| `import-review RUN FILE REVIEWER` | 提交 `[{task_id,result}]`。结果字段以当前任务的 schema 为准。 |
| `status RUN`；`report RUN` | 查看队列状态，生成 Markdown 榜单和本机审计 JSON。 |
| `feedback RUN BV STATUS` | 记录想看、已看或不感兴趣。 |

手动运行时，把分类和片头任务发给能评审文本的客户端，要求返回严格 JSON，再用本地命令导入。整片同理。只交接本轮有权限处理的材料。运行 ID、任务 ID 和真实哈希必须保持原样。输出校验失败时按错误修正后重试。

## 客户端验证记录

| 客户端 | 验证范围 |
| --- | --- |
| Codex | CLI 0.172.0 通过技能加载和离线自检。Codex 桌面版用真实候选跑完 5 + 2，报告为 `COMPLETE`，推荐 0 条。 |
| DeepSeek Harness（DSH） | 原版跑了 7 条真实 B 站候选，生成了 `PARTIAL` 报告，推荐 0 条。Windows `workspace-write` 下曾遇到子进程启动报 `EPERM`。 |
| Google Antigravity CLI 1.5.20 | 使用 Gemini 通过技能加载和离线任务自检。 |
| Claude Code 2.1.332 | 已安装并生成项目技能副本，完整运行待登录后验证。 |
| WorkBuddy 桌面版 5.9.4 | 已确认客户端版本，导入和工具执行待实测。 |

[DSH 技能目录](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/skills.md) · [Antigravity 技能](https://antigravity.google/docs/skills?app=antigravity) · [Claude Code 技能](https://code.claude.com/docs/en/skills) · [WorkBuddy 自定义技能](https://developer.cloud.tencent.com/techpedia/2610/20530)
