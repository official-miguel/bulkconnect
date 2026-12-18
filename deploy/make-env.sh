#!/usr/bin/env bash
# Creates /opt/bulkconnect/.env.production with fresh random secrets, once.
# Starts in TEST MODE (fake SMSMobivas, free test credit). Going live = edit the SMSMobivas lines
# and set TEST_MODE=false (see docs/DEPLOY.md). Never overwrites an existing file.
set -euo pipefail
cd /opt/bulkconnect
if [ -f .env.production ]; then echo ".env.production already exists; leaving it alone"; exit 0; fi

IP=$(curl -fsS https://checkip.amazonaws.com | tr -d '[:space:]')
SITE="${1:-${IP//./-}.sslip.io}"
rand() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

umask 077
cat > .env.production <<EOF
# BulkConnect production settings. Private: never share or commit this file.
SITE_ADDRESS=$SITE
POSTGRES_PASSWORD=$(rand)

# --- TEST MODE: fake SMSMobivas + free test credit. Set to false only when going live. ---
TEST_MODE=true
MOBIVAS_BASE_URL=http://mock:4100/api/v2
MOBIVAS_API_KEY=mock-$(rand)
MOBIVAS_CLIENT_ID=mock-client
# Going live: MOBIVAS_BASE_URL=https://user.smsmobivas.co.ke/api/v2 and your real key + client id

MOBIVAS_DLR_TOKEN=$(rand)
DEFAULT_SENDER_ID=BULKCONNECT
DEFAULT_PRICE_PER_SEGMENT_CENTS=50
BULK_MAX_REQUESTS_PER_SEC=5
MOBIVAS_BULK_BATCH_SIZE=100
API_WORKERS=2
EOF
echo "created .env.production for https://$SITE (test mode)"
