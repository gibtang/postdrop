#!/bin/bash
# Postdrop Hono slice-1 cutover: run the Hono API container on the coolify
# network and give it priority over the Next container for /v1, /api/mcp and
# /a/*/raw via Traefik router priority. Next keeps everything else.
# Rollback = re-run run-web.sh (this container removed / routers dropped).
set -euo pipefail
BASE=/home/ubuntu/postdrop
cd "$BASE"
set -a
source secrets.env
source secrets-b2.env
set +a

echo "== image"
docker build --target hono -t postdrop-hono:local src \
  --build-arg NEXT_PUBLIC_POSTHOG_KEY="${NEXT_PUBLIC_POSTHOG_KEY:-}" \
  --build-arg NEXT_PUBLIC_POSTHOG_HOST="${NEXT_PUBLIC_POSTHOG_HOST:-}" \
  --build-arg GA_MEASUREMENT_ID="${GA_MEASUREMENT_ID:-}" \
  > /tmp/build-hono.log 2>&1
tail -1 /tmp/build-hono.log

echo "== container"
docker rm -f postdrop-hono >/dev/null 2>&1 || true
docker run -d --name postdrop-hono --restart unless-stopped --network coolify \
  -e BASE_URL="https://thepostdrop.dev" \
  -e MONGODB_URI="$MONGODB_URI" \
  -e STORAGE_DRIVER=s3 \
  -e S3_ENDPOINT="https://s3.us-east-005.backblazeb2.com" \
  -e S3_REGION="us-east-005" \
  -e S3_BUCKET="$S3_BUCKET" \
  -e S3_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" \
  -e S3_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY" \
  -e HONO_PORT=3112 \
  -e NODE_ENV=production \
  -l traefik.docker.network=coolify \
  -l traefik.enable=true \
  -l "traefik.http.routers.postdrop-hono-https.entrypoints=https" \
  -l "traefik.http.routers.postdrop-hono-https.rule=Host(\`thepostdrop.dev\`) && (PathPrefix(\`/v1\`) || PathPrefix(\`/api/mcp\`) || (PathPrefix(\`/a/\`) && PathRegexp(\`/raw\`)))" \
  -l traefik.http.routers.postdrop-hono-https.priority=100 \
  -l traefik.http.routers.postdrop-hono-https.tls=true \
  -l traefik.http.routers.postdrop-hono-https.tls.certresolver=letsencrypt \
  -l traefik.http.services.postdrop-hono-svc.loadbalancer.server.port=3112 \
  postdrop-hono:local

echo "== wait for listen"
for i in $(seq 1 24); do
  R=$(docker exec postdrop-hono wget -qO- --header "authorization: Bearer x" http://127.0.0.1:3112/v1/me 2>/dev/null | head -c 80 || true)
  [ -n "$R" ] && echo "up: $R" && break
  sleep 5
done
[ -z "${R:-}" ] && { echo "hono never answered"; docker logs --tail 30 postdrop-hono; exit 9; }

echo "== via traefik (host loopback, SNI thepostdrop.dev)"
curl -sk --resolve thepostdrop.dev:443:127.0.0.1 -o /dev/null -w "me(unauth): %{http_code}\n" "https://thepostdrop.dev/v1/me"
echo "== done"
