#!/usr/bin/env bash
# Fallback for machines without systemd: keep the relay and supervisor
# running, restarting either if it dies.  Usage: run.sh <opt> <etc> <deploy>
OPT="$1"; ETC="$2"; DEPLOY="$3"
keep() {
  while true; do
    ( set -a; for f in "$@"; do . "$f"; done; set +a; exec "$OPT/bun" "$DEPLOY/$NAME.ts" )
    echo "$(date -Is) $NAME exited $?, restarting in 5s"
    sleep 5
  done
}
NAME=relay keep "$ETC/agent.env" "$ETC/relay.env" &
NAME=supervisor keep "$ETC/agent.env" &
wait
