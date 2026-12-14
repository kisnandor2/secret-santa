#!/usr/bin/env bash
# Start the Secret Santa container.
#   ./start.sh       -> port 81
#   ./start.sh 80    -> port 80 (any port works)
set -euo pipefail
cd "$(dirname "$0")"

PORT="${1:-81}"
[[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT >= 1 && PORT <= 65535 )) || { echo "usage: $0 [port]" >&2; exit 1; }

if [[ ! -f config/santa.json ]]; then
  echo "config/santa.json is missing: copy config/santa.example.json and fill in your settings" >&2
  exit 1
fi

# create the data folder as this user (Docker would create it as root, which the app can't write)
DATA_DIR="$( [[ -f .env ]] && sed -n 's/^DATA_DIR=//p' .env | tail -1 )"
mkdir -p "${DATA_DIR:-./data}/banners"

HOST_PORT="$PORT" docker compose up -d --build
echo "Secret Santa is running on http://localhost:${PORT}/"
