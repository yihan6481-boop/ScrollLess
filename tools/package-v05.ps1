[CmdletBinding()]
param([string]$Destination)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (!$Destination) { $Destination = Join-Path $root 'release' }
$Destination = [IO.Path]::GetFullPath($Destination)
New-Item -ItemType Directory -Path $Destination -Force | Out-Null
$stage = Join-Path ([IO.Path]::GetTempPath()) ('video-scout-package-' + [Guid]::NewGuid().ToString('N'))
$windows = Join-Path $stage 'scrollless'
$skill = Join-Path $stage 'skill/scrollless'
New-Item -ItemType Directory -Path $windows,$skill -Force | Out-Null

try {
    $files = @(
        'LICENSE','README.md','AGENTS.md','.gitignore','package.json','package-lock.json',
        'setup-windows.ps1','scrollless.cmd','scrollless-auth.cmd','video-scout.cmd','video-scout-auth.cmd',
        '.agents/skills/scrollless/LICENSE','.agents/skills/scrollless/SKILL.md',
        '.agents/skills/scrollless/agents/openai.yaml','config/model-routing-v04.json',
        'docs/content-taxonomy-v2.md','docs/agent-handoff-v05.md','docs/evaluation-v05.md',
        'prompts/full-review-v04.md','prompts/preview-adjudication-v04.md','prompts/preview-v04.md',
        'schemas/review-v04.schema.json','schemas/preview-adjudication-v04.schema.json','schemas/preview-v04.schema.json',
        'tools/agent-review-v05.mjs','tools/asr-local-v04.py','tools/cache-v04.mjs','tools/discovery-adapter-v04.mjs',
        'tools/discovery-batch-v05.mjs','tools/discovery-cards.mjs','tools/discovery-http-v04.mjs',
        'prompts/agent-preview-v05.md','tools/evaluation-v05.mjs','tools/evaluate-check-v05.ps1',
        'tools/evaluate-full-compact-v05.ps1','tools/evaluate-full-v05.ps1','tools/evaluate-preview-v05.ps1','tools/evidence-v04.mjs',
        'tools/gpu-v04.mjs','tools/history.mjs','tools/interests-v05.mjs','tools/jev-preview-v05.mjs','tools/mcp-stdio-v04.mjs','tools/media-prefix.mjs',
        'tools/media-v04.mjs','tools/ollama-preview-v04.mjs','tools/pipeline-v04.mjs','tools/pipeline-v05.mjs',
        'tools/preview-adjudication-v04.mjs','tools/qwen-preview-store-v04.mjs','tools/review-queue-v04.mjs',
        'tools/self-check-v05.mjs','tools/setup-asr-v05.py','tools/taxonomy-v05.mjs','tools/whole-video.mjs',
        'tools/windows-ocr.ps1'
    )
    foreach ($file in $files) {
        $target = Join-Path $windows $file
        New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $root $file) -Destination $target -Force
    }
    Copy-Item -LiteralPath (Join-Path $root '.agents/skills/scrollless/SKILL.md') -Destination $skill
    Copy-Item -LiteralPath (Join-Path $root '.agents/skills/scrollless/LICENSE') -Destination $skill
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
    $packages = @{}
    $packages["scrollless-v$version-windows-x64.zip"] = $windows
    $packages["scrollless-v$version-skill.zip"] = $skill
    foreach ($name in $packages.Keys) {
        $target = Join-Path $Destination $name
        $building = Join-Path $stage $name
        [IO.Compression.ZipFile]::CreateFromDirectory($packages[$name],$building,[IO.Compression.CompressionLevel]::Optimal,$true)
        Move-Item -LiteralPath $building -Destination $target -Force
        Get-FileHash -LiteralPath $target -Algorithm SHA256
    }
} finally {
    $resolvedStage = (Resolve-Path -LiteralPath $stage).ProviderPath
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if ($resolvedStage.StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase) -and
        [IO.Path]::GetFileName($resolvedStage).StartsWith('video-scout-package-')) {
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
}
