# ScrollLess

**不用刷 B 站首页，也能知道这轮有哪些视频值得花时间。**

**v0.6.1 默认流程** · 片头取证 → **Jev 初筛** → 当前 Agent 整片评审 → 推荐榜

ScrollLess 读取授权后的首页推荐与关注流，按你的兴趣筛选，查字幕或在本机转写，最后给出带证据的观看清单。已看、不感兴趣和推荐记录留在本机，下次筛选会用上。

> **报告示例（虚构条目）**
> 用实测理解布隆过滤器的取舍 · 基础 8/10 + 收藏加分 1
> 先看 P1 12:30–15:10 的误判率对照，再决定是否看完。
> 本轮筛选完毕，也可以返回 0 条推荐。

## 第一次使用

1. 下载并解压 [Windows x64 包](https://github.com/yihan6481-boop/ScrollLess/releases/download/v0.6.1/scrollless-v0.6.1-windows-x64.zip)，在项目根目录的 PowerShell 中运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-windows.ps1`。使用 Claude Code 时可加 `-ClaudeCode` 安装同一份 Skill 到项目的 Claude 技能目录。
2. 在你自己的本机终端运行 `.\scrollless-auth.cmd`，按提示授权 B 站。已有有效授权会复用。凭据只进本机向导。向导询问是否额外安装它自带的 ASR 时选 No，ScrollLess 已准备自己的 CPU 转写。
3. 在启动 Agent 的环境中设置 `TYPESAFE_API_KEY`。Jev 接收当前批次的兴趣规则、视频标题、作者和短片头字幕，用于初筛。可以在 TypeSafe 控制台创建 API Key。 [TypeSafe 快速入门](https://docs.typesafe.ai/introduction/quickstart)
4. 用下表的方式打开同一个项目目录，告诉你的 Agent：「使用 ScrollLess，筛选首页 5 条和关注流 2 条，给我值得看的视频和证据」。首次初始化会下载本地运行组件和转写模型。常规报告位于 `runs/<运行 ID>/report.md`。

可选自检为 `.\scrollless.cmd self-check`，使用离线样例验证任务、结果与报告。 `.\scrollless.cmd doctor` 检查实际本地运行组件。首次发现会验证 B 站会话是否可用。输出 `preview_backend: jev` 和 `jev_configured: true` 时，说明当前进程能读到 Jev 的配置。

`screen RUN` 准备片头证据，`preview RUN` 调用 Jev 并写入初筛结果。已有待初筛批次时，可用 `preview RUN 1` 只试一条。Jev 调用失败时会保留已完成结果，用同一运行 ID 可以继续。

## 用一句话设置兴趣

在你使用的 Agent 里直接说：

| 想做什么 | 可以这样说 |
| --- | --- |
| 设置我的兴趣 | 「以后想看 AI 工具、摄影和学习方法，跳过泛 AI 新闻。」 |
| 查看我的兴趣 | 「我现在在筛哪些内容？」 |
| 修改我的兴趣 | 「加上做饭。摄影主要看夜景实拍。」 |

Agent 会整理、保存并用简短一句话确认。只说主题名就够了，分类编号由程序自动处理。长期兴趣从下一批生效，续跑仍使用原批次的分类。你也可以说「只在这次筛摄影」，这次的范围会跟随该批次，长期兴趣保存在本机。直接试用时可使用[兴趣示例](docs/interests-example.md)。

<details>
<summary>进阶用法：手动编辑兴趣文件</summary>

本机配置在 `.video-scout/interests.md`。从旧版升级时，已有兴趣会自动沿用。保留 `## 3.` 和 `## 4.` 两个标题编号，在第 3 节修改主动关注主题。子类使用唯一的 `NN.NN` 编号，前两位与所属栏目一致。运行 `.\scrollless.cmd taxonomy check` 可检查格式。

</details>

## Agent 安装与验证

[下载通用 Skill 包](https://github.com/yihan6481-boop/ScrollLess/releases/download/v0.6.1/scrollless-v0.6.1-skill.zip)。

| Agent | 怎么加载 | 客户端兼容实测 |
| --- | --- | --- |
| Codex | 打开项目，调用项目自带的 `$scrollless` | CLI 0.172.0 已通过 Skill 加载和离线任务自检 |
| DeepSeek Harness（DSH） | 在项目目录启动 DSH，加载 `.agents/skills/scrollless/` | 原版已跑通 7 条真实候选。Windows 下 `workspace-write` 曾因子进程启动报 `EPERM` |
| Google Antigravity CLI | 在项目目录启动 `agy`，调用 `/scrollless` | CLI 1.5.20 使用 Gemini 通过 Skill 加载和离线任务自检 |
| Claude Code | 运行带 `-ClaudeCode` 参数的初始化，在项目中调用 `/scrollless` | Claude Code 2.1.332 已安装并生成项目技能副本，CLI 缺登录 |
| WorkBuddy | 导入通用包里的 `scrollless` 文件夹，打开项目并允许本地命令及目录读写 | 已确认桌面版 5.9.4，导入及工具执行待实测 |
| 其他支持 Agent Skills 的客户端 | 用客户端的目录或 ZIP 导入功能加载同一份 Skill | 可运行下方自检 |

也可把这段话发给你的 Agent：

> 请在我当前打开的 ScrollLess 项目中加载 `.agents/skills/scrollless/SKILL.md`。如果你的客户端用自己的技能目录，请按它的方式导入同一个 `scrollless` 文件夹。以项目根目录作为工作目录，执行 `.\scrollless.cmd self-check`，告诉我返回的验证结果。遇到本地命令或项目文件权限问题时，指出确切失败步骤。

完整自动运行需要 Agent 能在这台 Windows 机器运行命令、读取自己的任务、把 JSON 写回项目。只在云端运行的 Agent 可用[手动交接](docs/agent-handoff-v05.md)。替换客户端时继续打开同一份项目，历史库和运行 ID 会一并复用。

[DSH 技能目录](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/skills.md) · [Antigravity 技能](https://antigravity.google/docs/skills?app=antigravity) · [Claude Code 技能](https://code.claude.com/docs/en/skills) · [WorkBuddy 自定义技能](https://developer.cloud.tencent.com/techpedia/2610/20530)

## 继续一轮筛选

告诉 Agent「继续运行 ID 为 <ID> 的 ScrollLess 批次」。用 `status ID` 看待办，用 `report ID` 重出报告。报告标明 COMPLETE 或 PARTIAL。也可以让 Agent 把视频标为想看、已看或不感兴趣。

已有 Video Scout 历史时，先停掉旧版本的运行并备份项目的 `.video-scout/`。在旧项目更新程序文件，或把这份本机数据目录复制到新项目，再按原 ID 续跑。历史、证据与任务使用原 SQLite 路径；有效的已完成记录会复用。旧版的 `video-scout.cmd` 和 `video-scout-auth.cmd` 仍可调用。

## v0.5.0 历史评测（GPT 初筛）

这份数据来自 v0.5.0。那一版用当时的兴趣配置和 Codex `gpt-6.2-sol` 跑了一批 250 条去重候选（首页 200、关注 50）。跑后使用同一模型按标题与可用片头证据复核，详见[评测记录](docs/evaluation-v05.md)。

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
