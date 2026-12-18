#!/usr/bin/env bash
# Runs ON THE SERVER after new code is copied to /opt/bulkconnect: builds, migrates, (re)starts.
# Test mode is switched on automatically while TEST_MODE=true in .env.production.
set -euo pipefail
cd /opt/bulkconnect
[ -f .env.production ] || bash deploy/make-env.sh

set -a; . ./.env.production; set +a
PROFILE=()
[ "${TEST_MODE:-false}" = "true" ] && PROFILE=(--profile test)
DC=(docker compose -f docker-compose.prod.yml --env-file .env.production "${PROFILE[@]}")

echo "== building images (first time takes a few minutes)"
"${DC[@]}" build

echo "== starting database and redis"
"${DC[@]}" up -d postgres redis

echo "== applying database migrations"
"${DC[@]}" run --rm --no-deps api node dist/scripts/migrate.js

echo "== starting everything"
"${DC[@]}" up -d --remove-orphans

echo "== waiting for the API"
for i in $(seq 1 60); do
  if "${DC[@]}" exec -T api wget -qO- http://127.0.0.1:4000/health >/dev/null 2>&1; then
    echo "API is healthy"
    echo "Open: https://$SITE_ADDRESS"
    "${DC[@]}" ps --format 'table {{.Service}}\t{{.Status}}'
    exit 0
  fi
  sleep 2
done
echo "API did not become healthy; recent logs:"
"${DC[@]}" logs --tail 50 api
exit 1
