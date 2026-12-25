<#
.SYNOPSIS
  ShadiBrain AEP Cross-Platform Policy Apply Script (Windows PowerShell 5.1+ / pwsh 7+).
.DESCRIPTION
  Compiles lattice.base.yaml and tools.txt into <OutDir>\policy.json, lattice.yaml,
  and caw-claude-code.gap using zero-dependency Node.js, then verifies output.
.EXAMPLE
  powershell -File src/aep/aep-apply-policy.ps1
  powershell -File src/aep/aep-apply-policy.ps1 -OutDir "$env:USERPROFILE\.claude\shadibrain\aep" -Mode enforce
#>
param(
  [string]$OutDir = "",
  [ValidateSet("", "enforce", "audit", "off")]
  [string]$Mode = ""
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $OutDir) {
  if ($env:SHADIBRAIN_AEP_DIR) {
    $OutDir = $env:SHADIBRAIN_AEP_DIR
  } elseif ($env:SHADIBRAIN_HOME) {
    $OutDir = Join-Path $env:SHADIBRAIN_HOME "aep"
  } else {
    $OutDir = Join-Path (Join-Path $HOME ".claude") "shadibrain\aep"
  }
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error "aep-apply-policy: node binary not found on PATH"
  exit 1
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
& $nodeCmd.Source (Join-Path $scriptDir "aep-build-policy.js") $OutDir
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

$policyFile = Join-Path $OutDir "policy.json"
if (-not (Test-Path $policyFile)) {
  Write-Error "aep-apply-policy: expected $policyFile after compile"
  exit 1
}

$effectiveMode = if ($Mode) { $Mode } elseif ($env:SHADIBRAIN_AEP_MODE) { $env:SHADIBRAIN_AEP_MODE } else { "" }
if ($effectiveMode) {
  & $nodeCmd.Source (Join-Path $scriptDir "aep-switch.js") $effectiveMode --aep-dir $OutDir --reason "aep-apply-policy"
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
}

Write-Output "aep-apply-policy: applied policy to $OutDir"
