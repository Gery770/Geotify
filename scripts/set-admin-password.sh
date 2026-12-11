#!/usr/bin/env bash
# Set the admin account's password in .env without it showing on screen.
# Run on the server before the first deploy:   bash ~/Geotify/scripts/set-admin-password.sh
# (After the first deploy the account exists; change it in the app instead:
#  your profile -> Password.)
set -euo pipefail
cd "$(dirname "$0")/.."
read -rsp "New admin password (8+ characters): " P; echo
read -rsp "Type it again: " P2; echo
[ "$P" = "$P2" ] || { echo "They don't match. Nothing changed."; exit 1; }
[ "${#P}" -ge 8 ] || { echo "Use at least 8 characters. Nothing changed."; exit 1; }
P="$P" python3 - <<'PY'
import os, re
s = open('.env').read()
s = re.sub(r'(?m)^ADMIN_PASSWORD=.*$', lambda m: 'ADMIN_PASSWORD=' + os.environ['P'], s)
open('.env', 'w').write(s)
PY
echo "Saved. The admin account ($(grep '^ADMIN_USERNAME=' .env | cut -d= -f2)) will use it."
if kubectl -n geotify get deploy auth >/dev/null 2>&1; then
  echo "Note: Geotify is already deployed, so the admin account already exists."
  echo "Change its password in the app instead: open your profile, then Password."
fi
