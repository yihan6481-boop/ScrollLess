# Video Scout V0.4 运行手册

> **归档文档**：对应 Video Scout v0.4 的旧流程，命令、状态名和运行记录链接可能已不适用于当前版本。当前用法见 [README](../../README.md)。

在项目根目录使用 PowerShell。环境和启动命令见 [README](../../README.md)。先给本轮选定独立运行 ID，并按用户授权的预算发现。处理中断时对同一 ID 执行 `resume`，再用 `status` 查看状态。

| 状态 | 操作 |
| --- | --- |
| `QWEN_PAUSED` | 查看进程或 GPU 状态，资源恢复后对同一 ID 执行 `resume`。 |
| `INTRO_EVIDENCE_PENDING`、`FULL_EVIDENCE_UNAVAILABLE` | 查看状态里的具体错误。临时错误按管线的有限重试恢复，权限、媒体预算等限制等到条件改变再处理。 |
| `SUBTITLE_IDENTITY_HOLD` | 核对实际音轨和原始字幕来源。确认需要换证时，对指定任务运行 `repair-review-evidence RUN FULL_TASK_ID`。 |
| `PENDING_GPT_REVIEW` | 在 Codex 桌面从 `review-queue` 领取每批最多 5 条。多分集任务按哈希逐集保存进度，完整阅读后统一提交。 |
| `NEEDS_EVIDENCE` | 按评审记录核对关键事实和来源。 |

`report RUN` 生成该运行的 `report.md` 和 `audit.json`。终态不足时报告为 `PARTIAL`，证据和评审待办单列。当前版本的使用说明见 [README](../../README.md)。

数据库路径为 `.video-scout/history.sqlite` 和 `.video-scout/cache/transcripts/evidence-v04.sqlite`。有历史去重、评审进度或未结任务时继续使用这两份库。需要快照时使用 SQLite 在线备份，并对目标库运行 `PRAGMA integrity_check`。全文字幕保留在私有缓存，报告只保存短引文和必要的哈希。

本地回归使用 `node --test`。查看第二轮可执行 `node tools/pipeline-v04.mjs status v04-formal-02`。

## 100 条人工盲标

`node tools/export-human-blind-v04.mjs` 从现有第二轮 SQLite 读取 100 条，生成页面、冻结清单和两份私有文件。浏览器打开 `.video-scout/v04-human-blind.html`，逐条看标题与原片前 20 秒。片头不足时可以看后续并在依据中注明时间，确实无法核实的条目选择 `NEEDS_REVIEW`。

人工标注导出后，可运行：

```powershell
node tools/preview-evaluation-v04.mjs score .video-scout/v04-human-blind.json v04-human-labeled.json .video-scout/v04-human-blind-predictions.json
```

样本刻意覆盖跳过、放行、模型分歧、主题边界及取证薄弱案例。该样本的混淆与召回率用于诊断，结果不能直接外推为第二轮总体比例。GPT 全文评分的重复性与人工校准单独验证。桌面逐条 Token 未暴露，当前可用代理指标是领取批次、完成数和实际用时。

发现源异常时管线保留分来源覆盖和错误。首页与关注流是本项目定义的发现来源，关键词搜索若用于诊断须单独标注，避免混入推荐批次。
