<#
.SYNOPSIS
Isolated verification harness for Blood CLI compilation/execution, BloodBag
search (`bgrep`), legacy `.bl` diagnostics, and honest Rust policy fallback in
`sb-engine` / `shadibrain-engine`.

.DESCRIPTION
Runs entirely offline with isolated USERPROFILE, HOME, SB_DB_PATH,
SB_ACTIVATION_PATH, and CARGO_TARGET_DIR so existing user data, settings, Cargo.lock,
and target/release binaries are never modified.
#>
[CmdletBinding()]
param(
    [string]$LogPath = "",
    [switch]$KeepTemp
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$engineDir = Split-Path -Parent $scriptDir
$manifestPath = Join-Path $engineDir "Cargo.toml"
$legacyPolicyPath = Join-Path $scriptDir "shadow_sandbox.bl"

$realHome = $env:USERPROFILE
$rustupHome = if ($env:RUSTUP_HOME) { $env:RUSTUP_HOME } else { Join-Path $realHome ".rustup" }
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $realHome ".cargo" }

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$tempRoot = Join-Path $env:TEMP "sb-blood-verify-$stamp-$PID"
$isoHome = Join-Path $tempRoot "isolated-home"
$isoDb = Join-Path $tempRoot "isolated-sb.db"
$isoActivation = Join-Path $tempRoot "isolated-activation.jsonl"
$isoTarget = Join-Path $tempRoot "cargo-target"

New-Item -ItemType Directory -Path $tempRoot, $isoHome, $isoTarget -Force | Out-Null

if ([string]::IsNullOrWhiteSpace($LogPath)) {
    $LogPath = Join-Path $tempRoot "verify-blood-policy.log"
} else {
    $logParent = Split-Path -Parent $LogPath
    if (-not [string]::IsNullOrWhiteSpace($logParent)) {
        New-Item -ItemType Directory -Path $logParent -Force | Out-Null
    }
}

$logLines = New-Object System.Collections.Generic.List[string]
$results = New-Object System.Collections.Generic.List[object]

function Write-Log {
    param([string]$Text)
    $logLines.Add($Text)
    Write-Host $Text
}

function Record-Check {
    param(
        [string]$Name,
        [bool]$Passed,
        [string]$Detail
    )
    $status = if ($Passed) { "PASS" } else { "FAIL" }
    $results.Add([pscustomobject]@{
        Name   = $Name
        Passed = $Passed
        Detail = $Detail
    })
    Write-Log ("[{0}] {1}: {2}" -f $status, $Name, $Detail)
}

function Invoke-Process {
    param(
        [string]$FilePath,
        [string]$Arguments,
        [string]$WorkingDirectory,
        [string]$StdinText = "",
        [hashtable]$EnvOverrides = @{}
    )

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = $Arguments
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.RedirectStandardInput = $true
    $psi.CreateNoWindow = $true

    foreach ($k in $EnvOverrides.Keys) {
        $psi.EnvironmentVariables[$k] = [string]$EnvOverrides[$k]
    }

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()

    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()

    if (-not [string]::IsNullOrEmpty($StdinText)) {
        $proc.StandardInput.Write($StdinText)
    }
    $proc.StandardInput.Close()

    $proc.WaitForExit()
    $stdout = $outTask.GetAwaiter().GetResult()
    $stderr = $errTask.GetAwaiter().GetResult()

    return [pscustomobject]@{
        ExitCode = $proc.ExitCode
        Stdout   = $stdout.TrimEnd()
        Stderr   = $stderr.TrimEnd()
    }
}

function Resolve-Tool {
    param([string]$Name, [string]$FallbackPath)
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    if ($FallbackPath -and (Test-Path $FallbackPath)) { return $FallbackPath }
    return ""
}

$bloodExe = Resolve-Tool "blood" "C:\Users\User\AppData\Local\Programs\Blood\bin\blood.exe"
$bgrepExe = Resolve-Tool "bgrep" "C:\Users\User\AppData\Local\Programs\Blood\bin\bgrep.exe"
$cargoExe = Resolve-Tool "cargo" (Join-Path $cargoHome "bin\cargo.exe")

$isoEnv = @{
    "USERPROFILE"      = $isoHome
    "HOME"             = $isoHome
    "SB_DB_PATH"       = $isoDb
    "SB_ACTIVATION_PATH" = $isoActivation
    "CARGO_TARGET_DIR" = $isoTarget
    "RUSTUP_HOME"      = $rustupHome
    "CARGO_HOME"       = $cargoHome
}

Write-Log "=== Blood Policy & Fallback Verification ==="
Write-Log "EngineDir:    $engineDir"
Write-Log "TempRoot:     $tempRoot"
Write-Log "IsolatedHome: $isoHome"
Write-Log "IsolatedDb:   $isoDb"
Write-Log "Activation:   $isoActivation"
Write-Log "TargetDir:    $isoTarget"
Write-Log "LogPath:      $LogPath"
Write-Log "BloodExe:     $bloodExe"
Write-Log "BgrepExe:     $bgrepExe"
Write-Log "CargoExe:     $cargoExe"

# --- Phase 1: Trusted Blood 0.0.26 fixture (native + wasm32-wasip1 + wasm32 cdylib) ---
$trustedPkg = Join-Path $tempRoot "trusted_policy"
New-Item -ItemType Directory -Path (Join-Path $trustedPkg "src") -Force | Out-Null
Set-Content -Path (Join-Path $trustedPkg "package.blood") -Value 'Package { name: "trusted_policy" }' -Encoding UTF8
@'
namespace trusted_policy

pub fn check_dlp(payload: str) -> str {
    if payload.contains("BEGIN PRIVATE KEY")
        || payload.contains("ghp_")
        || payload.contains("sk-ant-")
        || payload.contains("AIzaSy")
    {
        return "block:dlp_secret_marker"
    }
    "allow"
}

pub fn next_action(consecutive_failures: i64, max_retries: i64) -> str {
    if consecutive_failures >= max_retries {
        return "halt:loop_breaker_tripped"
    }
    "continue"
}

pub fn main() fails { std.sys.IoError } {
    provide { std.sys.Host } {
        let safe = check_dlp("clean text")
        let blocked = check_dlp("token ghp_123456")
        let halt = next_action(3, 3)
        std.sys.Stdio.write_out("dlp_safe=$safe dlp_blocked=$blocked loop=$halt\n")?
    }
}

test "trusted policy fixture" {
    assert check_dlp("clean text") == "allow"
    assert check_dlp("contains ghp_secret") == "block:dlp_secret_marker"
    assert next_action(2, 3) == "continue"
    assert next_action(3, 3) == "halt:loop_breaker_tripped"
}
'@ | Set-Content -Path (Join-Path $trustedPkg "src\trusted_policy.blood") -Encoding UTF8

$wasmLibPkg = Join-Path $tempRoot "trusted_wasm_lib"
New-Item -ItemType Directory -Path (Join-Path $wasmLibPkg "src") -Force | Out-Null
Set-Content -Path (Join-Path $wasmLibPkg "package.blood") -Value 'Package { name: "trusted_wasm_lib", ffi: Ffi { symbols: ["check_dlp_flag"] } }' -Encoding UTF8
@'
namespace trusted_wasm_lib

@export("check_dlp_flag")
pub fn check_dlp_flag(has_marker: i32) -> i32 {
    if has_marker != 0 {
        return 1
    }
    0
}
'@ | Set-Content -Path (Join-Path $wasmLibPkg "src\trusted_wasm_lib.blood") -Encoding UTF8

$compiledWasmPath = Join-Path $tempRoot "trusted_wasm_lib.wasm"

if (-not [string]::IsNullOrEmpty($bloodExe)) {
    $ver = Invoke-Process -FilePath $bloodExe -Arguments "--version" -WorkingDirectory $tempRoot
    Write-Log ("blood --version (exit={0}): {1}" -f $ver.ExitCode, $ver.Stdout)
    Record-Check "blood_cli_present" ($ver.ExitCode -eq 0) $ver.Stdout

    $chk = Invoke-Process -FilePath $bloodExe -Arguments "check --offline" -WorkingDirectory $trustedPkg
    Write-Log ("blood check --offline (exit={0}): {1} {2}" -f $chk.ExitCode, $chk.Stdout, $chk.Stderr)
    Record-Check "blood_trusted_check" ($chk.ExitCode -eq 0) $chk.Stdout

    $tst = Invoke-Process -FilePath $bloodExe -Arguments "test --offline --show-output" -WorkingDirectory $trustedPkg
    Write-Log ("blood test --offline (exit={0}): {1} {2}" -f $tst.ExitCode, $tst.Stdout, $tst.Stderr)
    Record-Check "blood_trusted_test" ($tst.ExitCode -eq 0 -and $tst.Stdout -match "passed=1 failed=0") $tst.Stdout

    $run = Invoke-Process -FilePath $bloodExe -Arguments "run --offline trusted_policy.main" -WorkingDirectory $trustedPkg
    Write-Log ("blood run --offline (exit={0}): {1} {2}" -f $run.ExitCode, $run.Stdout, $run.Stderr)
    $expectedLine = "dlp_safe=allow dlp_blocked=block:dlp_secret_marker loop=halt:loop_breaker_tripped"
    Record-Check "blood_trusted_run" ($run.ExitCode -eq 0 -and $run.Stdout -eq $expectedLine) $run.Stdout

    $nativeExe = Join-Path $tempRoot "trusted_policy.exe"
    $bldNative = Invoke-Process -FilePath $bloodExe -Arguments "build --offline trusted_policy.main -o `"$nativeExe`"" -WorkingDirectory $trustedPkg
    Write-Log ("blood build native (exit={0}): {1} {2}" -f $bldNative.ExitCode, $bldNative.Stdout, $bldNative.Stderr)
    $execNativeOk = $false
    $execNativeOut = ""
    if ($bldNative.ExitCode -eq 0 -and (Test-Path $nativeExe)) {
        $execNative = Invoke-Process -FilePath $nativeExe -Arguments "" -WorkingDirectory $tempRoot
        $execNativeOk = ($execNative.ExitCode -eq 0 -and $execNative.Stdout -eq $expectedLine)
        $execNativeOut = $execNative.Stdout
    }
    Record-Check "blood_native_build_and_exec" $execNativeOk $execNativeOut

    $wasiWasm = Join-Path $tempRoot "trusted_policy.wasm"
    $bldWasi = Invoke-Process -FilePath $bloodExe -Arguments "build --offline trusted_policy.main --target wasm32-wasip1 -o `"$wasiWasm`"" -WorkingDirectory $trustedPkg
    Write-Log ("blood build wasm32-wasip1 (exit={0}): {1} {2}" -f $bldWasi.ExitCode, $bldWasi.Stdout, $bldWasi.Stderr)
    $wasiOk = $false
    $wasiDetail = $bldWasi.Stderr
    if ($bldWasi.ExitCode -eq 0 -and (Test-Path $wasiWasm)) {
        $bytes = [System.IO.File]::ReadAllBytes($wasiWasm)
        $magic = ($bytes[0..7] | ForEach-Object { $_.ToString("X2") }) -join " "
        $wasiOk = ($magic -eq "00 61 73 6D 01 00 00 00")
        $wasiDetail = "size=$($bytes.Length) magic=$magic"
    }
    Record-Check "blood_build_wasm32_wasip1" $wasiOk $wasiDetail

    $bldCdylib = Invoke-Process -FilePath $bloodExe -Arguments "build --offline --target wasm32-unknown-unknown --emit cdylib -o `"$compiledWasmPath`"" -WorkingDirectory $wasmLibPkg
    Write-Log ("blood build wasm32 cdylib (exit={0}): {1} {2}" -f $bldCdylib.ExitCode, $bldCdylib.Stdout, $bldCdylib.Stderr)
    $cdylibOk = $false
    $cdylibDetail = $bldCdylib.Stderr
    if ($bldCdylib.ExitCode -eq 0 -and (Test-Path $compiledWasmPath)) {
        $bytes = [System.IO.File]::ReadAllBytes($compiledWasmPath)
        $magic = ($bytes[0..7] | ForEach-Object { $_.ToString("X2") }) -join " "
        $cdylibOk = ($magic -eq "00 61 73 6D 01 00 00 00")
        $cdylibDetail = "size=$($bytes.Length) magic=$magic"
    }
    Record-Check "blood_build_wasm32_cdylib" $cdylibOk $cdylibDetail

    # --- Phase 2: Legacy policies/shadow_sandbox.bl blocker evidence ---
    $legacyNoPkg = Join-Path $tempRoot "legacy_no_pkg"
    New-Item -ItemType Directory -Path $legacyNoPkg -Force | Out-Null
    Copy-Item $legacyPolicyPath (Join-Path $legacyNoPkg "shadow_sandbox.bl") -Force
    $leg1 = Invoke-Process -FilePath $bloodExe -Arguments "check --offline" -WorkingDirectory $legacyNoPkg
    Write-Log ("legacy .bl no package.blood (exit={0}): {1}" -f $leg1.ExitCode, $leg1.Stderr)
    Record-Check "legacy_bl_no_manifest_blocked" ($leg1.ExitCode -ne 0 -and $leg1.Stderr -match "no Blood workspace or package found") "exit=$($leg1.ExitCode)"

    $legacyPkg = Join-Path $tempRoot "legacy_pkg"
    New-Item -ItemType Directory -Path (Join-Path $legacyPkg "src") -Force | Out-Null
    Set-Content -Path (Join-Path $legacyPkg "package.blood") -Value 'Package { name: "legacy_pkg" }' -Encoding UTF8
    Copy-Item $legacyPolicyPath (Join-Path $legacyPkg "src\legacy_pkg.blood") -Force
    $leg2 = Invoke-Process -FilePath $bloodExe -Arguments "check --offline" -WorkingDirectory $legacyPkg
    Write-Log ("legacy .bl wrapped in package (exit={0}): {1}" -f $leg2.ExitCode, $leg2.Stderr)
    Record-Check "legacy_bl_syntax_blocked" ($leg2.ExitCode -ne 0 -and $leg2.Stderr -match "syntax_error") "exit=$($leg2.ExitCode)"
} else {
    Record-Check "blood_cli_present" $false "blood.exe not found"
}

# --- Phase 3: Verified BloodBag CLI search (bgrep) ---
if (-not [string]::IsNullOrEmpty($bgrepExe)) {
    $bgVer = Invoke-Process -FilePath $bgrepExe -Arguments "--version" -WorkingDirectory $tempRoot
    $bgRun = Invoke-Process -FilePath $bgrepExe -Arguments "-n check_dlp `"$trustedPkg\src\trusted_policy.blood`"" -WorkingDirectory $tempRoot
    Write-Log ("bgrep --version (exit={0}): {1}" -f $bgVer.ExitCode, $bgVer.Stdout)
    Write-Log ("bgrep search (exit={0}):`n{1}" -f $bgRun.ExitCode, $bgRun.Stdout)
    Record-Check "bloodbag_bgrep_search" ($bgRun.ExitCode -eq 0 -and $bgRun.Stdout -match "pub fn check_dlp") $bgVer.Stdout
} else {
    Record-Check "bloodbag_bgrep_search" $false "bgrep.exe not found"
}

# --- Phase 4: Isolated Rust policy unit tests ---
$cargoTest = Invoke-Process -FilePath $cargoExe -Arguments "test --manifest-path `"$manifestPath`" --offline --locked policy" -WorkingDirectory $engineDir -EnvOverrides $isoEnv
Write-Log ("cargo test policy (exit={0}):`n{1}`n{2}" -f $cargoTest.ExitCode, $cargoTest.Stdout, $cargoTest.Stderr)
Record-Check "rust_policy_unit_tests" ($cargoTest.ExitCode -eq 0 -and $cargoTest.Stdout -match "test result: ok\.") "exit=$($cargoTest.ExitCode)"

# --- Phase 5: Built binary end-to-end tests (missing/empty/fake/real wasm + MCP + hook + bgrep run) ---
$cargoBuild = Invoke-Process -FilePath $cargoExe -Arguments "build --manifest-path `"$manifestPath`" --offline --locked" -WorkingDirectory $engineDir -EnvOverrides $isoEnv
Write-Log ("cargo build debug isolated (exit={0}):`n{1}`n{2}" -f $cargoBuild.ExitCode, $cargoBuild.Stdout, $cargoBuild.Stderr)

$pkgNameLine = Select-String -Path $manifestPath -Pattern '^name\s*=\s*"([^"]+)"' | Select-Object -First 1
$binName = if ($pkgNameLine) { $pkgNameLine.Matches[0].Groups[1].Value + ".exe" } else { "sb-engine.exe" }
$builtExe = Join-Path $isoTarget "debug\$binName"
Record-Check "isolated_engine_build" ($cargoBuild.ExitCode -eq 0 -and (Test-Path $builtExe)) $builtExe

if (Test-Path $builtExe) {
    $artifactCwd = Join-Path $tempRoot "artifact-cwd"
    $artifactBuildDir = Join-Path $artifactCwd "policies\build"
    $artifactWasm = Join-Path $artifactBuildDir "shadow_sandbox.wasm"
    New-Item -ItemType Directory -Path $artifactCwd -Force | Out-Null

    # 5a. Missing artifact
    $stMissing = Invoke-Process -FilePath $builtExe -Arguments "status" -WorkingDirectory $artifactCwd -EnvOverrides $isoEnv
    $jMissing = $stMissing.Stdout | ConvertFrom-Json
    Write-Log ("status (missing wasm, exit={0}): {1}" -f $stMissing.ExitCode, $stMissing.Stdout)
    Record-Check "e2e_status_missing_wasm" ($stMissing.ExitCode -eq 0 -and $jMissing.blood_wasm_loaded -eq $false -and $jMissing.fallback -eq "rust-deterministic") "blood_wasm_loaded=$($jMissing.blood_wasm_loaded)"

    # 5b. Empty artifact
    New-Item -ItemType Directory -Path $artifactBuildDir -Force | Out-Null
    [System.IO.File]::WriteAllBytes($artifactWasm, [byte[]]@())
    $stEmpty = Invoke-Process -FilePath $builtExe -Arguments "status" -WorkingDirectory $artifactCwd -EnvOverrides $isoEnv
    $jEmpty = $stEmpty.Stdout | ConvertFrom-Json
    Write-Log ("status (empty wasm, exit={0}): {1}" -f $stEmpty.ExitCode, $stEmpty.Stdout)
    Record-Check "e2e_status_empty_wasm" ($stEmpty.ExitCode -eq 0 -and $jEmpty.blood_wasm_loaded -eq $false) "blood_wasm_loaded=$($jEmpty.blood_wasm_loaded)"

    # 5c. Fake text artifact
    Set-Content -Path $artifactWasm -Value "fake wasm content" -NoNewline -Encoding ASCII
    $stFake = Invoke-Process -FilePath $builtExe -Arguments "status" -WorkingDirectory $artifactCwd -EnvOverrides $isoEnv
    $jFake = $stFake.Stdout | ConvertFrom-Json
    Write-Log ("status (fake wasm, exit={0}): {1}" -f $stFake.ExitCode, $stFake.Stdout)
    Record-Check "e2e_status_fake_wasm" ($stFake.ExitCode -eq 0 -and $jFake.blood_wasm_loaded -eq $false) "blood_wasm_loaded=$($jFake.blood_wasm_loaded)"

    # 5d. Real Blood-compiled .wasm artifact (still unloaded because no Wasm runtime is linked)
    if (Test-Path $compiledWasmPath) {
        Copy-Item $compiledWasmPath $artifactWasm -Force
        $stReal = Invoke-Process -FilePath $builtExe -Arguments "status" -WorkingDirectory $artifactCwd -EnvOverrides $isoEnv
        $jReal = $stReal.Stdout | ConvertFrom-Json
        Write-Log ("status (real compiled wasm on disk, exit={0}): {1}" -f $stReal.ExitCode, $stReal.Stdout)
        Record-Check "e2e_status_real_unloaded_wasm" ($stReal.ExitCode -eq 0 -and $jReal.blood_wasm_loaded -eq $false) "blood_wasm_loaded=$($jReal.blood_wasm_loaded)"
    }

    # 5e. MCP sb_engine_status + sb_engine_check_dlp with real .wasm present on disk
    $mcpLines = @(
        '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"sb_engine_status","arguments":{}}}',
        '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"sb_engine_check_dlp","arguments":{"text":"safe payload"}}}',
        '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sb_engine_check_dlp","arguments":{"text":"leak ghp_testtoken123"}}}'
    ) -join "`n"
    $mcpOut = Invoke-Process -FilePath $builtExe -Arguments "mcp" -WorkingDirectory $artifactCwd -StdinText ($mcpLines + "`n") -EnvOverrides $isoEnv
    Write-Log ("mcp stdio (exit={0}):`n{1}" -f $mcpOut.ExitCode, $mcpOut.Stdout)
    $respLines = @($mcpOut.Stdout -split "`r?`n" | Where-Object { $_.Trim().Length -gt 0 })
    $mcpOk = $false
    $mcpDetail = "exit=$($mcpOut.ExitCode) responses=$($respLines.Count)"
    if ($mcpOut.ExitCode -eq 0 -and $respLines.Count -eq 3) {
        $r1 = (($respLines[0] | ConvertFrom-Json).result.content[0].text) | ConvertFrom-Json
        $r2 = (($respLines[1] | ConvertFrom-Json).result.content[0].text) | ConvertFrom-Json
        $r3 = (($respLines[2] | ConvertFrom-Json).result.content[0].text) | ConvertFrom-Json
        $mcpOk = ($r1.blood_wasm_loaded -eq $false) `
            -and ($r2.decision -eq "allow") -and ($r2.policy_source -eq "rust-fallback:default") `
            -and ($r3.decision -eq "block") -and ($r3.policy_source -eq "rust-fallback:shadow_sandbox")
        $mcpDetail = "status=$($r1.blood_wasm_loaded) safe=$($r2.decision)/$($r2.policy_source) dlp=$($r3.decision)/$($r3.policy_source)"
    }
    Record-Check "e2e_mcp_status_and_dlp_fallback" $mcpOk $mcpDetail

    # 5f. BloodBag search (run 6) and Rust PreToolUse guards
    $engSearch = Invoke-Process -FilePath $builtExe -Arguments "run 6 check_dlp" -WorkingDirectory (Join-Path $trustedPkg "src") -EnvOverrides $isoEnv
    Write-Log ("engine run 6 check_dlp (exit={0}): {1}" -f $engSearch.ExitCode, $engSearch.Stdout)
    $jSearch = $engSearch.Stdout | ConvertFrom-Json
    $searchOk = ($engSearch.ExitCode -eq 0 -and $jSearch.ok -eq $true -and $jSearch.runtime -eq "rust+blood" -and $jSearch.matches.Count -gt 0)
    Record-Check "e2e_engine_blood_search" $searchOk "runtime=$($jSearch.runtime) matches=$($jSearch.matches.Count)"

    $hookSafe = Invoke-Process -FilePath $builtExe -Arguments "hook PreToolUse" -WorkingDirectory $artifactCwd -StdinText '{"tool_name":"write_file","payload":{"text":"clean"}}' -EnvOverrides $isoEnv
    $hookDlp = Invoke-Process -FilePath $builtExe -Arguments "hook PreToolUse" -WorkingDirectory $artifactCwd -StdinText '{"tool_name":"write_file","payload":{"text":"secret ghp_xyz"}}' -EnvOverrides $isoEnv
    Write-Log ("hook safe (exit={0}): {1}" -f $hookSafe.ExitCode, $hookSafe.Stdout)
    Write-Log ("hook dlp  (exit={0}): {1}" -f $hookDlp.ExitCode, $hookDlp.Stdout)
    $hookOk = $false
    $hookDetail = "safe exit=$($hookSafe.ExitCode) dlp exit=$($hookDlp.ExitCode)"
    if ($hookSafe.ExitCode -eq 0 -and $hookDlp.ExitCode -eq 0) {
        $jHookSafe = $hookSafe.Stdout | ConvertFrom-Json
        $jHookDlp = $hookDlp.Stdout | ConvertFrom-Json
        $hookOk = ($jHookSafe.decision -ceq "allow" -and $jHookSafe.policy_source -ceq "guards:allow") `
            -and ($jHookDlp.decision -ceq "block" -and $jHookDlp.policy_source -ceq "guards:dlp")
        $hookDetail = "safe=$($jHookSafe.decision)/$($jHookSafe.policy_source) dlp=$($jHookDlp.decision)/$($jHookDlp.policy_source)"
    }
    Record-Check "e2e_hook_rust_guards" $hookOk $hookDetail

    # 5g. Verify telemetry DB stayed inside isolated USERPROFILE
    $expectedIsoTel = Join-Path $isoHome ".claude\superbrain\runtime\sb-engine-telemetry.db"
    Record-Check "isolation_userprofile_telemetry_db" (Test-Path $expectedIsoTel) $expectedIsoTel
}

$failed = @($results | Where-Object { -not $_.Passed })
Write-Log ("=== Summary: {0} passed, {1} failed ===" -f ($results.Count - $failed.Count), $failed.Count)

Set-Content -Path $LogPath -Value ($logLines -join "`r`n") -Encoding UTF8
Write-Host "Saved verification log: $LogPath"
if (-not $KeepTemp) {
    Write-Host "Isolated temp directory retained for inspection (no recursive delete used): $tempRoot"
}

if ($failed.Count -gt 0) {
    exit 1
}
exit 0
