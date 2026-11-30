#!/usr/bin/env bash
# smoke-editions.sh — boot both image editions through the REAL entrypoint
# (ee-seams Phase 2c; the A4.4 team smoke test, moved up into Phase 2).
#
#   CORE: boots with no ee, no network and no AWS settings, and is healthy;
#         /app/ee is absent and the engine runs as core. With AUTH_ENABLED=true
#         it fails SECURE: guarded routes answer 401 (core has no resolver).
#   TEAM: AUTH_ENABLED=true + AUTH_JWT_SECRET + DEPLOYMENT=cloud → 401 without a
#         token, 200 with a reader JWT (the internal stack stays authenticated);
#         registers as the team edition; DEPLOYMENT=cloud without AUTH_ENABLED
#         still refuses to boot the engine (#233 posture guard); a missing team entry is a
#         half-installed image → exit 78.
#
#   CORE (SDK): the Claude Agent SDK is not in the image and the engine reports it
#         missing; `arth-install-agent-sdk` installs it from the npm registry into a
#         volume and a new container on that volume loads it. TEAM includes it.
#   CORE (compose): the shipped docker-compose.production.yml, image swapped for
#         <core-image>, ephemeral loopback ports, no AWS values: healthy, ingest
#         202, trace query 200, dashboard 200.
#
# Usage: bash scripts/smoke-editions.sh <core-image|-> <team-image|->
#   `-` skips that edition (release-ecr runs the team half only).
# Needs docker and node (to mint the test JWT). Creates and removes only its own
# containers and network (names carry this run's PID). Exit 0 = all checks pass.
set -euo pipefail

CORE="${1:?usage: smoke-editions.sh <core-image> <team-image>}"
TEAM="${2:?usage: smoke-editions.sh <core-image> <team-image>}"
PG_IMAGE="${PG_IMAGE:-postgres:15-alpine}"
ID="eeseams-smoke-$$"
NET="$ID-net"
SECRET="smoke-test-only-not-a-real-secret-xxxxxxxxxxxxxxxx" # throwaway, >= 32 bytes for HS256
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_OVERRIDE=""
fails=0

cleanup() {
  docker rm -f "$ID-core" "$ID-core-auth" "$ID-core-loose" "$ID-pg" "$ID-team" "$ID-team-posture" "$ID-team-half" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  docker volume rm "$ID-agent-sdk" >/dev/null 2>&1 || true
  if [ -n "${COMPOSE_OVERRIDE:-}" ]; then
    docker compose -p "$ID-compose" -f "$REPO/docker-compose.production.yml" -f "$COMPOSE_OVERRIDE" down -v >/dev/null 2>&1 || true
    rm -f "$COMPOSE_OVERRIDE"
  fi
}
trap cleanup EXIT

# Capture the logs, then match: `docker logs | grep -q` under pipefail can fail
# with SIGPIPE when grep exits on the first match of a long log.
logs_have() { # <container> <fixed string>
  local out
  out="$(docker logs "$1" 2>&1 || true)"
  grep -qF -- "$2" <<<"$out"
}

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; fails=$((fails + 1)); }
check() { if [ "$1" = "$2" ]; then pass "$3"; else fail "$3 (got '$1', want '$2')"; fi; }

# HTTP status of GET <path> from INSIDE the container (works with --network none).
status() { # <container> <path> [bearer]
  docker exec "$1" node -e '
    const [path, tok] = process.argv.slice(1);
    fetch("http://127.0.0.1:4319" + path, { headers: tok ? { Authorization: "Bearer " + tok } : {} })
      .then((r) => console.log(r.status), () => console.log("ERR"));' "$2" "${3:-}"
}

# /api/health is READINESS (DB + schema, #283); /health is liveness (no DB).
# Runs without a database (--network none) wait on liveness.
wait_healthy() { # <container> [path, default /api/health]
  for _ in $(seq 1 60); do
    if docker exec "$1" wget -qO- "http://127.0.0.1:4319${2:-/api/health}" 2>/dev/null | grep -q '"ok":true'; then return 0; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" != "true" ]; then break; fi
    sleep 2
  done
  echo "--- $1 logs ---"; docker logs "$1" 2>&1 | tail -40
  return 1
}

# Exit code of a container that is expected to stop on its own (timeout → "timeout").
exit_code() { # <container>
  for _ in $(seq 1 45); do
    if [ "$(docker inspect -f '{{.State.Running}}' "$1")" = "false" ]; then
      docker inspect -f '{{.State.ExitCode}}' "$1"; return 0
    fi
    sleep 2
  done
  echo timeout
}

# Does the engine find the optional Claude Agent SDK? Prints true|false.
SDK_PROBE='const m = await import("/app/packages/engine/dist/index.js"); console.log(await m.claudeAgentSdkAvailable());'

mint_jwt() { # <role>
  node -e '
    const c = require("node:crypto");
    const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const body = b({ alg: "HS256", typ: "JWT" }) + "." + b({ sub: "smoke", arth_role: process.argv[2], iat: now, exp: now + 600 });
    console.log(body + "." + c.createHmac("sha256", process.argv[1]).update(body).digest("base64url"));' "$SECRET" "$1"
}

if [ "$CORE" != "-" ]; then
# ── CORE: no ee, no network, no AWS ──────────────────────────────────────────
echo "== core: $CORE"
docker run -d --name "$ID-core" --network none \
  -e DATABASE_URL=postgres://arth:arth@127.0.0.1:1/none -e DISABLE_SESSION_WATCHER=1 "$CORE" >/dev/null
if wait_healthy "$ID-core" /health; then pass "core boots (live) with no network and no AWS settings"; else fail "core did not boot"; fi
# next start loads next.config.ts without the `typescript` package (a devDependency,
# absent from the --prod core install) and never tries to install it (ATTACK-1).
dash=""
for _ in $(seq 1 30); do
  dash="$(docker exec "$ID-core" node -e 'fetch("http://127.0.0.1:3000/").then((r) => console.log(r.status), () => console.log("ERR"))' 2>/dev/null)"
  [ -n "$dash" ] && [ "$dash" != "ERR" ] && break; sleep 2
done
if [ -n "$dash" ] && [ "$dash" != "ERR" ] && ! logs_have "$ID-core" "Installing"; then pass "core dashboard serves with no network (no runtime TypeScript install)"; else fail "core dashboard did not serve offline ($dash)"; fi
body="$(docker exec "$ID-core" node -e 'fetch("http://127.0.0.1:4319/api/health").then(async (r) => console.log(r.status, await r.text()), () => console.log("ERR"))')"
if grep -q '^503 .*database_unreachable' <<<"$body"; then pass "core readiness honestly reports database_unreachable (503)"; else fail "core readiness unexpected: $body"; fi
if docker exec "$ID-core" test ! -e /app/ee; then pass "core image has no /app/ee"; else fail "core image has /app/ee"; fi
if docker exec "$ID-core" sh -c 'env | grep -qiE "^AWS_|ECS_|ECR_"'; then fail "core container has AWS/ECS/ECR env"; else pass "core container has no AWS/ECS/ECR env"; fi
if logs_have "$ID-core" "team edition"; then fail "core logs claim the team edition"; else pass "core does not register the team edition"; fi

echo "== core + AUTH_ENABLED=true (fail secure)"
docker run -d --name "$ID-core-auth" --network none \
  -e DATABASE_URL=postgres://arth:arth@127.0.0.1:1/none -e DISABLE_SESSION_WATCHER=1 \
  -e AUTH_ENABLED=true -e ARTH_ADMIN_TOKEN=core-admin "$CORE" >/dev/null
if wait_healthy "$ID-core-auth" /health; then pass "core + AUTH_ENABLED boots (health is open)"; else fail "core + AUTH_ENABLED did not boot"; fi
check "$(status "$ID-core-auth" /api/traces)" "401" "core + AUTH_ENABLED: no token → 401"
check "$(status "$ID-core-auth" /api/traces core-admin)" "401" "core + AUTH_ENABLED: admin token → 401 (no resolver in core)"
if logs_have "$ID-core-auth" "core edition has no auth resolver"; then pass "core warns at boot"; else fail "core boot warning missing"; fi

echo "== core + team keys without the exact AUTH_ENABLED=true (warns, ATTACK-5)"
docker run -d --name "$ID-core-loose" --network none \
  -e DATABASE_URL=postgres://arth:arth@127.0.0.1:1/none -e DISABLE_SESSION_WATCHER=1 \
  -e AUTH_ENABLED=1 -e AUTH_JWT_SECRET=loose "$CORE" >/dev/null
wait_healthy "$ID-core-loose" /health >/dev/null || true
if logs_have "$ID-core-loose" "does NOT authenticate"; then pass "core warns that team keys are ignored"; else fail "core loose-key warning missing"; fi

echo "== core via docker compose (production file, no AWS values)"
COMPOSE_OVERRIDE="$(mktemp)"
cat > "$COMPOSE_OVERRIDE" <<YAML
services:
  db:
    container_name: $ID-compose-db
  app:
    container_name: $ID-compose-app
    image: $CORE
    ports: !override
      - "127.0.0.1::4319"
      - "127.0.0.1::3000"
# The production file joins the EXTERNAL network arth_shared (created once on a
# host that runs arth-memory/arth-router). A CI runner has none, so here it is a
# network this test creates and removes; the app still joins it by the same key
# and aliases, so the compose file itself is exercised unchanged.
networks:
  arth_shared: !override
    name: $ID-shared
YAML
DC=(docker compose -p "$ID-compose" -f "$REPO/docker-compose.production.yml" -f "$COMPOSE_OVERRIDE")
if ! up_out="$(env -u AWS_REGION -u AWS_PROFILE -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_BEARER_TOKEN_BEDROCK \
    "${DC[@]}" up -d 2>&1)"; then
  fail "compose up failed"
  echo "--- docker compose up output ---"; echo "$up_out" | tail -30
  "${DC[@]}" logs 2>&1 | tail -30 || true
fi
EP="$("${DC[@]}" port app 4319 2>/dev/null | tail -1)"
DP="$("${DC[@]}" port app 3000 2>/dev/null | tail -1)"
ok=""
for _ in $(seq 1 60); do curl -fs "http://$EP/api/health" 2>/dev/null | grep -q '"ok":true' && { ok=1; break; }; sleep 2; done
if [ -n "$ok" ]; then pass "core compose run is healthy (no AWS values)"; else fail "core compose run not healthy"; "${DC[@]}" logs app 2>&1 | tail -30; fi
check "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://$EP/v1/traces" -H 'Content-Type: application/json' -d '{"resourceSpans":[{"resource":{"attributes":[]},"scopeSpans":[{"spans":[{"traceId":"00000000000000000000000000000003","spanId":"0000000000000003","name":"smoke","startTimeUnixNano":"1","endTimeUnixNano":"2","attributes":[]}]}]}]}')" "202" "core compose: OTLP ingest → 202"
check "$(curl -s -o /dev/null -w '%{http_code}' "http://$EP/api/traces")" "200" "core compose: trace query → 200"
for _ in $(seq 1 30); do [ "$(curl -s -o /dev/null -w '%{http_code}' "http://$DP/")" = "200" ] && break; sleep 2; done
check "$(curl -s -o /dev/null -w '%{http_code}' "http://$DP/")" "200" "core compose: dashboard → 200"
# The real route: a local run on core without the SDK → 424 with the one install command (ATTACK-6).
"${DC[@]}" exec -T db psql -U arth -d arth_engine -qc \
  "INSERT INTO projects (id, name, path, config, created_at, updated_at) VALUES ('smoke_proj', 'smoke', '/tmp', '{}', now()::text, now()::text) ON CONFLICT DO NOTHING" >/dev/null 2>&1 || true
run_resp="$(curl -s -w '\n%{http_code}' -X POST "http://$DP/api/projects/smoke_proj/runs" -H 'Content-Type: application/json' -H 'Idempotency-Key: smoke-sdk' -d '{"goal":"smoke"}')"
run_code="$(tail -1 <<<"$run_resp")"; run_body="$(sed '$d' <<<"$run_resp")"
if [ "$run_code" = "424" ] && grep -q '"code":"claude_agent_sdk_missing"' <<<"$run_body" && grep -q 'docker exec arthai-intelligence arth-install-agent-sdk' <<<"$run_body"; then
  pass "core compose: starting a local run without the SDK → 424 with the install command"
else
  fail "core compose: local run without the SDK gave $run_code: $(head -c 300 <<<"$run_body")"
fi
rows="$("${DC[@]}" exec -T db psql -U arth -d arth_engine -tAc "SELECT count(*) FROM runs WHERE project_id = 'smoke_proj'" 2>/dev/null | tr -d '[:space:]')"
check "$rows" "0" "core compose: the refused run left no run row"

echo "== core: the Claude Agent SDK is optional (not in the image; one install command)"
docker volume create "$ID-agent-sdk" >/dev/null
sdk_run() { docker run --rm -v "$ID-agent-sdk:/opt/arth/agent-sdk" -e DATABASE_URL=postgres://arth:arth@127.0.0.1:1/none --entrypoint "$@"; }
check "$(sdk_run node "$CORE" --input-type=module -e "$SDK_PROBE" 2>/dev/null | tail -1)" "false" "core: the engine reports the Claude Agent SDK missing"
if docker run --rm --entrypoint sh "$CORE" -c 'ls -d /app/node_modules/.pnpm/@anthropic-ai+claude-agent-sdk* 2>/dev/null' | grep -q .; then
  fail "core image contains the Claude Agent SDK"
else
  pass "core image contains no Claude Agent SDK"
fi
if install_out="$(sdk_run arth-install-agent-sdk "$CORE" 2>&1)"; then
  pass "arth-install-agent-sdk installs it from the npm registry into the volume"
else
  fail "arth-install-agent-sdk failed"; echo "$install_out" | tail -20
fi
check "$(sdk_run node "$CORE" --input-type=module -e "$SDK_PROBE" 2>/dev/null | tail -1)" "true" "core: a NEW container on the volume loads the SDK (local runs can start)"
fi

if [ "$TEAM" != "-" ]; then
# ── TEAM: authenticated, team edition ────────────────────────────────────────
echo "== team: $TEAM"
docker network create "$NET" >/dev/null
docker run -d --name "$ID-pg" --network "$NET" \
  -e POSTGRES_USER=arth -e POSTGRES_PASSWORD=arth -e POSTGRES_DB=arth_engine "$PG_IMAGE" >/dev/null
for _ in $(seq 1 30); do docker exec "$ID-pg" pg_isready -U arth >/dev/null 2>&1 && break; sleep 1; done
docker run -d --name "$ID-team" --network "$NET" \
  -e DATABASE_URL="postgres://arth:arth@$ID-pg:5432/arth_engine" -e DISABLE_SESSION_WATCHER=1 \
  -e AUTH_ENABLED=true -e AUTH_JWT_SECRET="$SECRET" -e DEPLOYMENT=cloud "$TEAM" >/dev/null
if wait_healthy "$ID-team"; then pass "team (AUTH_ENABLED + JWT + DEPLOYMENT=cloud) is healthy"; else fail "team is not healthy"; fi
if logs_have "$ID-team" "(team edition)"; then pass "team registers the team edition"; else fail "team edition line missing"; fi
check "$(status "$ID-team" /api/traces)" "401" "team: no token → 401"
check "$(status "$ID-team" /api/traces not-a-token)" "401" "team: bad token → 401"
check "$(status "$ID-team" /api/traces "$(mint_jwt reader)")" "200" "team: reader JWT → 200"
check "$(docker exec "$ID-team" node --input-type=module -e "$SDK_PROBE" 2>/dev/null | tail -1)" "true" "team: the Claude Agent SDK is included"
for t in constructor toString __proto__ hasOwnProperty; do  # red team ATTACK-1
  check "$(status "$ID-team" /api/traces "$t")" "401" "team: prototype-key token '$t' → 401"
done

echo "== team: DEPLOYMENT=cloud without AUTH_ENABLED refuses to boot"
docker run -d --name "$ID-team-posture" --network "$NET" \
  -e DATABASE_URL="postgres://arth:arth@$ID-pg:5432/arth_engine" -e DISABLE_SESSION_WATCHER=1 \
  -e DEPLOYMENT=cloud "$TEAM" >/dev/null
# The ENGINE refuses; the container itself keeps running on the dashboard because
# BusyBox `wait -n` waits for every job (pre-existing; the Phase 4a entrypoint
# rewrite, A4.2, fixes it). So assert the engine: refusal logged, never healthy.
for _ in $(seq 1 30); do logs_have "$ID-team-posture" "refusing to boot" && break; sleep 2; done
if logs_have "$ID-team-posture" "refusing to boot"; then pass "posture refusal logged"; else fail "posture refusal not logged"; fi
if docker exec "$ID-team-posture" wget -qO- http://127.0.0.1:4319/api/health >/dev/null 2>&1; then fail "engine is serving despite the posture refusal"; else pass "engine is not serving (posture guard)"; fi

echo "== team: half-installed (team entry missing) → exit 78"
docker run -d --name "$ID-team-half" --network none --entrypoint sh "$TEAM" \
  -c 'rm -f /app/ee/packages/cloud/dist/team-entry.js && exec /app/docker-entrypoint.sh' >/dev/null
check "$(exit_code "$ID-team-half")" "78" "half-installed team image exits 78"
if logs_have "$ID-team-half" "team edition files are incomplete: team entry missing"; then pass "half-installed message"; else fail "half-installed message missing"; fi
fi

if [ "$fails" -gt 0 ]; then
  echo "smoke-editions: $fails check(s) failed" >&2
  exit 1
fi
echo "smoke-editions: all checks passed"
