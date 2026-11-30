[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[A-Za-z0-9_-]{1,80}$')][string]$Run,
    [Parameter(Mandatory=$true)][string]$Model,
    [switch]$DirectLocalExecution
)
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $OutputEncoding
$root = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $root 'video-scout.cmd'
$dir = Join-Path $root ".video-scout/evaluation/$Run"
New-Item -ItemType Directory -Path $dir -Force | Out-Null
$log = Join-Path $dir 'full-review.jsonl'
$flags = @('--sandbox','workspace-write')
if ($DirectLocalExecution) {
    $flags = @('--disable','unified_exec','--sandbox','danger-full-access')
}

Push-Location $root
try {
    while ($true) {
        $queue = @((& $cli review-queue $Run | Out-String | ConvertFrom-Json))
        if ($LASTEXITCODE -ne 0) { throw 'Could not read the full-review queue.' }
        if (!$queue.Count) { break }
        $ids = @($queue | ForEach-Object { $_.task_id })
        $reviewer = "codex-$Model"
        $prompt = @"
使用本项目的 Video Scout Skill，完成运行 $Run 的以下已准备好任务：$($ids -join ', ')。
以本机命令读取证据，按范围逐段获取。遵循真实分集哈希、逐集进度、五维规则及引文校验。save-review-parts 每集只交 1–3 条真实引文，note 最多 600 字符；整片结果的证据为 2–5 条。只使用上面列出的任务。跳过发现、片头和额外媒体获取。影响推荐的主张可查公开一手资料，结果中记录实际查到的来源。授权评审者字段用 $reviewer。工作文件只写 .video-scout 下，提交使用 import-review。处理失败时报告具体原因。不要改动项目源码，不要访问其他文件。
"@
        $prompt | codex exec --json @flags -m $Model - |
            ForEach-Object { [IO.File]::AppendAllText($log, $_ + [Environment]::NewLine, $OutputEncoding) }
        if ($LASTEXITCODE -ne 0) { throw 'Codex full review failed.' }
        $remaining = @((& $cli review-queue $Run | Out-String | ConvertFrom-Json) | ForEach-Object { $_.task_id })
        if ($LASTEXITCODE -ne 0 -or !@($ids | Where-Object { $_ -notin $remaining }).Count) {
            throw 'No full-review progress. Check this batch and resume with the same run ID.'
        }
        Write-Host 'Full-review batch advanced.'
    }
} finally { Pop-Location }
