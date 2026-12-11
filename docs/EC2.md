# Deploying Geotify on AWS EC2

One EC2 instance runs Docker, Minikube (a one-node Kubernetes cluster) and
Geotify's 5 services × 3 replicas plus PostgreSQL. Caddy on the instance
forwards the public ports into Minikube and adds HTTPS.

```
Internet ──► EC2 (Amazon Linux 2023, t3.small, 30 GB gp3, Elastic IP)
               ├─ :30080 (HTTP)  ┐
               ├─ :443   (HTTPS) ┴─► Caddy ──► Minikube NodePort 30080 ──► gateway ×3
               │                                     ├─► auth ×3, claims ×3, music ×3, admin ×3
               └─ :22    (SSH)                       └─► postgres (StatefulSet + volume)
```

## 1. IAM user for the instructor (`osterz`)

1. AWS console → **IAM** → **Users** → **Create user**.
2. User name `osterz`. Tick **Provide user access to the AWS Management Console** →
   **I want to create an IAM user** → **Custom password** (write it down).
   Untick **Users must create a new password at next sign-in**, so the password in the report keeps working.
3. **Attach policies directly** → `ReadOnlyAccess` (can look at everything, change nothing) → **Create user**.
4. Note the **Console sign-in URL** and your **12-digit account ID** (top-right menu). Both go in the report.

## 2. Launch the instance

Pick a region (top right, e.g. *US East (Ohio)*) and use it for everything below.
Put the region in the report too.

EC2 → **Launch instance**:

| Setting | Value | Why |
| --- | --- | --- |
| Name | `geotify` | |
| AMI | Amazon Linux 2023 (default), 64-bit (x86) | as the assignment asks |
| Instance type | **t3.small** (2 vCPU, 2 GB) or t3.medium (4 GB) | the default (t3.micro, 1 GB) can't run Minikube, which needs 2 CPUs and 1.8 GB. On a t3.small the setup script adds a 4 GB swap file |
| Key pair | **Create new key pair** → `geotify-key`, RSA, `.pem` | for SSH/SFTP |
| Network | keep **Allow SSH traffic from Anywhere**; tick **Allow HTTPS traffic** and **Allow HTTP traffic** from the internet | HTTP (80) is needed to get the HTTPS certificate |
| Storage | **30 GiB gp3** | images + Minikube ≈ 6-8 GB; 30 GB gp3 is in the free tier |

Then:

- **Open port 30080:** instance → **Security** tab → the security group → **Edit inbound rules** →
  **Add rule**: Custom TCP, port `30080`, source `0.0.0.0/0` → **Save**.
- **Elastic IP (fixed address):** EC2 → **Elastic IPs** → **Allocate** → select it →
  **Associate** → your instance. Without this the public IP changes every time the
  instance is stopped and started (Step 7 of the assignment), and the URL in the report would break.

## 3. Connect

Move the downloaded key to `C:\Users\<you>\.ssh\geotify-key.pem`, then in PowerShell:

```powershell
icacls $HOME\.ssh\geotify-key.pem /inheritance:r /grant:r "$($env:USERNAME):R"
ssh -i $HOME\.ssh\geotify-key.pem ec2-user@<ELASTIC-IP>
```

(The first command makes the key private to you; SSH refuses keys others can read.)

## 4. Install and deploy (on the instance)

```bash
sudo dnf install -y git
git clone https://github.com/Gery770/Geotify.git
cd Geotify
bash scripts/ec2-setup.sh      # Docker + Minikube via dnf, .env with random secrets, Minikube autostart
nano .env                      # set ADMIN_PASSWORD, SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET
exit                           # log out and back in so your user is in the docker group
```

```bash
ssh -i ... ec2-user@<ELASTIC-IP>
cd Geotify
bash scripts/build-images.sh   # builds the 5 images inside Minikube (5-10 min on a t3.medium)
bash scripts/deploy.sh         # namespace, ConfigMaps, Secret, StatefulSet, 5 Deployments × 3 replicas
bash scripts/ec2-expose.sh     # Caddy: public HTTP :30080 and HTTPS via sslip.io
```

The last script prints the public URLs:

- `https://<a-b-c-d>.sslip.io` is the one to use. Browsers only share location over HTTPS.
  [sslip.io](https://sslip.io) maps that name to your IP, so Let's Encrypt can issue a certificate without a domain.
- `http://<public DNS>:30080` is the plain "IP/DNS + port" URL. It works, and the app links to the HTTPS version for location.

Check the replicas:

```bash
kubectl -n geotify get deploy,rs,pods -o wide
```

Updating later: `git pull && bash scripts/build-images.sh && bash scripts/deploy.sh`.

## 5. Stop and restart (assignment Step 7)

- **Stop:** EC2 → instance → **Instance state** → **Stop**. You stop paying for compute;
  the disk and Elastic IP cost a few cents a day.
- **Start on Dec 16:** **Instance state** → **Start**. Minikube starts by itself (systemd unit
  `geotify-minikube`), then the pods, and Caddy restarts with Docker. Give it 3-5 minutes, then open the HTTPS URL.
  If something is off: `sudo systemctl status geotify-minikube`, `kubectl -n geotify get pods`, `docker logs geotify-caddy`.
- Try one stop/start cycle before Dec 16, as the assignment suggests.

## Cost (rough, us-east)

t3.medium ≈ $0.04/hour (≈ $1/day) while running; public IPv4 ≈ $0.005/hour; 30 GB gp3 free tier.
Stopped until Dec 16 and running from then until grades are in: a few dollars.
