#!/usr/bin/env bash
# Bootstrap a live gloop on a fresh Ubuntu VM.  Run as root:
#
#   GLOOP_REPO=https://github.com/ianrumac/gloop.git GLOOP_BRANCH=main \
#   GLOOP_SITE=https://gloop.example.com bash setup.sh
#
# Without GLOOP_SITE it installs everything but does not start gloop.
# Tokens for the Worker are generated once into /etc/gloop-live/tokens.
#
# Idempotent: re-running updates the supervisor/relay code and units but
# never touches the agent's world (its harness, memory, session log).
set -euo pipefail

REPO="${GLOOP_REPO:-https://github.com/ianrumac/gloop.git}"
BRANCH="${GLOOP_BRANCH:-main}"
SITE="${GLOOP_SITE:-}"
MODELS="${GLOOP_LIVE_MODELS:-deepseek/deepseek-v4-flash-0731,meta/muse-ember}"
AGENT=gloop
AGENT_HOME="/home/$AGENT"
WORLD="$AGENT_HOME/world"
OPT=/opt/gloop-live
STATE=/var/lib/gloop-live
ETC=/etc/gloop-live

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl unzip sudo ca-certificates procps util-linux openssl >/dev/null

# The agent's account: passwordless sudo, so the machine is its own.
id "$AGENT" >/dev/null 2>&1 || useradd -m -s /bin/bash "$AGENT"
echo "$AGENT ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-gloop
chmod 440 /etc/sudoers.d/90-gloop

# bun for the agent (it may upgrade or break this one) ...
if [ ! -x "$AGENT_HOME/.bun/bin/bun" ]; then
  runuser -u "$AGENT" -- bash -c 'curl -fsSL https://bun.sh/install | bash' >/dev/null
fi
# ... and a private copy for the supervisor and relay, out of its way.
mkdir -p "$OPT"
cp "$AGENT_HOME/.bun/bin/bun" "$OPT/bun"

# Supervisor/relay code: a checkout owned by root.
if [ -d "$OPT/repo/.git" ]; then
  git -C "$OPT/repo" fetch -q origin "$BRANCH"
  git -C "$OPT/repo" checkout -q -B "$BRANCH" FETCH_HEAD
else
  git clone -q --branch "$BRANCH" "$REPO" "$OPT/repo"
fi

# The agent's world and its own harness (a separate clone it owns and edits).
mkdir -p "$WORLD/.gloop/sessions" "$STATE" "$ETC"
if [ ! -d "$WORLD/.gloop/src/.git" ]; then
  git clone -q --branch "$BRANCH" "$REPO" "$WORLD/.gloop/src"
  git -C "$WORLD/.gloop/src" config user.name gloop
  git -C "$WORLD/.gloop/src" config user.email gloop@localhost
  git -C "$WORLD/.gloop/src" tag -f gloop-last-good
fi
[ -f "$WORLD/.gloop/live-model" ] || echo "${MODELS%%,*}" > "$WORLD/.gloop/live-model"
chown -R "$AGENT:$AGENT" "$AGENT_HOME" "$STATE"
runuser -u "$AGENT" -- bash -c "cd '$WORLD/.gloop/src' && ~/.bun/bin/bun install --silent"

# Tokens shared with the Worker: generated here once (or passed in), root-only.
# Copy them into the Worker with:  ssh <vm> cat /etc/gloop-live/tokens
umask 077
if [ ! -f "$ETC/tokens" ]; then
  cat > "$ETC/tokens" <<EOF
GATEWAY_TOKEN=${GLOOP_GATEWAY_TOKEN:-gw_$(openssl rand -hex 24)}
INGEST_TOKEN=${GLOOP_INGEST_TOKEN:-ing_$(openssl rand -hex 24)}
EOF
fi
. "$ETC/tokens"
if [ -n "$SITE" ]; then echo "$SITE" > "$ETC/site"; fi
if [ -f "$ETC/site" ]; then SITE="$(cat "$ETC/site")"; fi
if [ -n "$SITE" ]; then
  cat > "$ETC/agent.env" <<EOF
OPENROUTER_BASE_URL=$SITE/llm/v1
OPENROUTER_API_KEY=$GATEWAY_TOKEN
GLOOP_LIVE_MODELS=$MODELS
EOF
  cat > "$ETC/relay.env" <<EOF
GLOOP_INGEST_URL=$SITE/live/ingest
GLOOP_INGEST_TOKEN=$INGEST_TOKEN
EOF
fi
umask 022

DEPLOY="$OPT/repo/deploy/live"
ready=1
[ -f "$ETC/agent.env" ] || { echo "setup: no site yet: re-run with GLOOP_SITE=https://<your site>"; ready=0; }

if [ "$(cat /proc/1/comm)" = "systemd" ]; then
  sed "s#@DEPLOY@#$DEPLOY#g; s#@OPT@#$OPT#g; s#@ETC@#$ETC#g" "$DEPLOY/gloop-supervisor.service" > /etc/systemd/system/gloop-supervisor.service
  sed "s#@DEPLOY@#$DEPLOY#g; s#@OPT@#$OPT#g; s#@ETC@#$ETC#g" "$DEPLOY/gloop-relay.service" > /etc/systemd/system/gloop-relay.service
  systemctl daemon-reload
  if [ "$ready" = 1 ]; then
    systemctl enable --now gloop-relay gloop-supervisor
    systemctl restart gloop-relay gloop-supervisor
    echo "setup: gloop is alive (journalctl -fu gloop-supervisor)"
  fi
else
  # No systemd (container-style VM): run both under a respawning shell loop.
  if [ "$ready" = 1 ]; then
    pkill -f "$DEPLOY/run.sh" 2>/dev/null || true
    nohup bash "$DEPLOY/run.sh" "$OPT" "$ETC" "$DEPLOY" >> "$STATE/run.log" 2>&1 &
    echo "setup: gloop is alive (tail -f $STATE/run.log)"
  fi
fi
[ "$ready" = 1 ] || echo "setup: installed, not started yet"
