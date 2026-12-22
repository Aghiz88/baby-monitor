#!/bin/sh
# Starts the baby monitor server. Optional: REMOTE=cloudflare to also open a public HTTPS link.
cd "$(dirname "$0")/.."
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock   # keep Termux running with the screen off
if [ -f .env ]; then set -a; . ./.env; set +a; fi
if [ "$REMOTE" = "cloudflare" ] && command -v cloudflared >/dev/null 2>&1; then
  PORT_NUM="${PORT:-8080}"
  ( sleep 3; cloudflared tunnel --no-autoupdate --url "http://localhost:$PORT_NUM" 2>&1 | grep --line-buffered -o 'https://[a-z0-9-]*\.trycloudflare\.com' | while read -r url; do
      echo; echo "  Public link (open from anywhere): $url"; echo
    done ) &
fi
while true; do
  node server.js
  echo "Server stopped - restarting in 3 s (Ctrl+C twice to quit)"
  sleep 3
done
