# Video Scout

**不用刷 B 站首页，也能知道这轮有哪些视频值得花时间。**

Video Scout 读取授权后的首页推荐与关注流，按你的兴趣筛选，查字幕或在本机转写，最后给出带证据的观看清单。已看、不感兴趣和推荐记录留在本机，下次筛选会用上。

> **报告示例（虚构条目）**
> 用实测理解布隆过滤器的取舍 · 基础 8/10 + 收藏加分 1
> 先看 P1 12:30–15:10 的误判率对照，再决定是否看完。
> 本轮筛选完毕，也可以返回 0 条推荐。

## 第一次使用

1. 下载并解压 [Windows x64 包](https://github.com/yihan6481-boop/video-scout/releases/download/v0.5.0/video-scout-v0.5.0-windows-x64.zip)，在项目根目录的 PowerShell 中运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-windows.ps1`。使用 Claude Code 时可加 `-ClaudeCode` 安装同一份 Skill 到项目的 Claude 技能目录。
2. 在你自己的本机终端运行 `.\video-scout-auth.cmd`，按提示授权 B 站。已有有效授权会复用。凭据只进本机向导。向导询问是否额外安装它自带的 ASR 时选 No，Video Scout 已准备自己的 CPU 转写。
3. 用下表的方式打开同一个项目目录，告诉你的 Agent：「使用 Video Scout，筛选首页 5 条和关注流 2 条，给我值得看的视频和证据」。首次初始化会下载本地运行组件和转写模型。常规报告位于 `runs/<运行 ID>/report.md`。

可选自检为 `.\video-scout.cmd self-check`，使用离线样例验证任务、结果与报告。 `.\video-scout.cmd doctor` 检查实际本地运行组件。首次发现会验证 B 站会话是否可用。日常评审使用 Agent 本身配置的模型。

## Agent 安装与验证

[下载通用 Skill 包](https://github.com/yihan6481-boop/video-scout/releases/download/v0.5.0/video-scout-v0.5.0-skill.zip)。

| Agent | 怎么加载 | v0.5 本机兼容实测 |
| --- | --- | --- |
| Codex | 打开项目，调用项目自带的 `$video-scout` | CLI 0.172.0 已通过 Skill 加载和离线任务自检 |
| DeepSeek Harness（DSH） | 在项目目录启动 DSH，加载 `.agents/skills/video-scout/` | CLI 0.2.2-rc.5 已启动，缺 DeepSeek 模型凭据，任务自检待完成 |
| Google Antigravity CLI | 在项目目录启动 `agy`，调用 `/video-scout` | CLI 1.5.20 使用 Gemini 通过 Skill 加载和离线任务自检 |
| Claude Code | 运行带 `-ClaudeCode` 参数的初始化，在项目中调用 `/video-scout` | Claude Code 2.1.332 已安装并生成项目技能副本，CLI 缺登录 |
| WorkBuddy | 导入通用包里的 `video-scout` 文件夹，打开项目并允许本地命令及目录读写 | 已确认桌面版 5.9.4，导入及工具执行待实测 |
| 其他支持 Agent Skills 的客户端 | 用客户端的目录或 ZIP 导入功能加载同一份 Skill | 可运行下方自检 |

也可把这段话发给你的 Agent：

> 请在我当前打开的 Video Scout 项目中加载 `.agents/skills/video-scout/SKILL.md`。如果你的客户端用自己的技能目录，请按它的方式导入同一个 `video-scout` 文件夹。以项目根目录作为工作目录，执行 `.\video-scout.cmd self-check`，告诉我返回的验证结果。遇到本地命令或项目文件权限问题时，指出确切失败步骤。

完整自动运行需要 Agent 能在这台 Windows 机器运行命令、读取自己的任务、把 JSON 写回项目。只在云端运行的 Agent 可用[手动交接](docs/agent-handoff-v05.md)。替换客户端时继续打开同一份项目，历史库和运行 ID 会一并复用。

[DSH 技能目录](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/skills.md) · [Antigravity 技能](https://antigravity.google/docs/skills?app=antigravity) · [Claude Code 技能](https://code.claude.com/docs/en/skills) · [WorkBuddy 自定义技能](https://developer.cloud.tencent.com/techpedia/2610/20530)

## 用自己的兴趣替换 V2

默认的 [V2 分类](docs/content-taxonomy-v2.md) 是作者的真实兴趣示例。初始化会从示例复制一份本机配置，请编辑 `.video-scout/taxonomy-v2.md`。更新 Release 或重新初始化会保留你的配置。保留 `## 3.` 和 `## 4.` 的标题编号，在第 3 节增删或替换主动筛选栏目。每个子类使用唯一的 `NN.NN` 编号，并与所属栏目的前两位一致。例如：

```markdown
### 13｜摄影与后期
| 子类 | 关注内容 |
| --- | --- |
| 13.01 夜景拍摄 | 有实拍对照、曝光参数或可复现步骤；泛器材盘点不纳入 |
```

运行 `.\video-scout.cmd taxonomy check` 检查格式。每批固定当时的分类快照，改动从下一批开始生效。旧主题下因不相关跳过的候选可以重新初筛，已看、不感兴趣和已推荐等历史仍生效。评分和榜单规则继续按原流程执行。

## 继续一轮筛选

告诉 Agent「继续运行 ID 为 <ID> 的 Video Scout 批次」。用 `status ID` 看待办，用 `report ID` 重出报告。报告标明 COMPLETE 或 PARTIAL。也可以让 Agent 把视频标为想看、已看或不感兴趣。

已有 V0.4 历史时，先停掉旧版本的运行并备份项目的 `.video-scout/`。在旧项目更新程序文件，或把这份本机数据目录复制到新项目，再按原 ID 续跑。历史、证据与任务使用原 SQLite 路径；有效的已完成记录会复用。

## 250 条实测

以作者示例 V2 和 Codex `gpt-6.2-sol` 跑一批 250 条去重候选（首页 200、关注 50）。跑后使用同一模型按标题与可用片头证据复核，详见[评测记录](docs/evaluation-v05.md)。

| 指标 | 本次结果 |
| --- | --- |
| 初筛准确率（同模型事后复核一致率） | 97.45%（229/235） |
| 初筛误删率 | 3.42%（4/117） |
| 无法复核 | 15/250 |
| 通过初筛进入整片取证 | 114/250 |
| 初筛 token | 输入 1,106,314（其中缓存 173,312），输出 29,568 |
| 事后复核 token | 输入 181,983，输出 6,744 |
| 整片评审 token | 输入 2,977,061（其中缓存 1,748,864），输出 89,335 |

初筛用量包含交错取证产生的小批次和一次格式校验重试。本次提交了 100 条整片评审，14 条缺少可用全文证据。整片评审另有 83 条待事实或画面核查，榜单推荐 1 条，报告状态为 PARTIAL。本次数据用于描述这个模型和这批视频。

[任务交接与客户端适配](docs/agent-handoff-v05.md) · [评测方法](docs/evaluation-v05.md) · [许可证](LICENSE)
