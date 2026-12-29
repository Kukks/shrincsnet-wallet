[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ($env:NBitcoinSource) {
    if (-not [System.IO.Path]::IsPathFullyQualified($env:NBitcoinSource) -or
        -not (Test-Path -LiteralPath (Join-Path $env:NBitcoinSource 'NBitcoin/NBitcoin.csproj'))) {
        throw 'NBitcoinSource must be the absolute path to the local NBitcoin checkout.'
    }
    Write-Output "Using local NBitcoin source at $env:NBitcoinSource"
    return
}
$nbitcoinUrl = 'https://github.com/Kukks/NBitcoin.git'
$nbitcoinCommit = '871491766c349de1e1dee41e854a91d15f48b19a'
$dependency = Join-Path $repoRoot '.deps/NBitcoin-hashstone'

if (-not (Test-Path -LiteralPath (Join-Path $dependency '.git'))) {
    New-Item -ItemType Directory -Force -Path $dependency | Out-Null
    git -C $dependency init --quiet
    git -C $dependency remote add origin $nbitcoinUrl
}

$PSNativeCommandUseErrorActionPreference = $false
git -C $dependency cat-file -e "$nbitcoinCommit^{commit}" 2>$null
$PSNativeCommandUseErrorActionPreference = $true
if ($LASTEXITCODE -ne 0) {
    git -C $dependency fetch --depth 1 $nbitcoinUrl $nbitcoinCommit
}

$PSNativeCommandUseErrorActionPreference = $false
$head = git -C $dependency rev-parse --verify -q HEAD
$PSNativeCommandUseErrorActionPreference = $true
if ($head -ne $nbitcoinCommit) {
    if (git -C $dependency status --porcelain) {
        throw 'The NBitcoin checkout contains changes. Preserve them before switching the pinned commit.'
    }
    git -C $dependency checkout --detach $nbitcoinCommit
}

$patch = Join-Path $PSScriptRoot 'hashstone.patch'
if (-not (git -C $dependency status --porcelain)) {
    git -C $dependency apply --check $patch
    git -C $dependency apply $patch
}
$actual = git -C $dependency diff --no-ext-diff --no-color --no-renames --full-index --binary HEAD
$expected = Get-Content -LiteralPath $patch
if ((git -C $dependency rev-parse HEAD) -ne $nbitcoinCommit -or
    (git -C $dependency ls-files --others --exclude-standard) -or
    ($actual -join "`n") -cne ($expected -join "`n")) {
    throw 'The NBitcoin source must match the pinned commit plus scripts/hashstone.patch exactly.'
}
