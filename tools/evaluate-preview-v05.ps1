[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[A-Za-z0-9_-]{1,80}$')][string]$Run,
    [Parameter(Mandatory=$true)][string]$Model
)
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $OutputEncoding
$root = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $root 'video-scout.cmd'
$dir = Join-Path $root ".video-scout/evaluation/$Run"
New-Item -ItemType Directory -Path $dir -Force | Out-Null
$log = Join-Path $dir 'preview.jsonl'
$schema = Join-Path $dir 'preview-output-schema.json'
$reply = Join-Path $dir 'preview-reply.json'
$resultFile = Join-Path $dir 'preview-import.json'
$classification = & $cli taxonomy $Run | Out-String | ConvertFrom-Json
$taxonomy = $classification.active
if ($LASTEXITCODE -ne 0 -or !$taxonomy) { throw 'Could not load the run taxonomy.' }

$schemaTemplate = @'
{"type":"object","additionalProperties":false,"required":["results"],"properties":{"results":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["task_id","decision","subcategory","reason"],"properties":{"task_id":{"type":"string"},"decision":{"type":"string","enum":["PASS_V2","SKIPPED","NEEDS_MORE_EVIDENCE"]},"subcategory":{"type":["string","null"],"enum":ALLOWED_CODES},"reason":{"type":"string"}}}}}}
'@
$codes = ConvertTo-Json -Compress -InputObject (@($classification.codes) + @($null))
[IO.File]::WriteAllText($schema,$schemaTemplate.Replace('ALLOWED_CODES',$codes),$OutputEncoding)

while ($true) {
    $packet = & $cli preview-queue $Run | Out-String | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the preview queue.' }
    if (!$packet.tasks.Count) { break }
    $tasks = ConvertTo-Json -Depth 10 -Compress -InputObject @($packet.tasks)
    $prompt = @"
你正在运行 Video Scout 的片头主题初筛评测。直接用下面的数据返回 JSON，不调用工具。
输出所有任务。

$($classification.preview_rubric)

分类表：
$taxonomy

候选：
$tasks
"@
    Push-Location $root
    try {
        $prompt | codex exec --json --sandbox read-only -m $Model --output-schema $schema --output-last-message $reply - |
            ForEach-Object { [IO.File]::AppendAllText($log, $_ + [Environment]::NewLine, $OutputEncoding) }
        if ($LASTEXITCODE -ne 0) { throw 'Codex preview failed. Keep the same run ID and retry.' }
    } finally { Pop-Location }

    $output = Get-Content -LiteralPath $reply -Raw -Encoding utf8 | ConvertFrom-Json
    $expectedIds = @($packet.tasks | ForEach-Object { $_.task_id } | Sort-Object)
    $returnedIds = @($output.results | ForEach-Object { $_.task_id } | Sort-Object)
    if (Compare-Object -ReferenceObject $expectedIds -DifferenceObject $returnedIds) {
        throw 'Codex returned an incomplete batch.'
    }
    [IO.File]::WriteAllText($resultFile,(ConvertTo-Json -Depth 10 -InputObject @($output.results)),$OutputEncoding)
    & $cli import-preview $Run $resultFile "codex-$Model" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Preview import failed. Inspect the local reply and retry.' }
    Write-Host "Imported $($output.results.Count) preview decisions."
}
