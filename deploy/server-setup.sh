#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 server (AWS, Oracle, Contabo... any). Run as root
# (AWS runs it automatically as "user data" when the server is created).
# Installs Docker from Ubuntu's own packages, adds swap, turns on security updates, opens 80/443.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get upgrade -y
apt-get install -y docker.io docker-compose-v2 unattended-upgrades curl ca-certificates

systemctl enable --now docker
# let the normal login user run docker
for u in ubuntu opc; do id "$u" >/dev/null 2>&1 && usermod -aG docker "$u"; done

# 2 GB swap: building the dashboard needs more memory than a small server has
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# automatic security updates
dpkg-reconfigure -f noninteractive unattended-upgrades

# Some images (e.g. Oracle) ship firewall rules that block web traffic; open 80/443 if so.
if command -v iptables >/dev/null && iptables -S INPUT 2>/dev/null | grep -q REJECT; then
  iptables -I INPUT 5 -p tcp --dport 80 -j ACCEPT
  iptables -I INPUT 5 -p tcp --dport 443 -j ACCEPT
  iptables -I INPUT 5 -p udp --dport 443 -j ACCEPT
  command -v netfilter-persistent >/dev/null && netfilter-persistent save || true
fi

mkdir -p /opt/bulkconnect/backups
for u in ubuntu opc; do id "$u" >/dev/null 2>&1 && chown -R "$u:$u" /opt/bulkconnect; done

# nightly database backup at 02:30 (keeps 14 days)
cat > /etc/cron.d/bulkconnect-backup <<'EOF'
30 2 * * * root /opt/bulkconnect/deploy/backup.sh >> /var/log/bulkconnect-backup.log 2>&1
EOF

touch /opt/bulkconnect/.server-ready
echo "server setup complete"
