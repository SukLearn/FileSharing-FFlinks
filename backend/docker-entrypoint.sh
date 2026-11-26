#!/bin/sh
# FFlinks backend entrypoint: optional secret files, migrations, then the app.
set -eu

# Allow DATABASE_URL to be provided as a Docker secret file.
if [ -n "${DATABASE_URL_FILE:-}" ] && [ -z "${DATABASE_URL:-}" ]; then
  DATABASE_URL="$(cat "$DATABASE_URL_FILE")"
  export DATABASE_URL
fi

if [ "${RUN_MIGRATIONS:-true}" = "true" ]; then
  echo "[entrypoint] applying database migrations"
  node node_modules/prisma/build/index.js migrate deploy
fi

exec "$@"
