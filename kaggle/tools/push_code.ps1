
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\config.ps1')

$staging = Join-Path $NammaRoot 'kaggle\staging'
$src     = Join-Path $staging 'src'
$upload  = Join-Path $staging 'upload'

Remove-Item -Recurse -Force $src, $upload -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $src, $upload | Out-Null

Write-Host "staging pipeline source..."
robocopy (Join-Path $NammaRoot 'pipeline') $src /E /XD runs __pycache__ /XF *.pyc | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with code $LASTEXITCODE" }

$tar = Join-Path $upload 'code.tar'
tar -cf $tar -C $src .
if ($LASTEXITCODE -ne 0) { throw 'tar failed' }
Write-Host ("code.tar: {0:N0} bytes" -f (Get-Item $tar).Length)

# Write the metadata for YOUR account ($CodeDataset comes from config.ps1 /
# config.local.ps1). The committed kaggle/datasets/namma-code/dataset-metadata.json
# is only a template; generating it keeps uploads on the configured account.
$codeMeta = @"
{
  "title": "Namma Space Code",
  "id": "$CodeDataset",
  "licenses": [{"name": "other"}]
}
"@
[System.IO.File]::WriteAllText((Join-Path $upload 'dataset-metadata.json'), $codeMeta,
    (New-Object System.Text.UTF8Encoding($false)))
Write-Host "dataset  $CodeDataset"

$oldPref = $ErrorActionPreference
$ErrorActionPreference = 'Continue'   
kaggle datasets files $CodeDataset 1>$null 2>$null
$exists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $oldPref

if ($exists) {
    Write-Host "dataset exists -> new version"
    kaggle datasets version -p $upload -m "code sync $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
} else {
    Write-Host "dataset missing -> create"
    kaggle datasets create -p $upload
}
if ($LASTEXITCODE -ne 0) { throw "kaggle dataset upload failed ($LASTEXITCODE)" }
Write-Host "namma-code synced."
