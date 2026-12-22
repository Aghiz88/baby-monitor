#!/bin/sh
# Start the Baby Monitor on macOS / Linux / Raspberry Pi / Termux.
# Then open http://localhost:8080/setup and scan the QR codes.
cd "$(dirname "$0")/.."
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock
[ -d node_modules/ws ] || npm install --omit=dev --no-audit --no-fund
export OPEN_BROWSER=1
while true; do
  node server.js
  export OPEN_BROWSER=
  echo "Stopped - restarting in 5 s (Ctrl+C twice to quit)"
  sleep 5
done
