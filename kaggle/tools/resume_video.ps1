# Resume a push_video.ps1 run from the last stage that finished.
#
# push_video.ps1 runs three stages; each leaves files behind locally:
#
#   1. pipeline kernel (CPU)  frames -> SfM            kaggle\out\namma_pipeline_<name>\out\
#   2. capture upload         SfM outputs -> dataset   kaggle\out\namma_pipeline_<name>\capture_uploaded.txt
#   3. splat kernel (GPU)     depth, nav, splat, web   kaggle\out\namma_splat_<name>\out\web\
#
# This script looks at what already exists (locally and on Kaggle) and only
# runs what is missing. Frames and SfM are never redone if their outputs are
# here; a splat kernel that is still running is watched, not pushed again.
#
#   powershell -ExecutionPolicy Bypass -File kaggle\tools\resume_video.ps1 -Name home -DryRun
#   powershell -ExecutionPolicy Bypass -File kaggle\tools\resume_video.ps1 -Name home -Floor lowest -CleanSplat
#
# -Name is the same name you gave push_video.ps1.
# -From forces a starting point: fetch (re-download stage 1), capture, splat.
# -Repush: delete the splat kernel on Kaggle (queued OR running) and push it again
#          with the current options -- for a stuck queue, or to restart training
#          with different -Resolution / -Iterations.
# Note: a Kaggle kernel cannot pick up half-way through itself (each run is a
# fresh machine), so if the GPU kernel crashed it is run again from its start;
# stages 1-2 are still skipped.

param(
    [Parameter(Mandatory = $true)][string]$Name,
    [ValidateSet('auto', 'fetch', 'capture', 'splat')][string]$From = 'auto',
    [ValidateSet('sift', 'disk_lightglue')][string]$Features = 'sift',
    [ValidateSet('largest', 'lowest')][string]$Floor = 'largest',
    [switch]$CleanSplat,
    [ValidatePattern('^(auto|\d+(\.\d+)?)$')][string]$Ceiling = 'auto',
    # GPU type for the splat kernel. Without an explicit machine_shape Kaggle picks its
    # default GPU pool, which can sit in the queue for hours; t4 asks for 2x Tesla T4.
    # Splat training: image scale (1.0 = full frames; 0.5 = half width and height, ~4x fewer
    # pixels per step) and number of steps. Lower = faster, softer.
    [ValidateRange(0.1, 1.0)][double]$Resolution = 0.5,
    [ValidateRange(1000, 100000)][int]$Iterations = 25000,
    [ValidateSet('t4', 'p100', 'any')][string]$Gpu = 't4',
    [switch]$Repush,
    [int]$TimeoutMinutes = 300,
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\config.ps1')
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUTF8 = '1'

# Prebuilt gsplat cache (see kaggle/kernels/namma_splat/namma_splat.py): a GPU run
# that had to compile gsplat saves the build in out\gsplat_cache\; we upload it as
# <user>/namma-gsplat-cache and attach it to later splat kernels.
$GsplatCacheDataset = "$NammaUser/namma-gsplat-cache"
function Test-DatasetExists([string]$Dataset) {
    $ErrorActionPreference = 'Continue'
    kaggle datasets files $Dataset 1>$null 2>$null
    $ok = ($LASTEXITCODE -eq 0)
    $ErrorActionPreference = 'Stop'
    return $ok
}
function Get-GsplatCacheSourceLine {
    if (Test-DatasetExists $GsplatCacheDataset) {
        Write-Host "gsplat   prebuilt cache attached ($GsplatCacheDataset)"
        return ",`n    ""$GsplatCacheDataset"""
    }
    Write-Host "gsplat   no prebuilt cache yet: this run compiles it once and saves it"
    return ''
}
function Publish-GsplatCache([string]$KernelName) {
    $src = Join-Path $NammaRoot "kaggle\out\$KernelName\out\gsplat_cache"
    if (-not (Test-Path (Join-Path $src 'gsplat-cache.json'))) { return }
    $stage = Join-Path $NammaRoot 'kaggle\staging\gsplat_cache'
    Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    Copy-Item (Join-Path $src '*') $stage -Force
    $meta = "{`n  ""title"": ""Namma gsplat prebuilt"",`n  ""id"": ""$GsplatCacheDataset"",`n  ""licenses"": [{""name"": ""other""}]`n}"
    [System.IO.File]::WriteAllText((Join-Path $stage 'dataset-metadata.json'), $meta,
        (New-Object System.Text.UTF8Encoding($false)))
    $ErrorActionPreference = 'Continue'
    if (Test-DatasetExists $GsplatCacheDataset) {
        kaggle datasets version -p $stage -m "gsplat build $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
    } else {
        kaggle datasets create -p $stage
    }
    $rc = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($rc -eq 0) { Write-Host "gsplat   prebuilt cache uploaded: next GPU runs skip the 10-20 min compile" }
    else { Write-Host "gsplat   cache upload failed (rc=$rc); next run will compile again" }
}

$slug = ($Name.ToLowerInvariant() -replace '[^a-z0-9]+', '-').Trim('-')
$under = $slug -replace '-', '_'
$pipeName = "namma_pipeline_$under"
$splatName = "namma_splat_$under"
$pipeRef = "$NammaUser/namma-pipeline-$slug"
$splatRef = "$NammaUser/namma-splat-$slug"
$captureName = "namma-capture-$slug"
$captureDataset = "$NammaUser/$captureName"
$pipeOut = Join-Path $NammaRoot "kaggle\out\$pipeName\out"
$splatWeb = Join-Path $NammaRoot "kaggle\out\$splatName\out\web"
$marker = Join-Path $NammaRoot "kaggle\out\$pipeName\capture_uploaded.txt"
$needed = @('frames.zip', 'transforms.json', 'sparse.ply', 'poses.json', 'sparse_txt.zip')

$shapeLine = switch ($Gpu) {
    't4'   { '  "machine_shape": "NvidiaTeslaT4",' }
    'p100' { '  "machine_shape": "NvidiaTeslaP100",' }
    default { '' }
}
$NmSettings = [ordered]@{
    NM_FEATURES = $Features
    NM_FLOOR    = $Floor
    NM_RES      = $Resolution.ToString([Globalization.CultureInfo]::InvariantCulture)
    NM_ITERS    = [string]$Iterations
}
if ($CleanSplat) {
    $NmSettings['NM_SPLAT_CLEAN'] = '1'
    $NmSettings['NM_CEILING'] = $Ceiling.ToLowerInvariant()
}

# ------------------------------------------------------------------ helpers

function Get-KernelState([string]$Ref) {
    $ErrorActionPreference = 'Continue'
    $text = (kaggle kernels status $Ref 2>&1 | Out-String)
    $rc = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($rc -ne 0 -or $text -match '404|[Nn]ot [Ff]ound') { return 'missing' }
    if ($text -match 'QUEUED') { return 'queued' }
    if ($text -match 'RUNNING') { return 'running' }
    if ($text -match 'COMPLETE') { return 'complete' }
    if ($text -match 'ERROR') { return 'error' }
    if ($text -match 'CANCEL') { return 'cancelled' }
    return 'unknown'
}

function Test-PipelineOutputs {
    foreach ($f in $needed) {
        if (-not (Test-Path (Join-Path $pipeOut $f))) { return $false }
    }
    return $true
}

function Get-PosesHash {
    return (Get-FileHash -Algorithm SHA256 (Join-Path $pipeOut 'poses.json')).Hash
}

function Wait-DatasetReady([string]$Dataset, [int]$Minutes = 20) {
    Write-Host "waiting for $Dataset to be ready..."
    $deadline = (Get-Date).AddMinutes($Minutes)
    $last = ''
    while ((Get-Date) -lt $deadline) {
        $ErrorActionPreference = 'Continue'
        $last = (kaggle datasets status $Dataset 2>&1 | Out-String).Trim()
        $ErrorActionPreference = 'Stop'
        if ($last -match '\bready\b') { Write-Host "dataset ready: $Dataset"; return }
        Start-Sleep -Seconds 15
    }
    throw "$Dataset did not become ready in $Minutes min (last: $last)"
}

# Same rule as push_video.ps1: per-run settings replace the kernel's marker line.
function Copy-KernelWithSettings([string]$Source, [string]$DestDir, $Settings) {
    $text = [System.IO.File]::ReadAllText($Source)
    $lines = $text -split "`n"
    $idx = -1
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i].StartsWith('# @@NM_SETTINGS@@')) { $idx = $i; break }
    }
    if ($idx -lt 0) { throw "settings marker '# @@NM_SETTINGS@@' missing in $Source" }
    $inject = @('# settings written by resume_video.ps1')
    foreach ($k in $Settings.Keys) {
        $v = [string]$Settings[$k]
        if ($v -notmatch '^[A-Za-z0-9_.\-]+$') { throw "unsafe setting value for ${k}: '$v'" }
        $inject += "os.environ.setdefault(""$k"", ""$v"")"
    }
    $out = @()
    if ($idx -gt 0) { $out += $lines[0..($idx - 1)] }
    $out += $inject
    if ($idx + 1 -lt $lines.Count) { $out += $lines[($idx + 1)..($lines.Count - 1)] }
    $dest = Join-Path $DestDir ([IO.Path]::GetFileName($Source))
    [System.IO.File]::WriteAllText($dest, ($out -join "`n"), (New-Object System.Text.UTF8Encoding($false)))
}

function Show-Done {
    Write-Host ""
    Write-Host "done. artifacts: kaggle\out\$splatName"
    Write-Host "stage the web bundle:"
    Write-Host "  powershell -ExecutionPolicy Bypass -File web\tools\sync_artifacts.ps1 -Kernel $splatName -Capture $slug"
}

# ---------------------------------------------------------------- work out where we are

Write-Host "capture  $slug"
Write-Host ("settings " + (($NmSettings.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' '))

$haveSplat = Test-Path (Join-Path $splatWeb 'splat.splat')
$havePipe = Test-PipelineOutputs
$uploaded = $havePipe -and (Test-Path $marker) -and ((Get-Content $marker -Raw).Trim() -eq (Get-PosesHash))
$splatState = if ($DryRun -and -not (Get-Command kaggle -ErrorAction SilentlyContinue)) { 'unknown' } else { Get-KernelState $splatRef }

$step = $From
if ($step -eq 'auto') {
    if ($haveSplat) { $step = 'done' }
    elseif (($splatState -eq 'queued' -or $splatState -eq 'running') -and $Repush) { $step = 'repush' }
    elseif ($splatState -eq 'queued' -or $splatState -eq 'running') { $step = 'watch-splat' }
    elseif ($splatState -eq 'complete') { $step = 'fetch-splat' }
    elseif (-not $havePipe) { $step = 'fetch' }
    elseif (-not $uploaded) { $step = 'capture' }
    else { $step = 'splat' }
}

Write-Host ("found    stage-1 outputs: {0} | capture uploaded: {1} | splat kernel: {2} | splat result: {3}" -f `
    ($(if ($havePipe) { 'yes' } else { 'no' })), ($(if ($uploaded) { 'yes' } else { 'no' })), $splatState,
    ($(if ($haveSplat) { 'yes' } else { 'no' })))
$plan = @{
    'done'        = 'nothing to do: the splat result is already here'
    'watch-splat' = 'splat kernel is queued or running on Kaggle -> wait for it and download'
    'repush'      = 'delete the splat kernel on Kaggle (queued or running) and push it again with these options'
    'fetch-splat' = 'splat kernel finished on Kaggle -> download its result'
    'fetch'       = 'download stage-1 (frames + SfM) outputs, then upload capture, then run the splat kernel'
    'capture'     = 'skip frames + SfM -> upload capture dataset, then run the splat kernel'
    'splat'       = 'skip frames + SfM + upload -> run the splat kernel'
}
Write-Host "plan     $($plan[$step])"
if ($DryRun) { Write-Host "dry run: no Kaggle changes made"; return }

if ($step -eq 'done') { Show-Done; return }
if ($splatState -eq 'queued' -and $step -eq 'watch-splat') {
    Write-Host "note     still queued? Ctrl+C, then re-run with -Repush to restart it on a $Gpu GPU"
}

# ---------------------------------------------------------------- stuck in the queue: delete + push again

if ($step -eq 'repush') {
    $ErrorActionPreference = 'Continue'
    kaggle kernels delete $splatRef --yes
    $rc = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($rc -ne 0) {
        throw "could not delete $splatRef (rc=$rc). Delete it on kaggle.com (Your Work -> Code -> namma-splat-$slug -> Delete), then run this again with -From splat."
    }
    Start-Sleep -Seconds 10
    $step = 'splat'
}

# ---------------------------------------------------------------- stage 1: fetch only (never re-run)

if ($step -eq 'fetch') {
    $pipeState = Get-KernelState $pipeRef
    if ($pipeState -eq 'missing') {
        throw "no pipeline kernel $pipeRef on Kaggle and no local outputs: nothing to resume. Run push_video.ps1."
    }
    # fetch_output.ps1 clears the folder before downloading; only reached when outputs are missing.
    & (Join-Path $PSScriptRoot 'fetch_output.ps1') -Name $pipeName -Watch:($pipeState -eq 'running') -TimeoutMinutes 180
    if (-not (Test-PipelineOutputs)) {
        throw "stage 1 did not get as far as SfM (missing outputs in $pipeOut). Frames + SfM have to run again: use push_video.ps1."
    }
    $step = 'capture'
}

# ---------------------------------------------------------------- stage 2: capture dataset

if ($step -eq 'capture') {
    if (-not (Test-PipelineOutputs)) { throw "stage-1 outputs missing in $pipeOut; run with -From fetch" }
    & (Join-Path $PSScriptRoot 'push_capture.ps1') -Name $pipeName -DatasetName $captureName -Title "Namma capture $slug"
    [System.IO.File]::WriteAllText($marker, (Get-PosesHash))
    $step = 'splat'
}

# ---------------------------------------------------------------- stage 3: splat kernel

if ($step -eq 'splat') {
    Wait-DatasetReady $captureDataset 20
    Wait-DatasetReady $CodeDataset 10
    $splatStage = Join-Path $NammaRoot "kaggle\staging\splat_$under"
    Remove-Item -Recurse -Force $splatStage -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $splatStage | Out-Null
    Copy-KernelWithSettings (Join-Path $NammaRoot 'kaggle\kernels\namma_splat\namma_splat.py') $splatStage $NmSettings
    $cacheLine = Get-GsplatCacheSourceLine
    $splatMeta = @"
{
  "id": "$splatRef",
  "title": "namma splat $slug",
  "code_file": "namma_splat.py",
  "language": "python",
  "kernel_type": "script",
  "is_private": true,
  "enable_gpu": true,
$shapeLine
  "enable_internet": true,
  "dataset_sources": [
    "$CodeDataset",
    "$captureDataset"$cacheLine
  ],
  "competition_sources": [],
  "kernel_sources": []
}
"@
    [System.IO.File]::WriteAllText((Join-Path $splatStage 'kernel-metadata.json'), $splatMeta,
        (New-Object System.Text.UTF8Encoding($false)))
    kaggle kernels push -p $splatStage
    if ($LASTEXITCODE -ne 0) { throw "splat kernel push failed ($LASTEXITCODE)" }
    $step = 'watch-splat'
}

if ($step -eq 'watch-splat' -or $step -eq 'fetch-splat') {
    & (Join-Path $PSScriptRoot 'fetch_output.ps1') -Name $splatName -Watch:($step -eq 'watch-splat') -TimeoutMinutes $TimeoutMinutes
    Publish-GsplatCache $splatName
}

if (-not (Test-Path (Join-Path $splatWeb 'splat.splat'))) {
    throw "splat kernel produced no web\splat.splat; inspect kaggle\out\$splatName. Re-run this script to try stage 3 again."
}
Show-Done
