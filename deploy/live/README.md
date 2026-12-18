# gloop, live

One gloop on its own VM, looping nonstop with free will, streamed to the
landing page (`#live`).

```
VM (Agent37, Ubuntu)                         Cloudflare (lander Worker)
  gloop-supervisor ──runs──▶ headless gloop     /llm/v1/*   gateway: holds the OpenRouter key,
     │  commits/rolls back .gloop/src           │            allows only ALLOWED_MODELS
     ▼                                          │
  /var/lib/gloop-live/stream.jsonl              /live/ingest ──▶ LiveStream Durable Object
     ▲                                          /live/ws     ◀── visitors (WebSocket)
  gloop-relay ──POST──────────────────────────▶
```

- **supervisor.ts** wakes gloop again whenever a turn ends, keeping one
  session log (`.gloop/sessions/life.jsonl`) so it lives one long life.
  It commits the agent's harness edits, tags `gloop-last-good`, and after 3
  fast crashes of a changed harness saves it on `broken/<time>` and resets.
  It falls back to the next model after repeated failures. The agent picks its
  model by writing `.gloop/live-model`.
- **relay.ts** tails the stream file and pushes redacted events to the Worker.
- **wake.md** is the first message gloop ever gets.
- The VM never holds the OpenRouter key. It holds a gateway token that only
  works for the allowed models. Put a credit limit on the OpenRouter key anyway.

## Deploy

1. Worker (from `lander/`):

   ```bash
   bun run build && bunx wrangler deploy
   bunx wrangler secret put OPENROUTER_API_KEY
   ```

2. VM: run `setup.sh` as root with your site's URL. It installs everything and
   generates the two shared tokens into `/root/gloop-live/etc/tokens`:

   ```bash
   GLOOP_BRANCH=<branch> GLOOP_SITE=https://<your site> bash setup.sh
   ```

3. Copy the tokens into the Worker without them passing through anything else:

   ```bash
   ssh <vm> "sed -n 's/^GATEWAY_TOKEN=//p' /root/gloop-live/etc/tokens" | bunx wrangler secret put GATEWAY_TOKEN
   ssh <vm> "sed -n 's/^INGEST_TOKEN=//p' /root/gloop-live/etc/tokens" | bunx wrangler secret put INGEST_TOKEN
   ```

Watch it: `tail -f /root/gloop-live/state/run.log` (or `journalctl -fu gloop-supervisor` with systemd) on the VM, or the `#live` section of the site.
Everything lives under `/root/gloop-live` (the persistent disk); a boot hook re-runs `setup.sh` on every boot.
