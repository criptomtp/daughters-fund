#!/usr/bin/env bash
# Записати секрет в app.env на сервері (значення вводиться приховано, не потрапляє в історію й чат).
#   bash deploy/hetzner/set-secret.sh NAME
set -euo pipefail
DIR=/opt/daughters-fund
NAME=${1:?назва змінної, напр. NAME}
read -rsp "Значення $NAME: " VAL; echo
[ -n "$VAL" ] || { echo "порожньо — нічого не змінено"; exit 1; }
printf '%s' "$VAL" | ssh -i ~/.ssh/mtp_wms_deploy root@95.216.171.142 "f=$DIR/app.env; v=\$(cat); touch \$f; grep -v '^$NAME=' \$f > \$f.tmp || true; printf '%s=%s\n' '$NAME' \"\$v\" >> \$f.tmp; mv \$f.tmp \$f; chmod 600 \$f; cd $DIR && docker compose up -d --force-recreate app >/dev/null && echo '✓ $NAME записано, сервіс перезапущено'"
