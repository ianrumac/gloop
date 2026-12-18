import { useEffect, useRef, useState } from 'react';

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
/** No event for this long while connected: gloop is thinking (or stuck). */
const QUIET_MS = 3 * 60 * 1000;

function streamUrl(): string {
  const override = import.meta.env.VITE_LIVE_URL as string | undefined;
  if (override) return override;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/live/ws`;
}

function time(ts: number): string {
  return new Date(ts).toISOString().slice(11, 19);
}

function clip(text: string, lines: number): string {
  const all = text.split('\n');
  if (all.length <= lines) return text;
  return all.slice(0, lines).join('\n') + `\n… ${all.length - lines} more lines`;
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
          <span className="text-[#bbbbbb]">{clip(ev.text, 8)}</span>
        </div>
      );
    case 'thinking':
      return <div className="text-[#6f6f6f] italic whitespace-pre-wrap">{stamp}∴ {clip(ev.text, 6)}</div>;
    case 'wake':
      return (
        <div className="text-[#8f8f8c] whitespace-pre-wrap border-y border-[#F4F4F0]/10 py-1 my-2">
          {stamp}☼ {clip(ev.text, 3)}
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
          {clip(ev.text, 6) || (ev.ok === false ? 'error' : 'ok')}
        </div>
      );
    case 'error':
    case 'retry':
    case 'sup_crash':
    case 'sup_timeout':
      return <div className="text-bauhaus-red whitespace-pre-wrap">{stamp}✖ {ev.text}</div>;
    case 'sup_revert':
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
    case 'usage':
    case 'start':
    case 'complete':
    case 'sup_wake':
    case 'sup_boot':
      return <div className="text-[#555] whitespace-pre-wrap">{stamp}{ev.type === 'complete' ? '— turn done —' : ev.text}</div>;
    default:
      return <div className="text-[#666] whitespace-pre-wrap">{stamp}[{ev.type}] {clip(ev.text, 4)}</div>;
  }
}

export function LiveGloop() {
  const [events, setEvents] = useState<LiveEvent[]>([]);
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
        if (data.kind === 'backlog' && data.events) setEvents(data.events.slice(-MAX_EVENTS));
        if (data.kind === 'events' && data.events) {
          const incoming = data.events;
          setEvents((prev) => {
            const last = prev.length ? prev[prev.length - 1]!.id : 0;
            return [...prev, ...incoming.filter((e) => e.id > last)].slice(-MAX_EVENTS);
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

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [events]);

  const lastTs = events.length ? events[events.length - 1]!.ts : 0;
  const shown: Status = status === 'live' && now - lastTs > QUIET_MS ? 'quiet' : status;
  const label = { connecting: 'CONNECTING', live: 'LIVE', quiet: 'THINKING…', offline: 'OFFLINE' }[shown];
  const dot = { connecting: 'bg-[#666]', live: 'bg-accent animate-pulse', quiet: 'bg-bauhaus-yellow', offline: 'bg-bauhaus-red' }[shown];

  return (
    <div className="bg-[#111111] border-4 border-foreground flex flex-col h-[70vh] min-h-[420px]">
      <div className="flex items-center justify-between px-4 py-2 border-b-2 border-[#F4F4F0]/20 font-mono text-xs uppercase tracking-widest text-[#F4F4F0]">
        <span className="flex items-center gap-2">
          <span className={`w-2 h-2 ${dot}`}></span>
          {label}
        </span>
        <span className="text-[#666]">
          gloop@world:~ {viewers !== null && `· ${viewers} watching`}
        </span>
      </div>
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="flex-1 overflow-y-auto p-4 font-mono text-xs md:text-sm leading-relaxed space-y-1"
      >
        {events.length === 0 ? (
          <div className="text-[#666]">{shown === 'offline' ? 'gloop is unreachable right now.' : 'waiting for gloop to wake up…'}</div>
        ) : (
          events.map((ev) => <Line key={ev.id} ev={ev} />)
        )}
      </div>
    </div>
  );
}
