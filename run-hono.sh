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

# Build/run first without Traefik labels. A failed process must never steal the
# API paths from the incumbent Next container.
start_hono() {
  local route_enabled=$1
  local -a labels
  if [ "$route_enabled" = true ]; then
    labels=(
      -l traefik.docker.network=coolify
      -l traefik.enable=true
      -l "traefik.http.routers.postdrop-hono-https.entrypoints=https"
      -l "traefik.http.routers.postdrop-hono-https.rule=Host(\`thepostdrop.dev\`) && (PathPrefix(\`/v1\`) || PathPrefix(\`/api/mcp\`) || (PathPrefix(\`/a/\`) && PathRegexp(\`/raw\`)))"
      -l traefik.http.routers.postdrop-hono-https.priority=100
      -l traefik.http.routers.postdrop-hono-https.tls=true
      -l traefik.http.routers.postdrop-hono-https.tls.certresolver=letsencrypt
      -l traefik.http.services.postdrop-hono-svc.loadbalancer.server.port=3112
    )
  else
    labels=(-l traefik.enable=false)
  fi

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
    "${labels[@]}" \
    postdrop-hono:local
}

wait_hono() {
  local status=""
  for i in $(seq 1 24); do
    status=$(docker exec postdrop-hono node -e 'fetch("http://127.0.0.1:3112/v1/me", { headers: { authorization: "Bearer x" } }).then((r) => process.stdout.write(String(r.status))).catch(() => process.exit(1))' 2>/dev/null || true)
    [ "$status" = 401 ] && printf '%s\n' "$status" && return 0
    sleep 5
  done
  return 1
}

echo "== preflight container (Traefik disabled)"
docker rm -f postdrop-hono >/dev/null 2>&1 || true
start_hono false
if ! RESPONSE=$(wait_hono); then
  echo "Hono preflight failed; incumbent routes were never changed"
  docker logs --tail 30 postdrop-hono
  docker rm -f postdrop-hono >/dev/null 2>&1 || true
  exit 9
fi
echo "Hono ready: /v1/me -> $RESPONSE"

echo "== activate Hono route after successful preflight"
docker rm -f postdrop-hono >/dev/null
start_hono true
if ! RESPONSE=$(wait_hono); then
  echo "Hono failed after route activation; removing router to restore incumbent"
  docker logs --tail 30 postdrop-hono
  docker rm -f postdrop-hono >/dev/null 2>&1 || true
  exit 10
fi

echo "== via traefik (host loopback, SNI thepostdrop.dev)"
STATUS=$(curl -sk --resolve thepostdrop.dev:443:127.0.0.1 -o /dev/null -w "%{http_code}" "https://thepostdrop.dev/v1/me")
[ "$STATUS" = 401 ] || { echo "unexpected /v1/me status=$STATUS; removing router"; docker rm -f postdrop-hono >/dev/null 2>&1 || true; exit 11; }
echo "me(unauth): $STATUS"
echo "== done"
