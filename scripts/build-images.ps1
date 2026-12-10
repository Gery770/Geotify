# Windows version of build-images.sh. Run from the project root:
#   powershell -ExecutionPolicy Bypass -File scripts\build-images.ps1
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
foreach ($s in 'auth', 'claims', 'music', 'admin') {
  Write-Host "==> building geotify/${s}:1.0"
  minikube image build -t "geotify/${s}:1.0" -f "$s/Dockerfile" services
  if ($LASTEXITCODE) { throw "build failed: $s" }
}
Write-Host '==> building geotify/gateway:1.0'
minikube image build -t geotify/gateway:1.0 frontend
if ($LASTEXITCODE) { throw 'build failed: gateway' }
minikube image ls | Select-String geotify
