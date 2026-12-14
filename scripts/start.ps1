param(
    [int]$Port = 4317,
    [string]$Thread,
    [string]$SessionFile,
    [switch]$Latest
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$nodeArguments = @((Join-Path $projectRoot 'src/cli.mjs'), '--port', $Port)
if ($Thread) { $nodeArguments += @('--thread', $Thread) }
elseif ($SessionFile) { $nodeArguments += @('--file', $SessionFile) }
elseif ($Latest) { $nodeArguments += '--latest' }
& node @nodeArguments
exit $LASTEXITCODE
