#!/usr/bin/env bash
# One-time setup of a fresh Hostinger VPS (Ubuntu 24.04). Run as root:
#
#   curl -fsSL https://raw.githubusercontent.com/GanatraDeep/multi_brand_jeweller_backend/main/deploy/scripts/bootstrap-vps.sh -o bootstrap.sh
#   bash bootstrap.sh "<public SSH key that GitHub Actions will use>"
#
# Installs Docker, firewall, fail2ban and automatic security updates; creates the `deploy` user
# and /opt/jeweller/{production,staging,caddy}; schedules nightly database backups.
set -euo pipefail

DEPLOY_KEY=${1:?pass the GitHub Actions public SSH key as the first argument}

apt-get update
DEBIAN_FRONTEND=noninteractive apt-get upgrade -y
DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl ufw fail2ban unattended-upgrades rsync rclone

if ! command -v docker > /dev/null; then
  curl -fsSL https://get.docker.com | sh
fi

# Firewall: only SSH and web traffic. Postgres and app ports stay on localhost.
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

dpkg-reconfigure -f noninteractive unattended-upgrades
systemctl enable --now fail2ban

# Deploy user used by GitHub Actions (key-only login).
id deploy > /dev/null 2>&1 || useradd -m -s /bin/bash deploy
usermod -aG docker deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
grep -qxF "$DEPLOY_KEY" /home/deploy/.ssh/authorized_keys 2>/dev/null || echo "$DEPLOY_KEY" >> /home/deploy/.ssh/authorized_keys
chown deploy:deploy /home/deploy/.ssh/authorized_keys
chmod 600 /home/deploy/.ssh/authorized_keys

install -d -o deploy -g deploy /opt/jeweller /opt/jeweller/production /opt/jeweller/staging /opt/jeweller/caddy

# No password logins over SSH, once root has a key of its own: switching them off earlier would lock the owner out.
if [ -s /root/.ssh/authorized_keys ]; then
  # sshd keeps the first value it reads, so this must sort before cloud-init's 50-cloud-init.conf.
  echo 'PasswordAuthentication no' > /etc/ssh/sshd_config.d/00-jeweller.conf
  systemctl reload ssh || systemctl reload sshd
else
  echo "NOTE: root has no SSH key yet, so password login stays on. Add a key (ssh-copy-id root@<server>) and run this again."
fi

# Nightly backups at 02:30 server time.
cat > /etc/cron.d/jeweller-backup <<'CRON'
30 2 * * * deploy [ -f /opt/jeweller/production/.env ] && /opt/jeweller/production/scripts/backup.sh production >> /opt/jeweller/production/backup.log 2>&1
45 2 * * * deploy [ -f /opt/jeweller/staging/.env ] && /opt/jeweller/staging/scripts/backup.sh staging >> /opt/jeweller/staging/backup.log 2>&1
CRON

echo
echo "Done. Next: create /opt/jeweller/{production,staging}/.env and /opt/jeweller/caddy/.env as described in docs/DEPLOYMENT.md"
