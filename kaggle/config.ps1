





$local = Join-Path $PSScriptRoot 'config.local.ps1'
if (Test-Path $local) { . $local }
if (-not $env:KAGGLE_CONFIG_DIR) {
    $env:KAGGLE_CONFIG_DIR = Join-Path $HOME '.kaggle'
}

$script:NammaRoot   = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
# Your Kaggle username. Set it in config.local.ps1 (git-ignored), e.g.
#   $script:NammaUser = "your-kaggle-name"
# or with the NAMMA_KAGGLE_USER environment variable. Values set there win.
if (-not $script:NammaUser) { $script:NammaUser = $env:NAMMA_KAGGLE_USER }
if (-not $script:NammaUser) { $script:NammaUser = "shashankdev09" }
if (-not $script:CodeDataset) { $script:CodeDataset = "$script:NammaUser/namma-code" }
if (-not $script:VideoDataset) { $script:VideoDataset = "$script:NammaUser/metro-walk-video-v1" }
