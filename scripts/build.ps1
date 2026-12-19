[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$nbitcoinUrl = 'https://github.com/Kukks/NBitcoin.git'
$nbitcoinCommit = '9421e39c21841847e0812f15bfb0fac8bff89398'
$dependency = Join-Path $repoRoot '.deps/NBitcoin'

if (-not (Test-Path -LiteralPath (Join-Path $dependency '.git'))) {
    New-Item -ItemType Directory -Force -Path $dependency | Out-Null
    git -C $dependency init --quiet
    git -C $dependency remote add origin $nbitcoinUrl
}

if (git -C $dependency status --porcelain) {
    throw 'The NBitcoin checkout contains local changes. Keep it clean for the pinned build.'
}

$PSNativeCommandUseErrorActionPreference = $false
git -C $dependency cat-file -e "$nbitcoinCommit^{commit}" 2>$null
$PSNativeCommandUseErrorActionPreference = $true
if ($LASTEXITCODE -ne 0) {
    git -C $dependency fetch --depth 1 $nbitcoinUrl $nbitcoinCommit
}

git -C $dependency checkout --detach $nbitcoinCommit
$dependencyHead = git -C $dependency rev-parse HEAD
if ($dependencyHead -ne $nbitcoinCommit -or (git -C $dependency status --porcelain)) {
    throw 'The NBitcoin checkout must be clean and at the pinned commit.'
}

$project = Join-Path $repoRoot 'Wallet.Wasm/Wallet.Wasm.csproj'
if (-not (Test-Path -LiteralPath (Join-Path $repoRoot 'Wallet.Wasm/WalletApi.cs'))) {
    throw 'WalletApi.cs is required for a publishable wallet.'
}
dotnet publish $project -c Release -m:1 -nr:false -p:UseSharedCompilation=false --disable-build-servers `
    -p:RunAOTCompilation=true -p:WasmBuildNative=true -p:WasmEmitSymbolMap=false

$appBundle = Join-Path $repoRoot 'Wallet.Wasm/bin/Release/net10.0/browser-wasm/AppBundle'
$framework = Join-Path $appBundle '_framework'
if (-not (Test-Path -LiteralPath (Join-Path $framework 'dotnet.js'))) {
    throw 'The browser WASM runtime is missing from the release output.'
}

$site = Join-Path $repoRoot 'web'
if (-not (Test-Path -LiteralPath (Join-Path $site 'index.html'))) {
    throw 'The wallet front end is missing.'
}
$destination = Join-Path $repoRoot 'dist'
if (Test-Path -LiteralPath $destination) {
    $oldBuild = Get-Item -LiteralPath $destination -Force
    if ($oldBuild.FullName -ne $destination -or
        ($oldBuild.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        throw 'The generated dist directory must be directly inside the repository.'
    }
    Remove-Item -LiteralPath $destination -Recurse -Force
}
New-Item -ItemType Directory -Path $destination | Out-Null
Get-ChildItem -LiteralPath $site -Force | Copy-Item -Destination $destination -Recurse
Copy-Item -LiteralPath $framework -Destination $destination -Recurse
New-Item -ItemType File -Path (Join-Path $destination '.nojekyll') | Out-Null
Write-Output "Site built in $destination"
