# 整片评审协议

`SKILL.md` 的「整片评审与榜单」一节在需要逐条评审时读取本文件。所有命令都在项目根目录用 `scrollless.cmd` 运行。

## 1. 选择读取方式

| 情况 | 命令 |
| --- | --- |
| 先准备评审任务 | `prepare RUN` |
| 材料短，一次读完（最多 5 条，共用同一份分类与评分规则） | `review-batch RUN` |
| `review-batch` 的输出被截断，或单条材料读不完 | `review-queue RUN` 领取任务，再对每个任务执行 `read-review RUN TASK` |
| 任务含多集 | 对每一集执行 `read-review-part RUN TASK PAGE` |

`read-review` 会返回该任务的评审规则、schema 和材料，评审时以它的输出为准。

## 2. 多集材料的逐集保存

1. 用 `read-review-part RUN TASK PAGE` 读取一集。返回 `next_offset` 时，执行 `read-review-part RUN TASK PAGE OFFSET` 继续读，直到 `next_offset` 为空。
2. 每集保存：最多 600 字符的短笔记，加 1–3 条实际引文。
3. 用 `save-review-parts RUN FILE REVIEWER` 保存，文件内容是：

```json
{
  "task_id": "...",
  "parts": [
    {
      "page": 1,
      "hash": "该集的实际分集哈希",
      "note": "不超过 600 字符的短笔记",
      "evidence": [
        {"page": 1, "start": 750, "end": 762, "quote": "可核对的短引文"}
      ]
    }
  ]
}
```

4. 已完成的集会复用记录，不必重读。
5. 所有集覆盖完成后，才给整片评分。

## 3. 证据与判断规则

- `hash` 用当前任务的实际分集哈希，`quote` 必须能在材料里核对到。
- 全片确认主题不符：按任务说明返回空分类与空评分。
- 证据互相冲突：执行 `hold-review-part RUN TASK PAGE REASON` 留待核查。
- 只有口播材料时，只判断口播内容；内容依赖画面时，在结果里写明这一限制。
- 影响推荐的时效性主张（版本、价格、政策、事件等）：只针对已写入证据的主张，查公开一手资料并记录来源。

## 4. 上传结果

用 `import-review RUN FILE REVIEWER` 上传，文件内容为 `[{task_id, result}]`。`result` 的字段以该任务 `read-review` 输出的 schema 为准（仓库里的 `schemas/review-v04.schema.json` 是对应的 schema 文件）。

## 5. 榜单排序

榜单依次通过兴趣范围、五维评分、证据和历史规则的检查，之后按收藏、点赞加分排序。具体权重以 `report RUN` 的实现为准，不要在评审结果里自行调整分数去影响排序。

## 6. 恢复全文取证或评审

- 全文取证因空字幕、覆盖缺口或异常时间戳卡住时，执行 `recheck-full-evidence RUN` 做一次专项复查。复查成功且所有分集材料齐全时会进入评审队列。仍然失败的条目保留原因，再用 `status RUN` 查看。
- 字幕疑似串片且已标记待查时，执行 `repair-review-evidence RUN TASK`。成功后使用返回的新任务 ID。
- 带 `blocker` 的结果已提交时，用 `status RUN` 找到待补证据的视频和 `review_id`，再执行 `reopen-review RUN TASK`。它保留原结论和分集笔记，并返回新任务 ID。用 `read-review` 查看原来的疑点和评审结果。需要重读已完成的分集时，用 `read-review-part`。根据实际查证结果更新评分、理由和来源，疑点解决后将 `blocker` 设为 `null`，用新 ID 执行 `import-review`。还有疑点时保留 `blocker`，该条继续待核查。
