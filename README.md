# ScrollLess

**不用刷 B 站首页，也能知道这轮有哪些视频值得花时间。**

ScrollLess 按你的兴趣筛选 B 站首页推荐和关注流，用 AI 总结推荐视频讲了什么、有哪些收获、为什么值得看。缺少可用字幕时，会在音频可访问的情况下用本机转写。已看、不感兴趣和推荐记录保存在本机，下次筛选会参考。

> **报告示例（虚构条目）**
>
> **用实测理解布隆过滤器的取舍**
>
> 作者实测了不同位数组大小和哈希函数数量下的误判率，解释了怎样在固定内存下选参数。适合想知道布隆过滤器在什么条件下划算的人。
>
> 如果这轮没有合适的视频，清单可以为空。

## 开始前先确认

- 电脑是 Windows 10/11 的 x64 版本。macOS 和 Linux 暂不支持。
- 有一个能在这台电脑上执行命令、读写项目文件的 Agent，见[下表](#agent-安装与验证)。只在云端运行的 Agent 只能[手动交接](docs/agent-handoff-v05.md)。
- 有 B 站账号，以及一个 TypeSafe API Key（第 3 步获取、第 4 步设置）。TypeSafe 对新用户的开放情况可能变化，暂时拿不到 Key 也能用，见[没有 Jev Key 时](#没有-jev-key-时)。
- 能联网下载运行组件：初始化会从 nodejs.org、GitHub、PyPI 和 Hugging Face 下载。组件和转写模型体积较大，耗时取决于网速；网络受限时下载可能失败，重新运行同一命令即可继续。

## 第一次使用

想省事的话，可以把解压后的项目目录交给 Agent，说「帮我初始化 ScrollLess」，它会完成第 1 步。第 2 步的 B 站授权、第 3 步获取 Key 和第 4 步设置 Key 必须由你本人操作。

1. [下载 Windows x64 包](https://github.com/yihan6481-boop/ScrollLess/releases/download/v0.6.6/scrollless-v0.6.6-windows-x64.zip)并解压。在解压目录中打开 PowerShell，运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-windows.ps1`。首次初始化会下载运行组件和转写模型。使用 Claude Code 时，在命令末尾加 `-ClaudeCode`。
2. 在本机终端运行 `.\scrollless-auth.cmd`，按提示授权 B 站。已有有效授权会自动复用，登录凭据只填在本机向导里。向导询问是否额外安装语音转写时，选 No 即可，ScrollLess 已准备本机转写。
3. 获取 API Key：在 TypeSafe 控制台创建一个 API Key，参考 [TypeSafe 快速入门](https://docs.typesafe.ai/introduction/quickstart)。
4. 设置 API Key：在 PowerShell 运行 `setx TYPESAFE_API_KEY "你的 Key"`，然后重新打开终端和 Agent，新环境才能读到。Jev 会用本轮兴趣、视频标题、作者和前 20 秒范围内的短字幕做初筛，这些内容会发送到 TypeSafe 的服务（`api.typesafe.ai`）。B 站登录凭据不会发送。通过初筛且有可用字幕的视频，由你的 Agent 结合全文评审。
5. 在同一个项目目录中打开 Agent，按[下表](#agent-安装与验证)加载 ScrollLess。可以直接说「用 ScrollLess 筛一下 B 站，总结哪些视频值得看、能学到什么。」

默认筛选首页 100 条、关注流 20 条，规模较大。如果初筛由 Agent 来做，会消耗不少额度，见[没有 Jev Key 时](#没有-jev-key-时)。首次想快速验证流程，可以指定首页 5 条、关注流 2 条。条数越多、需要本机转写的视频越多，耗时越长，可以随时让 Agent 查看进度。没有合适的视频时，清单可以为空。

生成的报告保存在 `runs/<运行 ID>/report.md`。

## 没有 Jev Key 时

TypeSafe 可能限制新用户注册或需要排队。没有 Key 时，可以让你的 Agent 自己做片头初筛，其余流程不变。对 Agent 说：「我没有 TypeSafe Key，初筛请你来做。」

和 Jev 相比有两点不同：片头初筛用的是你的 Agent 所用模型的额度，视频标题、作者和前 20 秒字幕会发给你的 Agent 的模型，而不是 TypeSafe；Agent 每次领取最多 15 条，条数多时轮次更多。命令细节见 [Agent 兼容与手动交接](docs/agent-handoff-v05.md)。

**初筛不要用最贵的模型。** 初筛只判断视频主题是否相关，输入只有标题、作者和前 20 秒字幕，输出是一个决定加一句理由，用价格低的模型就够。让 Agent 用你的客户端里最便宜、又能稳定输出合格 JSON 的那一档做这一步，贵的主力模型留给整片评审。便宜模型是否够用我们没有逐个测过，先跑一批，如果导入结果连续被校验拒绝，或者你发现该看的视频被跳过，再上调一档。

反面教材：作者早期用 `gpt-6.2-sol` 做初筛评测，250 条候选的初筛阶段就用了约 110 万输入 token，额度消耗很快。完整数据见[初筛评测与用量记录](docs/evaluation-v05.md)。

## 语音转写：默认 CPU，可选 GPU

视频没有可用字幕时，ScrollLess 会在本机转写音频。默认使用 CPU，初始化时已经准备好，不需要显卡。

有 NVIDIA 显卡、想更快的话，可以在启动 Agent 的环境里设置 `SCROLLLESS_ASR=gpu`（例如 `setx SCROLLLESS_ASR gpu`，然后重新打开终端和 Agent）。GPU 模式依赖 B 站 MCP 在用户目录 `.bilibili-mcp\asr` 里的 GPU 转写环境，本项目的初始化不会安装它。运行 `.\scrollless.cmd doctor`，看到 `asr_device` 为 `gpu` 且 `gpu_asr` 为 `true`，说明可用。

## 它不会自动运行

ScrollLess 只在你让 Agent 发起时才运行，不会在后台定时筛选。整片评审由 Agent 完成，所以 Agent 需要在线。如果你的 Agent 支持定时任务，可以让它定期执行同一句话，比如「用 ScrollLess 筛首页 100 条、关注流 20 条」。

需要你偶尔处理的只有两件事：B 站授权失效时重新运行 `.\scrollless-auth.cmd`，以及更换电脑或 Agent 环境后重新设置 `TYPESAFE_API_KEY`。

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

[下载通用 Skill 包](https://github.com/yihan6481-boop/ScrollLess/releases/download/v0.6.6/scrollless-v0.6.6-skill.zip)。

| Agent | 怎么加载 | 验证进度 |
| --- | --- | --- |
| Codex | 打开项目，调用 `$scrollless` | 已通过技能加载和离线自检 |
| DeepSeek Harness（DSH） | 在项目目录启动 DSH，加载 `.agents/skills/scrollless/` | 已用真实 B 站候选试跑 |
| Google Antigravity CLI | 在项目目录启动 `agy`，调用 `/scrollless` | 已通过技能加载和离线自检 |
| Claude Code | 初始化时加 `-ClaudeCode`，在项目中调用 `/scrollless` | 已生成项目技能，完整运行待验证 |
| WorkBuddy | 导入通用包里的 `scrollless` 文件夹，打开项目并允许本地命令和项目文件读写 | 导入和运行待验证 |
| 其他支持 Agent Skills 的客户端 | 用客户端的目录或 ZIP 导入功能加载同一份技能 | 可用离线自检验证接入 |

自动运行需要 Agent 能在这台 Windows 机器上执行命令并读写项目文件。只在云端运行的 Agent 可以[手动交接](docs/agent-handoff-v05.md)。[客户端验证详情](docs/agent-handoff-v05.md#客户端验证记录)

- 通用 Skill 包只含技能说明，必须和 Windows 包放在同一台电脑上一起使用。
- Claude Code 用 `-ClaudeCode` 生成的是项目里的一份技能副本。更新项目文件后，重新运行一次初始化命令来刷新它。
- DSH 在 `workspace-write` 沙箱下曾出现子进程启动报 `EPERM`。遇到时需要放宽它的命令执行权限。

## 数据保存在哪里

兴趣和历史记录在 `.video-scout\` 目录里（历史记录是其中的 `history.sqlite`），报告在 `runs\`。这两个目录都不会被提交到 Git。换电脑时，把它们一起复制过去。

## 继续筛选

告诉 Agent「继续上次的 ScrollLess 筛选，运行 ID 是 `……`。」调用暂时失败时，已保存的结果可以用同一运行 ID 接着跑。你也可以让 Agent 把视频标记为想看、已看或不感兴趣。

<details>
<summary>自检、排查与续跑命令</summary>

- `.\scrollless.cmd self-check` 用离线样例验证任务和报告。
- `.\scrollless.cmd doctor` 检查本机运行组件。看到 `preview_backend: jev` 和 `jev_configured: true` 表示启动进程能读到 Jev 配置。B 站会话在首次发现候选时验证。
- `screen RUN` 准备片头字幕，`preview RUN 1` 在已有待初筛批次里先试一条 Jev 请求，`preview RUN` 继续处理该批次。
- `resume RUN` 复核 Jev 待定候选一次，并为放行的视频准备全文。只想先复核少量候选可用 `recheck-preview RUN 5`。
- 发现某条候选的字幕串片时，用 `repair-preview-evidence RUN BV` 在原批次以本机 ASR 重做该条初筛。
- `status RUN` 查看进度，`report RUN` 重新生成报告。报告用 `COMPLETE` 或 `PARTIAL` 标明本轮是否还有待处理的项目。
- `recheck-full-evidence RUN` 专项复查空字幕、覆盖缺口和异常时间戳。已提交的精读结果若仍有疑点，用 `reopen-review RUN TASK` 重新打开，然后在返回的新任务上补证、提交。

</details>

<details>
<summary>从 Video Scout 升级</summary>

先停掉旧版运行，备份项目的 `.video-scout/`。可以在旧项目更新程序文件，也可以把该数据目录复制到新项目，再用原运行 ID 续跑。换 Agent 时打开同一个项目即可继续使用已有历史和运行记录。旧命令 `video-scout.cmd` 和 `video-scout-auth.cmd` 仍可调用。

</details>

[初筛评测与用量记录](docs/evaluation-v05.md) · [许可证](LICENSE)
