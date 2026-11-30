#!/bin/sh
set -e

echo "[arth] Starting Arth Intelligence..."

# Edition = what the IMAGE contains, never an env var (ee-seams D2, B-2): the
# team image has /app/ee, the core image does not. A team image whose entry is
# missing is half-installed: refuse (exit 78) instead of booting as core.
if [ -d /app/ee ]; then
  ENGINE_ENTRY=/app/ee/packages/cloud/dist/team-entry.js
  if [ ! -f "$ENGINE_ENTRY" ]; then
    echo "error: team edition files are incomplete: team entry missing. Reinstall the team image, or use the core image to run without team features." >&2
    exit 78
  fi
else
  ENGINE_ENTRY=/app/packages/engine/dist/server-main.js
fi

# Run Drizzle migrations/push
echo "[arth] Running database migrations..."
cd /app/packages/engine
npx drizzle-kit push --force 2>&1 || echo "[arth] WARNING: migration failed, continuing..."
cd /app

# Start engine in background
# Same resolution as the engine (ENGINE_HOST || "127.0.0.1"): `:-` treats an
# empty ENGINE_HOST as unset. The engine then logs the address it actually bound.
echo "[arth] Starting engine, bind ${ENGINE_HOST:-127.0.0.1}:${ENGINE_PORT:-4319}..."
node "$ENGINE_ENTRY" &
ENGINE_PID=$!

# Start dashboard in foreground. 0.0.0.0 is the IN-CONTAINER bind (Docker's port
# forward and the arth_shared network need it); host exposure is controlled by
# the compose port mapping, which is 127.0.0.1-scoped in every shipped file.
echo "[arth] Starting dashboard on 0.0.0.0:3000 (in-container)..."
cd /app/packages/dashboard
npx next start -H 0.0.0.0 --port 3000 &
DASHBOARD_PID=$!

# Wait for either process to exit
wait -n $ENGINE_PID $DASHBOARD_PID

# If one dies, kill the other
echo "[arth] Process exited, shutting down..."
kill $ENGINE_PID $DASHBOARD_PID 2>/dev/null || true
wait
