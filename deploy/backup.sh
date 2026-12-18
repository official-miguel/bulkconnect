#!/usr/bin/env bash
# Nightly database backup (run by cron, see server-setup.sh). Keeps the last 14 days in /opt/bulkconnect/backups.
set -euo pipefail
cd /opt/bulkconnect
STAMP=$(date -u +%Y-%m-%d_%H%M)
docker compose -f docker-compose.prod.yml --env-file .env.production exec -T postgres \
  pg_dump -U bulkconnect -d bulkconnect --format=custom > "backups/bulkconnect_$STAMP.dump"
find backups -name 'bulkconnect_*.dump' -mtime +14 -delete
echo "$(date -u) backup ok: bulkconnect_$STAMP.dump ($(du -h "backups/bulkconnect_$STAMP.dump" | cut -f1))"
# Restore: docker compose ... exec -T postgres pg_restore -U bulkconnect -d bulkconnect --clean < backups/<file>.dump
