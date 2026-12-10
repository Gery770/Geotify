#!/usr/bin/env bash
# Build every Geotify image directly inside Minikube, so Kubernetes can use
# them without a registry. Run from the project root: ./scripts/build-images.sh
set -euo pipefail
cd "$(dirname "$0")/.."
for s in auth claims music admin; do
  echo "==> building geotify/$s:1.0"
  minikube image build -t "geotify/$s:1.0" -f "$s/Dockerfile" services
done
echo "==> building geotify/gateway:1.0"
minikube image build -t geotify/gateway:1.0 frontend
minikube image ls | grep geotify
