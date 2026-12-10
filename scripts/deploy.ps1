# Windows version of deploy.sh. Run from the project root:
#   powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
if (-not (Test-Path .env)) { throw 'Missing .env (copy .env.example to .env and fill it in)' }
kubectl apply -f k8s/00-namespace.yaml
kubectl -n geotify create configmap db-init --from-file=db/init.sql --dry-run=client -o yaml | kubectl apply -f -
kubectl -n geotify create secret generic geotify-secrets --from-env-file=.env --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -f k8s/
kubectl -n geotify rollout restart deployment
kubectl -n geotify rollout status deployment --timeout=180s
kubectl -n geotify get pods -o wide
