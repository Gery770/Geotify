#!/usr/bin/env bash
# Create/update everything in the "geotify" namespace. Safe to re-run.
# Run from the project root after build-images.sh: ./scripts/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "Missing .env (copy .env.example to .env and fill it in)"; exit 1; }
kubectl apply -f k8s/00-namespace.yaml
kubectl -n geotify create configmap db-init --from-file=db/init.sql --dry-run=client -o yaml | kubectl apply -f -
kubectl -n geotify create secret generic geotify-secrets --from-env-file=.env --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -f k8s/
# Pick up freshly built images (same tag) and new secrets.
kubectl -n geotify rollout restart deployment
kubectl -n geotify rollout status deployment --timeout=180s
kubectl -n geotify get pods -o wide
