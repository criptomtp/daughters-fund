#!/usr/bin/env bash
# Викладка на Hetzner (замість `vercel deploy --prod`). Запускати з кореня репо.
# Викладає ЗАКОМІЧЕНИЙ HEAD (git archive). Збірка — на сервері в Docker.
#   bash deploy/hetzner/deploy.sh
set -euo pipefail
NAME=daughters-fund
HOST=root@95.216.171.142
KEY=~/.ssh/mtp_wms_deploy
DIR=/opt/$NAME
URL=https://fund.95-216-171-142.sslip.io
SHA=$(git rev-parse --short HEAD)
[ -n "$(git status --porcelain --untracked-files=no)" ] && echo "⚠ є незакомічені зміни — викладаю лише HEAD $SHA"

echo "→ код $SHA на сервер"
ssh -i $KEY $HOST "rm -rf $DIR/src && mkdir -p $DIR/src && touch $DIR/app.env && chmod 600 $DIR/app.env"
git archive --format=tar HEAD | ssh -i $KEY $HOST "tar -x -C $DIR/src"
ssh -i $KEY $HOST bash -s <<REMOTE
set -euo pipefail
cd $DIR/src
docker build -q -f deploy/hetzner/Dockerfile -t $NAME:latest -t $NAME:$SHA . >/dev/null
cp deploy/hetzner/docker-compose.yml $DIR/docker-compose.yml
cd $DIR && docker compose up -d --force-recreate app
for i in \$(seq 1 20); do docker exec $NAME wget -qO- http://127.0.0.1:3000/healthz >/dev/null 2>&1 && break; sleep 1; done
docker image prune -f >/dev/null
REMOTE
echo "→ перевірка"
curl -fsS "$URL/healthz" >/dev/null && echo " ✓ викладено $SHA → $URL"
