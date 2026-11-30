











param(
    [Parameter(Mandatory = $true)][string]$Video,
    [string]$Name = '',
    [string]$Title = '',
    [switch]$Watch,
    [switch]$Splat,
    [switch]$DryRun,
    [switch]$AllowPortrait,
    [int]$TimeoutMinutes = 180,
    # Reconstruction options (docs/reconstruction-options.md). Defaults = original behaviour.
    [ValidateSet('sift', 'disk_lightglue')][string]$Features = 'sift',
    [ValidateSet('largest', 'lowest')][string]$Floor = 'largest',
    [switch]$CleanSplat,
    # Metres above the floor, or 'auto' to find the ceiling in the scan (used with -CleanSplat).
    [ValidatePattern('^(auto|\d+(\.\d+)?)$')][string]$Ceiling = 'auto',
    # GPU type for the splat kernel. Without an explicit machine_shape Kaggle picks its
    # default GPU pool, which can sit in the queue for hours; t4 asks for 2x Tesla T4.
    # Splat training: image scale (1.0 = full frames; 0.5 = half width and height, ~4x fewer
    # pixels per step) and number of steps. Lower = faster, softer.
    [ValidateRange(0.1, 1.0)][double]$Resolution = 0.5,
    [ValidateRange(1000, 100000)][int]$Iterations = 25000,
    [ValidateSet('t4', 'p100', 'any')][string]$Gpu = 't4',
    # Skip uploading the video again when its Kaggle dataset already exists
    # (e.g. re-running the same capture with different options).
    [switch]$ReuseVideo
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

# Settings travel to Kaggle inside the kernel file: Kaggle script kernels do
# not receive environment variables from this machine, so the staged copy gets
# os.environ.setdefault(...) lines in place of the kernel's @@NM_SETTINGS@@ marker.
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

function Copy-KernelWithSettings([string]$Source, [string]$DestDir, $Settings) {
    $text = [System.IO.File]::ReadAllText($Source)
    $lines = $text -split "`n"
    $idx = -1
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i].StartsWith('# @@NM_SETTINGS@@')) { $idx = $i; break }
    }
    if ($idx -lt 0) { throw "settings marker '# @@NM_SETTINGS@@' missing in $Source" }
    $inject = @('# settings written by push_video.ps1')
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

$Video = (Resolve-Path $Video).Path
if (-not (Test-Path $Video -PathType Leaf)) { throw "video not found: $Video" }
$ext = [IO.Path]::GetExtension($Video).ToLowerInvariant()
$allowed = @('.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi')
if ($allowed -notcontains $ext) {
    throw "unsupported video extension '$ext' (expected one of $($allowed -join ', '))"
}
$sizeMb = [math]::Round((Get-Item $Video).Length / 1MB, 1)
if ($sizeMb -lt 5) { Write-Host "WARNING: only $sizeMb MB; a 90 s capture should be much larger" }

if (-not $Name) { $Name = [IO.Path]::GetFileNameWithoutExtension($Video) }
$slug = ($Name.ToLowerInvariant() -replace '[^a-z0-9]+', '-').Trim('-')
if ($slug.Length -lt 3 -or $slug.Length -gt 30) {
    throw "capture name must produce a 3-30 char slug (got '$slug'); prefixes like namma-capture- count against Kaggle's slug limit"
}
if (-not $Title) { $Title = "Namma $slug video" }

$videoDataset = "$NammaUser/namma-$slug-video"
$captureDataset = "$NammaUser/namma-capture-$slug"
$kernelName = 'namma_pipeline_' + ($slug -replace '-', '_')
$kernelRef = "$NammaUser/namma-pipeline-$slug"
$splatName = 'namma_splat_' + ($slug -replace '-', '_')
$splatRef = "$NammaUser/namma-splat-$slug"


$ffprobe = "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-8.1.2-full_build\bin\ffprobe.exe"
if (-not (Test-Path $ffprobe)) {
    $cmd = Get-Command ffprobe -ErrorAction SilentlyContinue
    if ($cmd) { $ffprobe = $cmd.Source }
}
if ($ffprobe -and (Test-Path $ffprobe)) {
    $ErrorActionPreference = 'Continue'
    $raw = (& $ffprobe -v error -select_streams v:0 `
        -show_entries stream=width,height,avg_frame_rate,codec_name:format=duration `
        -of json $Video 2>$null | Out-String)
    $ErrorActionPreference = 'Stop'
    try {
        $info = $raw | ConvertFrom-Json
        $st = $info.streams[0]
        $w = [int]$st.width
        $h = [int]$st.height
        $dur = 0.0
        [void][double]::TryParse([string]$info.format.duration, [ref]$dur)
        $fps = 0.0
        if ($st.avg_frame_rate -match '^(\d+)/(\d+)$' -and [int]$Matches[2] -gt 0) {
            $fps = [double]$Matches[1] / [double]$Matches[2]
        }
        Write-Host ("probe    {0}x{1}, {2:N1} fps, {3:N1} s, {4}" -f $w, $h, $fps, $dur, $st.codec_name)
        if ($h -gt $w -and -not $AllowPortrait) {
            throw "portrait video ($w x $h); the SOP requires landscape. Re-record landscape, or pass -AllowPortrait to override."
        }
        if ($dur -gt 0 -and $dur -lt 45) { Write-Host "WARNING: $([math]::Round($dur,1)) s is short; a single room needs ~90 s" }
        if ($dur -gt 300) { Write-Host "WARNING: $([math]::Round($dur,1)) s is long; upload and CPU time grow" }
        if ($w -gt 0 -and $w -lt 1280) { Write-Host "WARNING: width $w; 1080p is the floor, 4K preferred" }
        if ($fps -gt 0 -and $fps -lt 24) { Write-Host "WARNING: $([math]::Round($fps,1)) fps; use 30 fps" }
    } catch {
        if ($_.Exception.Message -like '*portrait video*') { throw }
        Write-Host "probe failed; continuing without preflight details"
    }
} else {
    Write-Host "probe skipped (ffprobe not found)"
}

Write-Host "video    $Video ($sizeMb MB)"
Write-Host "dataset  $videoDataset"
Write-Host "kernel   $kernelRef"
if ($Splat) { Write-Host "splat    $splatRef (after CPU stage, GPU: $Gpu)" }
Write-Host ("settings " + (($NmSettings.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' '))
if ($DryRun) {
    Write-Host "dry run: would upload + push the kernels; no Kaggle calls made"
    return
}


if ($ReuseVideo -and (Test-DatasetExists $videoDataset)) {
    Write-Host "video    reusing $videoDataset (no upload)"
} else {
$stage = Join-Path $NammaRoot "kaggle\staging\video_$($slug -replace '-', '_')"
Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item $Video (Join-Path $stage ("source" + $ext)) -Force

$meta = @"
{
  "title": "$Title",
  "id": "$videoDataset",
  "licenses": [{"name": "other"}]
}
"@


[System.IO.File]::WriteAllText((Join-Path $stage 'dataset-metadata.json'), $meta,
    (New-Object System.Text.UTF8Encoding($false)))

$oldPref = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
kaggle datasets files $videoDataset 1>$null 2>$null
$exists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $oldPref

if ($exists) {
    kaggle datasets version -p $stage -m "phone capture $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
} else {
    kaggle datasets create -p $stage
}
if ($LASTEXITCODE -ne 0) { throw "video dataset upload failed ($LASTEXITCODE)" }
}



Wait-DatasetReady $videoDataset 20

Wait-DatasetReady $CodeDataset 10


$kernelStage = Join-Path $NammaRoot "kaggle\staging\kernel_$($slug -replace '-', '_')"
Remove-Item -Recurse -Force $kernelStage -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $kernelStage | Out-Null
Copy-KernelWithSettings (Join-Path $NammaRoot 'kaggle\kernels\namma_pipeline\namma_pipeline.py') $kernelStage $NmSettings

# Learned SfM features (DISK + LightGlue) are GPU code: on a CPU-only kernel
# they take hours for a few hundred frames. Give that stage a GPU when used.
if ($Features -eq 'disk_lightglue') {
    $pipeGpu = 'true'; $pipeShapeLine = $shapeLine
    Write-Host "pipeline GPU ($Gpu) for learned SfM features"
} else {
    $pipeGpu = 'false'; $pipeShapeLine = ''
}
$kernelMeta = @"
{
  "id": "$kernelRef",
  "title": "namma pipeline $slug",
  "code_file": "namma_pipeline.py",
  "language": "python",
  "kernel_type": "script",
  "is_private": true,
  "enable_gpu": $pipeGpu,
$pipeShapeLine
  "enable_internet": true,
  "dataset_sources": [
    "$CodeDataset",
    "$videoDataset"
  ],
  "competition_sources": [],
  "kernel_sources": []
}
"@
[System.IO.File]::WriteAllText((Join-Path $kernelStage 'kernel-metadata.json'), $kernelMeta,
    (New-Object System.Text.UTF8Encoding($false)))

kaggle kernels push -p $kernelStage
if ($LASTEXITCODE -ne 0) { throw "pipeline kernel push failed ($LASTEXITCODE)" }
Write-Host "pipeline pushed: $kernelRef"

if (-not ($Watch -or $Splat)) {
    Write-Host ""
    Write-Host "next: powershell -File kaggle\tools\fetch_output.ps1 $kernelName -Watch -TimeoutMinutes 180"
    Write-Host "then: powershell -File kaggle\tools\push_capture.ps1 -Name $kernelName -DatasetName namma-capture-$slug"
    return
}


& (Join-Path $PSScriptRoot 'fetch_output.ps1') -Name $kernelName -Watch -TimeoutMinutes $TimeoutMinutes
if ($LASTEXITCODE -ne 0) { throw "pipeline output fetch failed" }



$summaryPath = Join-Path $NammaRoot "kaggle\out\$kernelName\out\summary.txt"
if (-not (Test-Path $summaryPath)) { throw "pipeline summary missing: $summaryPath" }
$summaryText = Get-Content $summaryPath -Raw
if ($summaryText -notmatch 'status\s+ok') {
    throw "pipeline kernel failed; inspect $summaryPath`n$summaryText"
}
Write-Host "pipeline status: ok"

if (-not $Splat) {
    Write-Host ""
    Write-Host "pipeline complete. Continue with:"
    Write-Host "  powershell -File kaggle\tools\push_capture.ps1 -Name $kernelName -DatasetName namma-capture-$slug"
    Write-Host "  (then push a splat kernel mounting $captureDataset)"
    return
}


& (Join-Path $PSScriptRoot 'push_capture.ps1') -Name $kernelName `
    -DatasetName "namma-capture-$slug" -Title "Namma capture $slug"
if ($LASTEXITCODE -ne 0) { throw "capture dataset upload failed" }

Wait-DatasetReady $captureDataset 20

$splatStage = Join-Path $NammaRoot "kaggle\staging\splat_$($slug -replace '-', '_')"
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

& (Join-Path $PSScriptRoot 'fetch_output.ps1') -Name $splatName -Watch -TimeoutMinutes 300
Publish-GsplatCache $splatName
$splatFile = Join-Path $NammaRoot "kaggle\out\$splatName\out\web\splat.splat"
if (-not (Test-Path $splatFile)) {
    throw "splat kernel produced no web/splat.splat; inspect kaggle\out\$splatName"
}
Write-Host ""
Write-Host "done. artifacts: kaggle\out\$splatName"
Write-Host "stage the web bundle: powershell -File web\tools\sync_artifacts.ps1 -Kernel $splatName -Capture $slug"
