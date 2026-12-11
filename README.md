<img src="frontend/public/logo.svg" width="96" alt="Geotify logo">

# Geotify

Claim spots on a real map and give them a soundtrack. Anyone standing inside a
zone can listen to its song, vote on it, and request a replacement; enough
upvotes and the request takes over. A new web app written for the Cloud
Deployment Project.

## Architecture

For an interactive version with animated request flows, open [`docs/architecture.html`](docs/architecture.html) in a browser (works offline).

```
            browser
               │  :30080 (NodePort)
        ┌──────▼──────┐   nginx: serves the React app, routes /api/<service>/
        │  gateway ×3 │
        └──┬───┬───┬──┬┘
   /api/auth │   │   │  /api/admin
 ┌───────────▼┐ ┌▼───────────┐ ┌▼──────────┐ ┌▼──────────┐
 │  auth ×3   │ │ claims ×3  │ │ music ×3  │ │ admin ×3  │   Node.js + Express
 └─────┬──────┘ └─────┬──────┘ └─────┬─────┘ └─────┬─────┘
       └──────────────┴──────┬───────┴─────────────┘
                     ┌───────▼────────┐
                     │ postgres ×1    │  PostgreSQL 16 + PostGIS, 1 Gi volume
                     └────────────────┘
```

| Service | Responsibility | Tables it owns |
|---|---|---|
| **gateway** (`frontend/`) | React + Leaflet map (OpenStreetMap tiles), nginx reverse proxy | — |
| **auth** | Sign up, log in, JWT tokens, profiles (picture, bio, streaks), password changes, seeds the admin account | `users`, `avatars`, `user_days` |
| **claims** | Drawing zones (polygons), presence checks, daily claim limit, expiry, reclaiming | `claims`, `claim_actions` |
| **music** | Spotify search/link lookup, now playing, votes, requests, automatic takeover, favorites, "Listening now" | `song_votes`, `song_requests`, `request_votes`, `song_history`, `favorites`, `presence` |
| **admin** | Reports, removing songs, clearing requests, bans | `reports` |

Every service is stateless (logins are JWTs and data lives in Postgres), so
each runs as a 3-replica Deployment. Every API response carries an
`X-Served-By` header naming the pod that answered.

## Game rules (edit in `k8s/01-config.yaml`)

| Setting | Default | Meaning |
|---|---|---|
| `CLAIMS_PER_DAY` | 3 | Zones you can create **or reclaim** per UTC day |
| `CLAIM_TTL_HOURS` | 48 | A zone expires this long after its last (re)claim |
| `TAKEOVER_MARGIN` | 5 | A request auto-replaces the song when its net votes ≥ max(current song's score, 0) + 5 |
| `MAX_CLAIM_AREA_M2` | 20,000 | Largest zone allowed (about a city block). The app shows the size live while you draw. |
| `PRESENCE_MAX_SLACK_M` | 250 | You count as in a zone if your location's accuracy circle reaches it, up to this many meters |

- You must be standing inside a zone to claim it, listen to it, vote, or request.
- Zones can't overlap active zones. Expired zones disappear and free up the spot.
- Owners can set the song directly, accept or reject requests, edit the tagline, and print a QR code.
- Admins can moderate from anywhere: remove songs, clear requests, ban users, delete zones.

**Admin powers:** admins can **extend** any zone's timer by a number of days, make a zone **permanent** (a checkbox when drawing, or *∞ Make permanent* on any zone) and **lock in** a zone's song (*🔐 Lock in song*): that closes requests, stops takeovers, and stops the owner changing it until an admin unlocks it.

**Spotify playback:** players use Spotify's iFrame API. A takeover swaps the song in place for everyone in the zone; the player reports play/pause (an equalizer badge in *Listening now*) and when it's only playing a 30-second preview, which means the browser isn't logged in to Spotify, so we show a *Log in to Spotify* prompt. Zoomed out, every zone shows as a **pin with its song's album art** (overlapping pins group with a count); clicking one flies to the zone and opens it. Zone owners can also add a public **playlist** next to the voted song: search for one or paste its link.

**Drawing a zone:** click to add corners, drag a corner to move it, right-click (or long-press on a phone) to remove it. The outline must be one solid shape: edges that cross are rejected.

**Teleport** (admins only, top right): click it, then click the map, and that spot is your location until you press **Reset location**. Use it for demos.

**Profiles:** click your name (top right) for your profile: picture, bio, favorite song or album, streak, and stats. Change your password or hide yourself from "Listening now" there.
Each zone lists who is **listening now** (apps send a location heartbeat every 20 s); tap anyone to see their profile.
Browsers only share real GPS location on `https://` pages or on `localhost`.

## Deploying on AWS EC2

Step by step, including the IAM user, instance settings, HTTPS and restarts: [docs/EC2.md](docs/EC2.md).

## Spotify

- **Playback** uses Spotify's embed player through its iFrame API. Users logged in to Spotify in that browser hear full songs; everyone else hears 30-second previews.
- **Song search** is optional. Without keys, users paste a Spotify song link (Share → Copy Song Link) and the server looks it up through Spotify's public oEmbed endpoint. Playlists can be searched (with keys) or pasted as a link.
- **Turning on search** (Spotify's *Personal* tier):
  1. The Spotify account that owns the app needs **Premium**, or every API call returns 403.
  2. At <https://developer.spotify.com/dashboard>, **Create app**. Redirect URI: `http://127.0.0.1:8080/callback` (required by the form; Geotify never uses it). API: **Web API**.
  3. In the app's **Settings**, copy the Client ID and the Client Secret into `.env` as `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`. Never commit `.env`.
  4. Run `scripts/deploy.ps1` (or `.sh`). It loads `.env` into the `geotify-secrets` Secret and restarts the pods.
- Search uses the app-only *Client Credentials* flow, which Spotify allows for public data like search. Users never log in to Spotify through Geotify, so the 5-user allowlist doesn't apply to them.
- Following Spotify's rules: searches are cached for 10 minutes; a `429 QUOTA_EXCEEDED` pauses API calls (no automatic retries), other 429s wait for `Retry-After` and retry at most 3 times; results are credited to Spotify.

## Run it locally (Windows, Docker Desktop + Minikube)

```powershell
minikube start --driver=docker --cpus=4 --memory=4096
copy .env.example .env        # then edit the passwords in .env
powershell -ExecutionPolicy Bypass -File scripts\build-images.ps1
powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1
kubectl -n geotify port-forward svc/gateway 8080:80
```

Open <http://localhost:8080>. Log in as the admin with `ADMIN_USERNAME` and `ADMIN_PASSWORD` from `.env`.

On Linux/EC2, use `scripts/build-images.sh` and `scripts/deploy.sh` instead.
After changing code, rerun build-images and then deploy; deploy restarts the pods so they pick up the new images.

Useful commands:

```bash
kubectl -n geotify get pods,svc                  # 3 pods per service + postgres
kubectl -n geotify logs -l app=music --tail=20   # logs from all music pods
kubectl -n geotify scale deployment claims --replicas=5
kubectl -n geotify delete pod -l app=auth        # watch Kubernetes replace them
```

Wipe the database: `kubectl delete namespace geotify`. The volume goes with it.

## Develop without Kubernetes (fast loop)

```powershell
docker run -d --name tt-devdb -e POSTGRES_USER=geotify -e POSTGRES_PASSWORD=geotify -e POSTGRES_DB=geotify -p 55432:5432 -v "${PWD}\db\init.sql:/docker-entrypoint-initdb.d/init.sql:ro" postgis/postgis:16-3.4-alpine
cd services; npm install
# in 4 terminals, with $env:PGPORT=55432 set (auth also needs $env:ADMIN_USERNAME / $env:ADMIN_PASSWORD):
$env:PORT=4001; node auth/index.js
$env:PORT=4002; node claims/index.js
$env:PORT=4003; node music/index.js
$env:PORT=4004; node admin/index.js
cd ..\frontend; npm install; npm run dev   # http://localhost:5173, proxies /api to the services
```

## Project layout

```
db/init.sql               base schema (loaded into a ConfigMap, run on first DB start)
services/common/migrations.js  later schema changes, applied by every service at startup
services/common/          shared code: DB pool, JWT auth, presence check
services/<svc>/           index.js + Dockerfile for auth, claims, music, admin
frontend/                 React app, nginx.conf, Dockerfile (the gateway image)
k8s/                      namespace, config, postgres StatefulSet, 5 Deployments + Services
scripts/                  build-images and deploy (.sh for Linux/EC2, .ps1 for Windows)
```
