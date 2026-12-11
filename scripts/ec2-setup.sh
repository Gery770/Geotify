#!/usr/bin/env bash
# One-time setup on an Amazon Linux 2023 EC2 instance (see docs/EC2.md).
# Run from the project root as ec2-user:   bash scripts/ec2-setup.sh
#   - installs Docker, Minikube and git with dnf
#   - creates .env with random database and login secrets
#   - starts Minikube and makes it start again after every reboot
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> Installing Docker, git and Minikube (dnf)"
sudo dnf install -y docker git
if ! sudo dnf install -y minikube; then
  # Not in every Amazon Linux mirror; Minikube publishes an official RPM.
  echo "==> minikube isn't in this instance's repos; installing Minikube's official RPM with dnf"
  sudo dnf install -y "https://storage.googleapis.com/minikube/releases/latest/minikube-latest.$(uname -m).rpm"
fi
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"

# kubectl that always matches Minikube's Kubernetes version.
if ! command -v kubectl >/dev/null; then
  echo "==> Adding a kubectl command (runs Minikube's matching kubectl)"
  printf '#!/usr/bin/env bash\nexec minikube kubectl -- "$@"\n' | sudo tee /usr/local/bin/kubectl >/dev/null
  sudo chmod +x /usr/local/bin/kubectl
fi

if [ ! -f .env ]; then
  echo "==> Creating .env with random secrets"
  cp .env.example .env
  sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 24)|; s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 32)|" .env
  chmod 600 .env
fi

# Small instances (t3.small: 2 GB) get a 4 GB swap file as overflow memory.
TOTAL_MB=$(awk '/MemTotal/ {printf "%d", $2 / 1024}' /proc/meminfo)
if [ "$TOTAL_MB" -lt 3500 ] && ! swapon --show | grep -q /swapfile; then
  echo "==> ${TOTAL_MB} MB of memory: adding a 4 GB swap file"
  sudo fallocate -l 4G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

# Give Minikube most of the machine, but at least its 1800 MB minimum.
MEM_MB=$(( TOTAL_MB * 3 / 4 ))
[ "$MEM_MB" -lt 1800 ] && MEM_MB=1800
echo "==> Starting Minikube (2 CPUs, ${MEM_MB} MB)"
sg docker -c "minikube start --driver=docker --cpus=2 --memory=${MEM_MB}"

echo "==> Making Minikube start at boot"
MINIKUBE_BIN=$(command -v minikube)
sudo tee /etc/systemd/system/geotify-minikube.service >/dev/null <<UNIT
[Unit]
Description=Start Minikube (Geotify's Kubernetes cluster) at boot
After=docker.service network-online.target
Requires=docker.service
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
User=$USER
ExecStart=$MINIKUBE_BIN start
ExecStop=$MINIKUBE_BIN stop
TimeoutStartSec=900

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable geotify-minikube.service

cat <<'DONE'

Setup finished.
Next:
  1. nano .env    -> set ADMIN_PASSWORD (and SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET)
  2. exit, then SSH back in (so your user can use Docker)
  3. bash scripts/build-images.sh && bash scripts/deploy.sh
  4. bash scripts/ec2-expose.sh
DONE
