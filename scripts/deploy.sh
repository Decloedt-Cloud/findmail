#!/bin/sh
# Rebuild the running services, then drop the cache the previous build left behind.
# The cache this build just wrote stays, so the next deploy can reuse it.
#
# Every service that `docker compose up` should run belongs in SERVICES. A service
# added to docker-compose.yml but not here is never built and never started: the
# container simply does not exist, and anything reaching for it fails on DNS.
set -eu
cd "$(dirname "$0")/.."

SERVICES="web worker embeddings"

docker compose build $SERVICES
docker compose run --rm --no-deps web npx prisma migrate deploy
docker compose up -d $SERVICES
docker builder prune -f
