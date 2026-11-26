#!/bin/sh
# Prepares production secrets and the storage directory on the
# docker-services LXC. Run once, as root, from the repository root.
#
#   sudo ./scripts/prod-init-secrets.sh "postgresql://fflinks:PASSWORD@10.10.20.111:5432/fflinks?schema=public"
#
# Existing files are never overwritten (losing the encryption key makes every
# stored file unreadable).
set -eu

DB_URL="${1:-}"
SECRETS_DIR="./secrets"
STORAGE_DIR="${FFLINKS_STORAGE_DIR:-/srv/fflinks/storage}"
APP_UID=1000

umask 077
mkdir -p "$SECRETS_DIR"

new_key() { head -c 32 /dev/urandom | base64 | tr -d '\n'; }

if [ ! -f "$SECRETS_DIR/encryption_keys" ]; then
  printf '1:%s' "$(new_key)" > "$SECRETS_DIR/encryption_keys"
  echo "created $SECRETS_DIR/encryption_keys  <-- BACK THIS UP OFFLINE NOW"
else
  echo "kept existing $SECRETS_DIR/encryption_keys"
fi

if [ ! -f "$SECRETS_DIR/app_secret" ]; then
  new_key > "$SECRETS_DIR/app_secret"
  echo "created $SECRETS_DIR/app_secret"
else
  echo "kept existing $SECRETS_DIR/app_secret"
fi

if [ ! -f "$SECRETS_DIR/database_url" ]; then
  if [ -z "$DB_URL" ]; then
    echo "error: pass the PostgreSQL connection URL as the first argument" >&2
    exit 1
  fi
  printf '%s' "$DB_URL" > "$SECRETS_DIR/database_url"
  echo "created $SECRETS_DIR/database_url"
else
  echo "kept existing $SECRETS_DIR/database_url"
fi

# Compose (non-swarm) bind-mounts secret files with host ownership:
# the backend runs as uid 1000 and must be able to read them.
chown "$APP_UID:$APP_UID" "$SECRETS_DIR"/*
chmod 400 "$SECRETS_DIR"/*
chmod 700 "$SECRETS_DIR"

mkdir -p "$STORAGE_DIR"
chown "$APP_UID:$APP_UID" "$STORAGE_DIR"
chmod 700 "$STORAGE_DIR"
echo "storage directory: $STORAGE_DIR (owner $APP_UID, mode 700)"
