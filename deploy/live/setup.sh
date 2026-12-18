#!/usr/bin/env bash
# Bootstrap (or re-boot) a live gloop on an Ubuntu VM.  Run as root:
#
#   GLOOP_BRANCH=main GLOOP_SITE=https://gloop.example.com bash setup.sh
#
# Everything gloop owns lives under $GLOOP_PERSIST (default /root/gloop-live,
# the persistent disk on Agent37), so an OS reset loses nothing: the boot
# hook this script installs re-runs it on every boot, which recreates the
# user and restarts the supervisor and relay.
#
# Without GLOOP_SITE (first run, or ever) it installs everything but does
# not start gloop.  The tokens the Worker needs are generated once into
# $GLOOP_PERSIST/etc/tokens.  Idempotent; never touches the agent's world.
set -euo pipefail

REPO="${GLOOP_REPO:-https://github.com/ianrumac/gloop.git}"
PERSIST="${GLOOP_PERSIST:-/root/gloop-live}"
ETC="$PERSIST/etc"
mkdir -p "$ETC"
chmod 700 "$ETC"
# Branch and site are remembered, so the boot hook can re-run us bare.
if [ -n "${GLOOP_BRANCH:-}" ]; then echo "$GLOOP_BRANCH" > "$ETC/branch"; fi
BRANCH="$(cat "$ETC/branch" 2>/dev/null || echo main)"
if [ -n "${GLOOP_SITE:-}" ]; then echo "${GLOOP_SITE%/}" > "$ETC/site"; fi
SITE="$(cat "$ETC/site" 2>/dev/null || true)"
MODELS="${GLOOP_LIVE_MODELS:-deepseek/deepseek-v4-flash-0731,meta/muse-ember}"

AGENT=gloop
AGENT_UID=1500
AGENT_HOME="$PERSIST/home"
WORLD="$AGENT_HOME/world"
OPT="$PERSIST/opt"
STATE="$PERSIST/state"
DEPLOY="$OPT/repo/deploy/live"

log() { echo "setup: $*"; }

# --- OS layer (reset by updates; rebuilt here each boot) --------------------
missing=""
for c in git curl unzip sudo openssl pkill runuser setsid; do command -v "$c" >/dev/null || missing=1; done
if [ -n "$missing" ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq git curl unzip sudo ca-certificates procps util-linux openssl >/dev/null
fi
mkdir -p "$AGENT_HOME" "$OPT" "$STATE"
chmod 711 "$(dirname "$PERSIST")"
chmod 755 "$PERSIST"
id "$AGENT" >/dev/null 2>&1 || useradd -u "$AGENT_UID" -d "$AGENT_HOME" -M -s /bin/bash "$AGENT"
echo "$AGENT ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-gloop
chmod 440 /etc/sudoers.d/90-gloop

# --- bun: one for the agent (it may break it), a private one for us ---------
if [ ! -x "$AGENT_HOME/.bun/bin/bun" ]; then
  chown "$AGENT:$AGENT" "$AGENT_HOME"
  runuser -u "$AGENT" -- env HOME="$AGENT_HOME" bash -c 'curl -fsSL https://bun.sh/install | bash' >/dev/null
fi
[ -x "$OPT/bun" ] || cp "$AGENT_HOME/.bun/bin/bun" "$OPT/bun"

# --- supervisor/relay code (root-owned checkout) ----------------------------
if [ -d "$OPT/repo/.git" ]; then
  if git -C "$OPT/repo" fetch -q origin "$BRANCH"; then
    git -C "$OPT/repo" checkout -q -B "$BRANCH" FETCH_HEAD
  else
    log "fetch failed, keeping the current supervisor code"
  fi
else
  git clone -q --branch "$BRANCH" "$REPO" "$OPT/repo"
fi

# --- the agent's world and its own harness ----------------------------------
mkdir -p "$WORLD/.gloop/sessions"
if [ ! -d "$WORLD/.gloop/src/.git" ]; then
  # The agent's harness: the gloop source with no git history and without
  # this deployment (deploy/, lander/, CI), as a fresh repo of its own.
  TMP="$(mktemp -d)"
  git clone -q --depth 1 --branch "$BRANCH" "$REPO" "$TMP/src"
  rm -rf "$TMP/src/.git" "$TMP/src/deploy" "$TMP/src/lander" "$TMP/src/.github"
  mv "$TMP/src" "$WORLD/.gloop/src"
  rm -rf "$TMP"
  git -C "$WORLD/.gloop/src" init -q -b main
  git -C "$WORLD/.gloop/src" config user.name gloop
  git -C "$WORLD/.gloop/src" config user.email gloop@localhost
  git -C "$WORLD/.gloop/src" add -A
  git -C "$WORLD/.gloop/src" commit -q -m "gloop"
  git -C "$WORLD/.gloop/src" tag -f gloop-last-good
fi
[ -f "$WORLD/.gloop/live-model" ] || echo "${MODELS%%,*}" > "$WORLD/.gloop/live-model"
# A standing mission ($ETC/mission.md) opens a new world's system prompt.
if [ -f "$ETC/mission.md" ] && [ ! -f "$WORLD/.gloop/MISSION.md" ]; then
  cp "$ETC/mission.md" "$WORLD/.gloop/MISSION.md"
fi
chown -R "$AGENT:$AGENT" "$AGENT_HOME" "$STATE"
if [ ! -d "$WORLD/.gloop/src/node_modules" ]; then
  runuser -u "$AGENT" -- env HOME="$AGENT_HOME" bash -c "cd '$WORLD/.gloop/src' && ~/.bun/bin/bun install --silent"
fi

# --- tokens and env files (root-only) ---------------------------------------
umask 077
if [ ! -f "$ETC/tokens" ]; then
  cat > "$ETC/tokens" <<EOF
GATEWAY_TOKEN=${GLOOP_GATEWAY_TOKEN:-gw_$(openssl rand -hex 24)}
INGEST_TOKEN=${GLOOP_INGEST_TOKEN:-ing_$(openssl rand -hex 24)}
EOF
fi
# shellcheck disable=SC1091
. "$ETC/tokens"
if [ -n "$SITE" ]; then
  cat > "$ETC/agent.env" <<EOF
OPENROUTER_BASE_URL=$SITE/llm/v1
OPENROUTER_API_KEY=$GATEWAY_TOKEN
GLOOP_LIVE_MODELS=$MODELS
GLOOP_USER=$AGENT
GLOOP_USER_HOME=$AGENT_HOME
GLOOP_STREAM_FILE=$STATE/stream.jsonl
GLOOP_RELAY_OFFSET=$STATE/relay.offset
EOF
  cat > "$ETC/relay.env" <<EOF
GLOOP_INGEST_URL=$SITE/live/ingest
GLOOP_INGEST_TOKEN=$INGEST_TOKEN
EOF
fi
umask 022

# --- boot hook: re-run this script on every boot ----------------------------
HOOK_DIR="$(dirname "$PERSIST")/.agent37/hooks"
mkdir -p "$HOOK_DIR"
touch "$HOOK_DIR/post-restart.sh"
LINE="bash $DEPLOY/setup.sh >> $STATE/boot.log 2>&1"
grep -qF "$LINE" "$HOOK_DIR/post-restart.sh" || echo "$LINE" >> "$HOOK_DIR/post-restart.sh"

# --- start ------------------------------------------------------------------
if [ ! -f "$ETC/agent.env" ]; then
  log "installed; not started (no site yet: re-run with GLOOP_SITE=https://<your site>)"
  exit 0
fi
if [ "$(cat /proc/1/comm)" = "systemd" ]; then
  for unit in gloop-supervisor gloop-relay; do
    sed "s#@DEPLOY@#$DEPLOY#g; s#@OPT@#$OPT#g; s#@ETC@#$ETC#g" "$DEPLOY/$unit.service" > "/etc/systemd/system/$unit.service"
  done
  systemctl daemon-reload
  systemctl enable -q gloop-relay gloop-supervisor
  systemctl restart gloop-relay gloop-supervisor
  log "gloop is alive (journalctl -fu gloop-supervisor)"
else
  # No systemd: a detached loop that keeps both running.
  pkill -f "$DEPLOY/run.sh" 2>/dev/null || true
  pkill -f "$DEPLOY/supervisor.ts" 2>/dev/null || true
  pkill -f "$DEPLOY/relay.ts" 2>/dev/null || true
  setsid nohup bash "$DEPLOY/run.sh" "$OPT" "$ETC" "$DEPLOY" >> "$STATE/run.log" 2>&1 < /dev/null &
  log "gloop is alive (tail -f $STATE/run.log)"
fi
