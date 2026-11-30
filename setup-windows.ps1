[CmdletBinding()]
param([switch]$ClaudeCode)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$runtime = Join-Path $root '.video-scout/runtime'
New-Item -ItemType Directory -Force -Path $runtime | Out-Null
$interests = Join-Path $root '.video-scout/interests.md'
if (!(Test-Path -LiteralPath $interests)) {
    $source = Join-Path $root '.video-scout/taxonomy-v2.md'
    if (!(Test-Path -LiteralPath $source)) {
        $source = Join-Path $root 'docs/interests-example.md'
    }
    Copy-Item -LiteralPath $source -Destination $interests
}

function Invoke-Checked($exe, $arguments) {
    & $exe @arguments
    if ($LASTEXITCODE -ne 0) { throw "$([IO.Path]::GetFileName($exe)) exited with code $LASTEXITCODE" }
}

if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
    throw 'ScrollLess setup requires Windows x64 and a 64-bit PowerShell.'
}

$nodeVersion = '26.7.0'
$nodeHome = Join-Path $runtime 'node'
$node = Join-Path $nodeHome 'node.exe'
$npm = Join-Path $nodeHome 'npm.cmd'
$systemNode = Get-Command node.exe -ErrorAction SilentlyContinue
$systemNpm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if ($systemNode -and $systemNpm -and ((& $systemNode.Source --version) -match '^v26\.')) {
    $node = $systemNode.Source
    $npm = $systemNpm.Source
} elseif (!(Test-Path -LiteralPath $node) -or !(Test-Path -LiteralPath $npm)) {
    $archiveName = "node-v$nodeVersion-win-x64.zip"
    $archive = Join-Path $runtime $archiveName
    $origin = "https://nodejs.org/dist/v$nodeVersion"
    Write-Host 'Preparing Node.js'
    $checksums = (Invoke-WebRequest -Uri "$origin/SHASUMS256.txt" -UseBasicParsing).Content
    $checksumLine = @($checksums -split "`n" | Where-Object { $_ -match "\s+$([regex]::Escape($archiveName))\s*$" })
    if ($checksumLine.Count -ne 1) { throw 'Missing Node.js checksum.' }
    Invoke-WebRequest -Uri "$origin/$archiveName" -OutFile $archive -UseBasicParsing
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne ($checksumLine[0] -split '\s+')[0]) {
        throw 'Node.js download checksum mismatch.'
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $runtime -Force
    New-Item -ItemType Directory -Force -Path $nodeHome | Out-Null
    Copy-Item -Path (Join-Path $runtime "node-v$nodeVersion-win-x64/*") -Destination $nodeHome -Recurse -Force
}
$env:PATH = "$(Split-Path -Parent $node);$env:PATH"

Write-Host 'Preparing Bilibili MCP'
Invoke-Checked $npm @('ci','--prefix',$root,'--ignore-scripts','--no-audit','--no-fund')

$uvTool = Get-Command uv.exe -ErrorAction SilentlyContinue
if ($uvTool) {
    $uv = $uvTool.Source
} else {
    $uv = Join-Path $runtime 'uv.exe'
    if (!(Test-Path -LiteralPath $uv)) {
        $uvVersion = '0.11.21'
        $uvArchive = Join-Path $runtime 'uv-windows.zip'
        $uvOrigin = "https://github.com/astral-sh/uv/releases/download/$uvVersion"
        $uvAsset = 'uv-x86_64-pc-windows-msvc.zip'
        $checksum = 'ACE861F360C6DE2BABEDC1607D0F454B6B09A820DBC8182DC15AF927E4DF9589'
        Invoke-WebRequest -Uri "$uvOrigin/$uvAsset" -OutFile $uvArchive -UseBasicParsing
        if ((Get-FileHash -LiteralPath $uvArchive -Algorithm SHA256).Hash -ne $checksum) {
            throw 'uv download checksum mismatch.'
        }
        Expand-Archive -LiteralPath $uvArchive -DestinationPath $runtime -Force
    }
}
$env:UV_CACHE_DIR = Join-Path $runtime 'uv-cache'
$env:UV_PYTHON_INSTALL_DIR = Join-Path $runtime 'python'
$asr = Join-Path $runtime 'asr'
$python = Join-Path $asr 'Scripts/python.exe'
if (!(Test-Path -LiteralPath $python)) {
    Invoke-Checked $uv @('venv','--managed-python','--python','3.11',$asr)
}
Write-Host 'Preparing local speech recognition'
Invoke-Checked $uv @('pip','install','--python',$python,'faster-whisper==1.2.1')
$model = Join-Path $runtime 'model'
$env:HF_HOME = Join-Path $runtime 'hf-cache'
Invoke-Checked $python @((Join-Path $root 'tools/setup-asr-v05.py'),$model)

if ($ClaudeCode) {
    $destination = Join-Path $root '.claude/skills/scrollless'
    New-Item -ItemType Directory -Force -Path $destination | Out-Null
    Copy-Item -LiteralPath (Join-Path $root '.agents/skills/scrollless/SKILL.md') -Destination $destination -Force
    Copy-Item -LiteralPath (Join-Path $root '.agents/skills/scrollless/LICENSE') -Destination $destination -Force
}
Invoke-Checked $node @((Join-Path $root 'tools/pipeline-v05.mjs'),'doctor')
Write-Host 'Next: if you have not authorized Bilibili, run .\scrollless-auth.cmd in a local terminal.'
