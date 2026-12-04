# Construit SpotiRust pour Windows. Prérequis : Rust (rustup, chaîne MSVC) et les Build Tools de Visual Studio.
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")

if (Test-Path ".env") {
    Get-Content ".env" | Where-Object { $_ -match "^\s*([A-Z_]+)=(.+)$" } | ForEach-Object { Set-Item -Path "Env:$($Matches[1])" -Value $Matches[2] }
}
cargo build --release
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$out = Join-Path (Get-Location) "dist-windows"
New-Item -ItemType Directory -Force -Path $out | Out-Null
Copy-Item "target\release\spotirust.exe" (Join-Path $out "SpotiRust.exe") -Force
Write-Host "Prêt : $out\SpotiRust.exe"
