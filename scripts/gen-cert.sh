#!/bin/sh
# Creates a self-signed HTTPS certificate in data/ so viewers on your home Wi-Fi
# can use Talk and notifications. Browsers will show a warning once - accept it.
# For a warning-free link use the Cloudflare Tunnel or Tailscale option in README.
set -e
cd "$(dirname "$0")/.."
mkdir -p data
IP="${1:-}"
if [ -z "$IP" ]; then
  IP=$(ip -4 addr 2>/dev/null | awk '/inet / && $2 !~ /^127/ {sub(/\/.*/, "", $2); print $2; exit}')
fi
SAN="DNS:localhost,IP:127.0.0.1"
[ -n "$IP" ] && SAN="$SAN,IP:$IP"
openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
  -keyout data/key.pem -out data/cert.pem \
  -subj "/CN=baby-monitor" -addext "subjectAltName=$SAN"
echo "Certificate created for: $SAN"
echo "Restart the server - it will now use https://"
