import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

interface LiveEvent {
  id: number;
  ts: number;
  type: string;
  text: string;
  name?: string;
  ok?: boolean;
}

type Status = 'connecting' | 'live' | 'quiet' | 'offline';

const MAX_EVENTS = 600;
/** The full-log page keeps far more in memory. */
const MAX_EVENTS_FULL = 50_000;
const HISTORY_PAGE = 500;
/** No event for this long while connected: gloop is thinking (or stuck). */
const QUIET_MS = 3 * 60 * 1000;

function streamUrl(): string {
  const override = import.meta.env.VITE_LIVE_URL as string | undefined;
  if (override) return override;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/live/ws`;
}

/** HTTP URL for a /live/* path, on the same host as the stream. */
function apiUrl(path: string): string {
  const u = new URL(streamUrl());
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  u.pathname = path;
  return u.toString();
}

/** Merge two id-sorted event lists, dropping duplicates. */
function merge(a: LiveEvent[], b: LiveEvent[]): LiveEvent[] {
  if (!a.length) return b;
  if (!b.length) return a;
  const byId = new Map<number, LiveEvent>();
  for (const e of a) byId.set(e.id, e);
  for (const e of b) byId.set(e.id, e);
  return [...byId.values()].sort((x, y) => x.id - y.id);
}

function time(ts: number): string {
  return new Date(ts).toISOString().slice(11, 19);
}

const CLIP_CHARS = 500;

interface Clipped {
  text: string;
  /** Lines hidden by the line limit. */
  hiddenLines: number;
  /** Whether characters were cut by the length limit. */
  cut: boolean;
}

function clipParts(text: string, lines: number): Clipped {
  const all = text.split('\n');
  let out = all.length <= lines ? text : all.slice(0, lines).join('\n');
  const cut = out.length > CLIP_CHARS;
  if (cut) out = out.slice(0, CLIP_CHARS).trimEnd();
  return { text: out, hiddenLines: Math.max(0, all.length - lines), cut };
}

/**
 * A preview of `text` cut to `lines` lines; the "… N more lines" marker
 * expands it in place (or calls `onExpand`, for a parent that opens a
 * whole tool call), and "show less" folds it back.
 */
function More({ text, lines, onExpand }: { text: string; lines: number; onExpand?: () => void }) {
  const [open, setOpen] = useState(false);
  const c = clipParts(text, lines);
  const clipped = c.cut || c.hiddenLines > 0;
  const toggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!open && onExpand) onExpand();
    else setOpen((o) => !o);
  };
  const marker = 'text-[#8f8f8c] underline decoration-dotted cursor-pointer hover:text-[#F4F4F0]';
  if (!clipped) return <>{text}</>;
  if (open) {
    return (
      <>
        {text}
        {'\n'}
        <span role="button" onClick={toggle} className={marker}>show less</span>
      </>
    );
  }
  return (
    <>
      {c.text}
      {c.cut && '…'}
      {'\n'}
      <span role="button" onClick={toggle} className={marker} title="Expand">
        {c.hiddenLines ? `… ${c.hiddenLines} more line${c.hiddenLines === 1 ? '' : 's'}` : '… more'}
      </span>
    </>
  );
}

/** Reasoning: a short preview, the rest on click. */
function Thinking({ ev, stamp }: { ev: LiveEvent; stamp?: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const preview = ev.text.length > 220 ? ev.text.slice(0, 220).trimEnd() + '…' : ev.text;
  const long = preview !== ev.text || ev.text.split('\n').length > 2;
  return (
    <div
      onClick={() => long && setOpen((o) => !o)}
      className={`text-[#6f6f6f] italic whitespace-pre-wrap ${long ? 'cursor-pointer hover:text-[#8f8f8c]' : ''}`}
      title={long ? (open ? 'Collapse' : 'Expand') : undefined}
    >
      {stamp}∴ {open ? ev.text : <More text={ev.text} lines={2} onExpand={() => setOpen(true)} />}
    </div>
  );
}

function Line({ ev }: { ev: LiveEvent }) {
  const stamp = <span className="text-[#555] select-none mr-3">{time(ev.ts)}</span>;
  switch (ev.type) {
    case 'assistant':
      return <div className="text-[#F4F4F0] whitespace-pre-wrap">{stamp}{ev.text}</div>;
    case 'tool_start':
      return (
        <div className="whitespace-pre-wrap">
          {stamp}<span className="text-accent font-bold">▸ {ev.name ?? 'tool'}</span>{' '}
          <span className="text-[#bbbbbb]"><More text={ev.text} lines={8} /></span>
        </div>
      );
    case 'thinking':
      return <Thinking ev={ev} stamp={stamp} />;
    case 'wake':
      return (
        <div className="text-[#8f8f8c] whitespace-pre-wrap border-y border-[#F4F4F0]/10 py-1 my-2">
          {stamp}☼ <More text={ev.text} lines={3} />
        </div>
      );
    case 'tools':
      return <div className="text-bauhaus-yellow whitespace-pre-wrap">{stamp}⚙ tools now: {ev.text}</div>;
    case 'tool_error':
      return <div className="text-bauhaus-red whitespace-pre-wrap pl-[5.5rem]">✖ {ev.text}</div>;
    case 'tool_output':
    case 'tool_done':
      return (
        <div className={`whitespace-pre-wrap pl-[5.5rem] ${ev.ok === false ? 'text-bauhaus-red' : 'text-[#777]'}`}>
          {ev.text ? <More text={ev.text} lines={6} /> : ev.ok === false ? 'error' : 'ok'}
        </div>
      );
    case 'error':
    case 'retry':
    case 'sup_crash':
    case 'sup_timeout':
      return <div className="text-bauhaus-red whitespace-pre-wrap">{stamp}✖ {ev.text}</div>;
    case 'sup_revert':
    case 'sup_rotate':
    case 'sup_reboot':
    case 'reboot':
    case 'sup_commit':
      return (
        <div className="text-bauhaus-yellow whitespace-pre-wrap border-l-2 border-bauhaus-yellow pl-2 my-1">
          {stamp}{ev.type === 'sup_commit' ? '⟳ evolved: ' : ev.type === 'sup_revert' ? '☠ ' : '↻ '}{ev.text}
        </div>
      );
    case 'remember':
    case 'forget':
      return <div className="text-[#8fb3ff] whitespace-pre-wrap">{stamp}{ev.type === 'remember' ? '+ memory: ' : '− memory: '}{ev.text}</div>;
    case 'sup_limit':
      return <div className="text-[#555] whitespace-pre-wrap">{stamp}⋯ {ev.text}</div>;
    case 'sup_sleep':
      return <div className="text-[#555] whitespace-pre-wrap">{stamp}☾ {ev.text}</div>;
    case 'usage':
    case 'start':
    case 'complete':
    case 'sup_wake':
    case 'sup_boot':
      return <div className="text-[#555] whitespace-pre-wrap">{stamp}{ev.type === 'complete' ? '— turn done —' : ev.text}</div>;
    default:
      return <div className="text-[#666] whitespace-pre-wrap">{stamp}[{ev.type}] <More text={ev.text} lines={4} /></div>;
  }
}

const TOOLISH = new Set(['tool_start', 'tool_output', 'tool_done', 'tool_error']);

/** One tool call: what it ran, why (thinking just before it), and what came back. */
interface Call {
  key: number;
  start?: LiveEvent;
  thinking: LiveEvent[];
  outputs: LiveEvent[];
  failed: boolean;
}

type Item = { kind: 'event'; ev: LiveEvent } | { kind: 'calls'; key: number; calls: Call[] };

/**
 * Group runs of tool calls.  A run continues through thinking that leads
 * into another tool call, so a model working step by step still reads as
 * one batch; anything it says out loud ends the batch.
 */
function buildItems(events: LiveEvent[]): Item[] {
  const items: Item[] = [];
  let run: Call[] = [];
  let pendingThinking: LiveEvent[] = [];
  const flush = () => {
    if (run.length) items.push({ kind: 'calls', key: run[0]!.key, calls: run });
    run = [];
  };
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type === 'thinking') {
      let j = i + 1;
      while (j < events.length && events[j]!.type === 'thinking') j++;
      if (j < events.length && TOOLISH.has(events[j]!.type)) {
        pendingThinking.push(ev);
        continue;
      }
    }
    if (!TOOLISH.has(ev.type)) {
      flush();
      for (const t of pendingThinking) items.push({ kind: 'event', ev: t });
      pendingThinking = [];
      items.push({ kind: 'event', ev });
      continue;
    }
    if (ev.type === 'tool_start') {
      if (!run.length) for (const t of pendingThinking) items.push({ kind: 'event', ev: t });
      run.push({ key: ev.id, start: ev, thinking: run.length ? pendingThinking : [], outputs: [], failed: false });
      pendingThinking = [];
      continue;
    }
    let call = run[run.length - 1];
    if (!call) {
      call = { key: ev.id, thinking: [], outputs: [], failed: false };
      run.push(call);
    }
    if (ev.type === 'tool_error' || ev.ok === false) call.failed = true;
    if (ev.type !== 'tool_error') call.outputs.push(ev);
  }
  flush();
  for (const t of pendingThinking) items.push({ kind: 'event', ev: t });
  return items;
}

function firstLine(text: string, max = 90): string {
  const line = text.split('\n')[0] ?? '';
  return line.length > max ? line.slice(0, max) + '…' : line;
}

function ToolCall({ call, compact }: { call: Call; compact: boolean }) {
  const [open, setOpen] = useState(false);
  const ev = call.start;
  const name = ev?.name ?? 'tool';
  const args = ev?.text ?? '';
  const output = call.outputs.map((o) => o.text).filter(Boolean).join('\n');
  const showBody = compact ? open : true;
  return (
    <div className="group">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="text-left w-full whitespace-pre-wrap hover:bg-[#F4F4F0]/5 cursor-pointer"
        title={open ? 'Collapse' : 'Expand'}
      >
        {ev && <span className="text-[#555] select-none mr-3">{time(ev.ts)}</span>}
        <span className={`font-bold ${call.failed ? 'text-bauhaus-red' : 'text-accent'}`}>{open ? '▾' : '▸'} {name}</span>{' '}
        <span className="text-[#bbbbbb]">{showBody ? (open ? args : <More text={args} lines={3} onExpand={() => setOpen(true)} />) : firstLine(args)}</span>
        {compact && !open && <span className={call.failed ? 'text-bauhaus-red' : 'text-[#555]'}>{call.failed ? '  ✖' : '  ✓'}</span>}
      </button>
      {showBody && (
        <div className="pl-[5.5rem]">
          {open && call.thinking.map((t) => <Thinking key={t.id} ev={t} />)}
          {output && (
            <div className={`whitespace-pre-wrap ${call.failed ? 'text-bauhaus-red' : 'text-[#777]'}`}>{open ? output : <More text={output} lines={4} onExpand={() => setOpen(true)} />}</div>
          )}
        </div>
      )}
    </div>
  );
}

function ToolBatch({ calls, active }: { calls: Call[]; active: boolean }) {
  const [open, setOpen] = useState(false);
  if (calls.length === 1) return <ToolCall call={calls[0]!} compact={false} />;
  const counts = new Map<string, number>();
  for (const c of calls) {
    const n = c.start?.name ?? 'tool';
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const summary = [...counts].map(([n, k]) => (k > 1 ? `${n} ×${k}` : n)).join(' · ');
  const failed = calls.filter((c) => c.failed).length;
  const last = calls[calls.length - 1]!;
  const first = calls[0]!.start;
  return (
    <div className="border-l-2 border-accent/40 pl-2 -ml-[10px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="text-left w-full whitespace-pre-wrap hover:bg-[#F4F4F0]/5 cursor-pointer"
        title={open ? 'Collapse tool calls' : 'Expand tool calls'}
      >
        {first && <span className="text-[#555] select-none mr-3">{time(first.ts)}</span>}
        <span className="text-accent font-bold">{open ? '▾' : '▸'} {calls.length} tool calls</span>
        <span className="text-[#8f8f8c]">  {summary}</span>
        {failed > 0 && <span className="text-bauhaus-red">  ✖ {failed}</span>}
        {active && <span className="inline-block w-2 h-2 bg-accent animate-pulse ml-2 align-middle"></span>}
        {!open && last.start && (
          <span className="block text-[#666] pl-[5.5rem]">
            {active ? 'running ' : 'last '}{last.start.name}: {firstLine(last.start.text, 80)}
          </span>
        )}
      </button>
      {open && (
        <div className="space-y-1 mt-1">
          {calls.map((c) => <ToolCall key={c.key} call={c} compact />)}
        </div>
      )}
    </div>
  );
}

/**
 * The live terminal.  `full` is the /log/ page: whole-screen, and it loads
 * earlier events as you scroll up, back to the start of gloop's life.
 */
export function LiveGloop({ full = false }: { full?: boolean }) {
  const cap = full ? MAX_EVENTS_FULL : MAX_EVENTS;
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const prepend = useRef<{ height: number; top: number } | null>(null);
  const [status, setStatus] = useState<Status>('connecting');
  const [viewers, setViewers] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let retry = 0;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;

    const connect = () => {
      setStatus((s) => (s === 'offline' ? 'offline' : 'connecting'));
      ws = new WebSocket(streamUrl());
      ws.onopen = () => {
        retry = 0;
        ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send('ping'), 30_000);
      };
      ws.onmessage = (msg) => {
        const data = JSON.parse(msg.data as string) as { kind: string; events?: LiveEvent[]; viewers?: number };
        if (typeof data.viewers === 'number') setViewers(data.viewers);
        if (data.kind === 'backlog' && data.events) {
          const backlog = data.events;
          setEvents((prev) => merge(prev, backlog).slice(-cap));
        }
        if (data.kind === 'events' && data.events) {
          const incoming = data.events;
          setEvents((prev) => {
            const last = prev.length ? prev[prev.length - 1]!.id : 0;
            return [...prev, ...incoming.filter((e) => e.id > last)].slice(-cap);
          });
        }
        setStatus('live');
      };
      ws.onclose = () => {
        clearInterval(ping);
        if (closed) return;
        setStatus('offline');
        timer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** retry++));
      };
    };
    connect();
    const tick = setInterval(() => setNow(Date.now()), 10_000);
    return () => {
      closed = true;
      clearTimeout(timer);
      clearInterval(ping);
      clearInterval(tick);
      ws?.close();
    };
  }, []);

  const content = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const toBottom = () => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  // Stay pinned to the newest line whenever the feed changes size: new
  // events, late font loads, batches collapsing.  Scrolling up unpins.
  useEffect(() => {
    if (stick.current) toBottom();
  }, [events]);
  useEffect(() => {
    const el = content.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stick.current) toBottom();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Full log: fetch the page before the oldest event we have, keeping the
  // reader's place on screen while it is prepended.
  const loadOlder = async () => {
    if (!full || loadingOlder || !hasMore || !events.length) return;
    setLoadingOlder(true);
    try {
      const res = await fetch(apiUrl('/live/history') + `?before=${events[0]!.id}&limit=${HISTORY_PAGE}`);
      const data = (await res.json()) as { events: LiveEvent[]; more: boolean };
      const el = scroller.current;
      if (el) prepend.current = { height: el.scrollHeight, top: el.scrollTop };
      setEvents((prev) => merge(data.events, prev).slice(0, cap));
      setHasMore(data.more);
    } catch {
      /* try again on the next scroll */
    } finally {
      setLoadingOlder(false);
    }
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    const p = prepend.current;
    if (!el || !p) return;
    el.scrollTop = p.top + (el.scrollHeight - p.height);
    prepend.current = null;
  }, [events]);

  const items = useMemo(() => buildItems(events), [events]);
  const lastTs = events.length ? events[events.length - 1]!.ts : 0;
  const shown: Status = status === 'live' && now - lastTs > QUIET_MS ? 'quiet' : status;
  const label = { connecting: 'CONNECTING', live: 'LIVE', quiet: 'THINKING…', offline: 'OFFLINE' }[shown];
  const dot = { connecting: 'bg-[#666]', live: 'bg-accent animate-pulse', quiet: 'bg-bauhaus-yellow', offline: 'bg-bauhaus-red' }[shown];

  return (
    <div className={`bg-[#111111] border-4 border-foreground flex flex-col ${full ? 'h-full min-h-0' : 'h-[70vh] min-h-[420px]'}`}>
      <div className="flex items-center justify-between px-4 py-2 border-b-2 border-[#F4F4F0]/20 font-mono text-xs uppercase tracking-widest text-[#F4F4F0]">
        <span className="flex items-center gap-2">
          <span className={`w-2 h-2 ${dot}`}></span>
          {label}
        </span>
        <span className="text-[#666]">
          gloop@world:~ {viewers !== null && `· ${viewers} watching`}{full && ` · ${events.length} events`}
        </span>
      </div>
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          setPinned(stick.current);
          if (full && el.scrollTop < 150) void loadOlder();
        }}
        className="flex-1 overflow-y-auto p-4 font-mono text-xs md:text-sm leading-relaxed relative"
      >
        <div ref={content} className="space-y-1">
        {full && events.length > 0 && (
          <div className="text-[#555] text-center py-2">
            {loadingOlder ? 'loading earlier…' : hasMore ? (
              <button type="button" onClick={() => void loadOlder()} className="underline decoration-dotted cursor-pointer hover:text-[#bbbbbb]">
                load earlier
              </button>
            ) : '— the beginning of this life —'}
          </div>
        )}
        {events.length === 0 ? (
          <div className="text-[#666]">{shown === 'offline' ? 'gloop is unreachable right now.' : 'waiting for gloop to wake up…'}</div>
        ) : (
          items.map((it, i) =>
            it.kind === 'event'
              ? <Line key={it.ev.id} ev={it.ev} />
              : <ToolBatch key={`c${it.key}`} calls={it.calls} active={shown === 'live' && i === items.length - 1} />,
          )
        )}
        </div>
        {!pinned && (
          <button
            type="button"
            onClick={() => {
              stick.current = true;
              setPinned(true);
              toBottom();
            }}
            className="sticky bottom-0 float-right bg-accent text-accent-foreground font-mono text-xs font-bold uppercase px-3 py-1 cursor-pointer"
          >
            ↓ latest
          </button>
        )}
      </div>
    </div>
  );
}
