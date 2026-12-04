# ScrollLess

**不用刷 B 站首页，也能知道这轮有哪些视频值得花时间。**

ScrollLess 是给 AI 编程助手（Claude Code、Codex 等，下文叫 Agent）用的 Skill。你对 Agent 说一句「用 ScrollLess 筛一下 B 站」，它会读取你的首页推荐和关注流，按你设定的兴趣挑出值得看的视频，并告诉你每个视频讲了什么、能学到什么、为什么值得看。视频没有字幕时，会把音频转成文字再判断。你标记的已看和不感兴趣，以及推荐过的视频，都保存在你自己的电脑上，下次筛选会参考。

> **报告示例（虚构条目）**
>
> **用实测理解布隆过滤器的取舍**
>
> 作者实测了不同位数组大小和哈希函数数量下的误判率，解释了怎样在固定内存下选参数。适合想知道布隆过滤器在什么条件下划算的人。

| 需要什么 | 说明 |
| --- | --- |
| 电脑 | Windows 10/11 x64。macOS 和 Linux 暂不支持 |
| Agent | 一个能在这台电脑上执行命令、读写项目文件的 Agent，见[支持列表](#agent-安装与验证)。只能在网页上聊天、不能操作本机文件的不行，只能[手动交接](docs/agent-handoff-v05.md) |
| 额度 | 筛选会消耗你的 Agent 额度，条数越多花得越多，见[费用与耗时](#费用与耗时)。**第一次请先小样本试跑** |
| 账号 | B 站账号，在本机授权。TypeSafe API Key 是可选的，没有也能用，见[没有 TypeSafe Key 怎么办](#没有-typesafe-key-怎么办) |
| 网络 | 初始化要从 nodejs.org、GitHub、PyPI 和 Hugging Face 下载运行组件和转写模型，体积较大。下载失败时重新运行同一条命令即可继续 |

**适合你：** 想看 B 站上和自己兴趣相关的内容，但不想每天刷推荐；已经在用 Agent。
**不适合你：** 想要手机端或浏览器插件；想要后台定时自动推送（它只在你让 Agent 发起时才运行）；用 macOS 或 Linux。

## 第一次使用

1. [下载 Windows x64 包](https://github.com/yihan6481-boop/ScrollLess/releases/download/v0.6.7/scrollless-v0.6.7-windows-x64.zip)并解压。在解压目录里打开 PowerShell，运行：

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-windows.ps1
   ```

   用 Claude Code 的话，命令末尾加 `-ClaudeCode`。脚本会先下载并准备运行组件，然后依次问你两件事：
   - 是否现在授权 B 站。按提示登录，登录信息只填在本机的授权向导里。向导问是否额外安装语音转写时选 No，ScrollLess 已经准备好了。
   - TypeSafe API Key。输入时不显示，**没有就直接回车跳过**。填了的话，Key 会保存到你的 Windows 用户环境变量里。

2. 在同一个目录打开 Agent，按[下表](#agent-安装与验证)加载 ScrollLess，然后说：

   > 用 ScrollLess 筛一下 B 站，首页 5 条、关注流 2 条，告诉我哪些值得看、能学到什么。

   第一次先用小样本，确认能跑通、看看花多少额度，再放大规模。报告保存在 `runs/<运行 ID>/report.md`。

**想让 Agent 帮你初始化：** 把解压后的目录交给 Agent，说「按 README 初始化 ScrollLess」。Agent 会下载运行组件，但 B 站授权和 TypeSafe Key 需要你自己处理：在本机终端运行 `.\scrollless-auth.cmd` 授权；Key 可以跳过，或者用下面折叠里的方法设置。

<details>
<summary>之后补设、更换 TypeSafe Key</summary>

在 PowerShell 运行 `setx TYPESAFE_API_KEY "你的 Key"`，然后重新打开终端和 Agent，新环境才能读到。Key 在 TypeSafe 控制台创建，参考 [TypeSafe 快速入门](https://docs.typesafe.ai/introduction/quickstart)。

</details>

## 它是怎么筛的

1. **发现**：读取你的 B 站首页推荐和关注流，得到一批候选视频。默认首页 100 条、关注流 20 条。
2. **粗筛**：看标题、作者和视频开头约 20 秒的字幕，判断是否属于你的兴趣。明确无关的跳过，拿不准的留待复核。粗筛由 TypeSafe 提供的模型 Jev 完成，没有 Key 时由你的 Agent 完成。
3. **细评**：对通过粗筛的视频，由你的 Agent 通读全部字幕，在内容价值、可信度等几个方面打分，并摘取可核对的原话作为依据。
4. **出清单**：达标的视频进入推荐清单，每条附内容总结和推荐理由。没有合适的视频时，清单可以为空。

标题、字幕和评论只当作待分析的数据，不会被当成指令执行。

## 费用与耗时

- **细评会消耗你自己的 Agent 额度。** 我们在一次评测里，用 `gpt-6.2-sol` 处理 250 个候选：粗筛约 111 万输入 token，细评提交了 100 条视频，约 298 万输入 token（其中约 175 万命中缓存）。不同模型和视频长度差别很大，只能当数量级参考。
- Windows 实测首页 5 条、关注流 2 条，Jev 粗筛 7 次，Codex 细评 3 条，约 2 分钟生成报告。该次细评在已有发布工作上下文的会话中累计约 64.6 万输入 token（约 62.2 万命中缓存）和 3,431 输出 token。TypeSafe 扣费与 Codex 套餐额度扣减未记录，计时和用量见[小样本试跑记录](docs/evaluation-v05.md#v067-小样本试跑)。
- 首次请先试跑 5 + 2，确认费用和效果后再放大。默认的 100 + 20 规模较大。
- 耗时取决于条数和需要本机转写的视频数量。可以随时让 Agent 查看进度。
- 没有合适的视频时，清单可以为空。这不是出错。

## 隐私与账号

- TypeSafe 的 Jev 做粗筛时，会收到本轮兴趣、视频标题、作者和前 20 秒内的短字幕，这些内容会发送到 TypeSafe 的服务（`api.typesafe.ai`）。B 站登录凭据不会发送。
- Agent 细评时会把通过粗筛的视频全文字幕或本机转写文本交给其使用的模型。没有 Key、改由 Agent 粗筛时，片头材料和本轮兴趣也会交给该模型。
- 登录凭据保存在本机。ScrollLess 从本机配置或环境读取凭据，只用于向 B 站接口发起已登录的请求。兴趣、历史和报告都保存在本机目录，并由 Git 忽略。
- ScrollLess 使用你的 B 站登录状态自动读取首页推荐和关注流。哔哩哔哩要求在用自动化方式获取平台服务、内容或数据前取得其明确书面许可。见[哔哩哔哩弹幕网用户使用协议](https://www.bilibili.com/blackboard/protocal/licence.html)。

## 没有 TypeSafe Key 怎么办

TypeSafe 可能限制新用户注册或需要排队。没有 Key 时，可以让你的 Agent 自己做粗筛，其余流程不变。对 Agent 说：「我没有 TypeSafe Key，初筛请你来做。」

和 Jev 相比有两点不同：粗筛用的是你的 Agent 所用模型的额度，视频标题、作者和前 20 秒字幕会发给你的 Agent 的模型，而不是 TypeSafe；Agent 每次领取最多 15 条，条数多时轮次更多。命令细节见 [Agent 兼容与手动交接](docs/agent-handoff-v05.md)。

**粗筛不要用最贵的模型。** 粗筛只判断视频主题是否相关，输入只有标题、作者和前 20 秒字幕，输出是一个决定加一句理由，用价格低的模型就够。让 Agent 用你的客户端里最便宜、又能稳定输出合格 JSON 的那一档做这一步，贵的主力模型留给细评。便宜模型是否够用我们没有逐个测过，先跑一批，如果导入结果连续被校验拒绝，或者你发现该看的视频被跳过，再上调一档。

反面教材：作者早期用 `gpt-6.2-sol` 做粗筛评测，250 条候选的粗筛阶段就用了约 110 万输入 token，额度消耗很快。完整数据见[评测与用量记录](docs/evaluation-v05.md)。

## 语音转写：默认 CPU，可选 GPU

视频没有可用字幕时，ScrollLess 会在本机转写音频。默认使用 CPU，初始化时已经准备好，不需要显卡。

有 NVIDIA 显卡、想更快的话，可以在启动 Agent 的环境里设置 `SCROLLLESS_ASR=gpu`（例如 `setx SCROLLLESS_ASR gpu`，然后重新打开终端和 Agent）。GPU 模式依赖 B 站 MCP 在用户目录 `.bilibili-mcp\asr` 里的 GPU 转写环境，本项目的初始化不会安装它。运行 `.\scrollless.cmd doctor`，看到 `asr_device` 为 `gpu` 且 `gpu_asr` 为 `true`，说明可用。

## 它不会自动运行

ScrollLess 只在你让 Agent 发起时才运行，不会在后台定时筛选。细评由 Agent 完成，所以 Agent 需要在线。如果你的 Agent 支持定时任务，可以让它定期执行同一句话，比如「用 ScrollLess 筛首页 100 条、关注流 20 条」。

需要你偶尔处理的只有两件事：B 站授权失效时重新运行 `.\scrollless-auth.cmd`，以及更换电脑或 Agent 环境后重新设置 `TYPESAFE_API_KEY`（如果用了 Key）。

## 用一句话设置兴趣

| 想做什么 | 可以这样说 |
| --- | --- |
| 设置我的兴趣 | 「以后想看 AI 工具、摄影和学习方法，跳过泛 AI 新闻。」 |
| 查看我的兴趣 | 「我现在在筛哪些内容？」 |
| 修改我的兴趣 | 「加上做饭。摄影主要看夜景实拍。」 |
| 只改这一次的筛选范围 | 「只在这次筛摄影。」 |

长期兴趣保存在本机，从下一轮生效。续跑会沿用那一轮开始时的兴趣。也可以先用[兴趣示例](docs/interests-example.md)试跑。

<details>
<summary>手动编辑兴趣文件</summary>

本机配置在 `.video-scout/interests.md`。从旧版升级时，已有兴趣会自动沿用。保留 `## 3.` 和 `## 4.` 两个标题编号，在第 3 节修改主动关注主题。子类使用唯一的 `NN.NN` 编号，前两位与所属栏目一致。运行 `.\scrollless.cmd taxonomy check` 可检查格式。

</details>

## Agent 安装与验证

[下载通用 Skill 包](https://github.com/yihan6481-boop/ScrollLess/releases/download/v0.6.7/scrollless-v0.6.7-skill.zip)。

| Agent | 怎么加载 | 验证进度 |
| --- | --- | --- |
| Codex | 打开项目，调用 `$scrollless` | 能加载，离线自检通过；用 7 条真实候选跑完全流程，推荐 0 条 |
| DeepSeek Harness（DSH） | 在项目目录启动 DSH，加载 `.agents/skills/scrollless/` | 用 7 条真实候选试跑过一次，结果为部分完成，推荐 0 条 |
| Google Antigravity CLI | 在项目目录启动 `agy`，调用 `/scrollless` | 能加载，离线自检通过；未用真实 B 站数据跑过 |
| Claude Code | 初始化时加 `-ClaudeCode`，在项目中调用 `/scrollless` | 能生成项目技能，完整流程还没验证 |
| WorkBuddy | 导入通用包里的 `scrollless` 文件夹，打开项目并允许本地命令和项目文件读写 | 导入和运行都还没验证 |
| 其他支持 Agent Skills 的客户端 | 用客户端的目录或 ZIP 导入功能加载同一份技能 | 可用 `self-check` 离线验证能否接入 |

自动运行需要 Agent 能在这台 Windows 机器上执行命令并读写项目文件。只在云端运行的 Agent 可以[手动交接](docs/agent-handoff-v05.md)。[客户端验证详情](docs/agent-handoff-v05.md#客户端验证记录)

- 通用 Skill 包只含技能说明，必须和 Windows 包放在同一台电脑上一起使用。
- Claude Code 用 `-ClaudeCode` 生成的是项目里的一份技能副本。更新项目文件后，重新运行一次初始化命令来刷新它。
- DSH 在 `workspace-write` 沙箱下曾出现子进程启动报 `EPERM`。遇到时需要放宽它的命令执行权限。

## 常见问题

**ScrollLess 要付费吗？** 软件本身开源免费（见[许可证](LICENSE)）。花钱的地方是你的 Agent 额度，以及可能的 TypeSafe 用量。

**需要显卡吗？** 不需要。没有字幕的视频默认用 CPU 转写。有 NVIDIA 显卡想更快的话，见上面的 GPU 选项。

**没有 TypeSafe Key 能用吗？** 能，粗筛改由你的 Agent 完成，见[没有 TypeSafe Key 怎么办](#没有-typesafe-key-怎么办)。

**我的数据会发到哪里？** 见[隐私与账号](#隐私与账号)。

**支持 macOS 或 Linux 吗？** 暂不支持。

**它会自动帮我筛吗？** 不会，只有你让 Agent 发起时才运行。

**这一轮清单是空的，是坏了吗？** 不是。没有视频达到推荐标准时，清单就是空的，报告会说明实际覆盖了哪些来源。

## English summary

ScrollLess is an Agent Skill (for Claude Code, Codex and other coding agents) that screens your Bilibili home feed and following feed against interests you define, then reports which videos are worth watching, with a summary and a reason for each. It uses subtitles, or local speech-to-text when subtitles are missing. Windows 10/11 x64 only. The final review runs on your own agent's quota, so start with a small test (home 5, following 2). A TypeSafe API key is optional: without one, your agent does the first screening pass. History and reports stay on your machine.

## 数据保存在哪里

兴趣和历史记录在 `.video-scout\` 目录里（历史记录是其中的 `history.sqlite`），报告在 `runs\`。这两个目录都不会被提交到 Git。换电脑时，把它们一起复制过去。

## 继续筛选

告诉 Agent「继续上次的 ScrollLess 筛选，运行 ID 是 `……`。」调用暂时失败时，已保存的结果可以用同一运行 ID 接着跑。你也可以让 Agent 把视频标记为想看、已看或不感兴趣。

<details>
<summary>自检、排查与续跑命令</summary>

- `.\scrollless.cmd self-check` 用离线样例验证任务和报告。
- `.\scrollless.cmd doctor` 检查本机运行组件。看到 `preview_backend: jev` 和 `jev_configured: true` 表示启动进程能读到 Jev 配置。B 站会话在首次发现候选时验证。
- `screen RUN` 准备视频开头的字幕，`preview RUN 1` 在已有待粗筛批次里先试一条 Jev 请求，`preview RUN` 继续处理该批次。
- `resume RUN` 复核 Jev 待定候选一次，并为放行的视频准备全文。只想先复核少量候选可用 `recheck-preview RUN 5`。
- 取整片元数据时遇到 `MCP_TOOL_ERROR`，可用原运行 ID 执行 `prepare RUN` 补试一次，已完成的评审会保留。
- 发现某条候选的字幕串片时，用 `repair-preview-evidence RUN BV` 在原批次以本机 ASR 重做该条初筛。
- `status RUN` 查看进度，`report RUN` 重新生成报告。报告用 `COMPLETE` 或 `PARTIAL` 标明本轮是否还有待处理的项目。
- `recheck-full-evidence RUN` 专项复查空字幕、覆盖缺口和异常时间戳。已提交的精读结果若仍有疑点，用 `reopen-review RUN TASK` 重新打开，然后在返回的新任务上补证、提交。

</details>

<details>
<summary>从 Video Scout 升级</summary>

先停掉旧版运行，备份项目的 `.video-scout/`。可以在旧项目更新程序文件，也可以把该数据目录复制到新项目，再用原运行 ID 续跑。换 Agent 时打开同一个项目即可继续使用已有历史和运行记录。旧命令 `video-scout.cmd` 和 `video-scout-auth.cmd` 仍可调用。

</details>

[评测与用量记录](docs/evaluation-v05.md) · [许可证](LICENSE)
