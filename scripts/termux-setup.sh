#!/data/data/com.termux/files/usr/bin/sh
# One-time setup on the old Android phone inside Termux (install Termux from F-Droid).
set -e
pkg update -y
pkg install -y nodejs-lts git openssl-tool
pkg install -y cloudflared || echo "cloudflared not available - remote link via Tailscale instead (see README)"
cd "$(dirname "$0")/.."
npm install --omit=dev
echo
echo "Done. Start the monitor with:  sh scripts/start.sh"
