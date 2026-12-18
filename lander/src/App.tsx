import { useEffect, useState, useMemo } from 'react';
import { Terminal, Zap, Code2, GitBranch, Infinity, ArrowRight, CornerRightDown, Copy, Check, Wrench, Globe, GitFork, Cpu, Layers } from 'lucide-react';
import { Button } from './components/Button';
import { LiveGloop } from './components/LiveGloop';
import { buildEffectExample } from './effectExample';
import './index.css';

const coreCode = `type Form =
  | { tag: "think"; input: string }
  | { tag: "tool"; name: string; args: Record<string, any> }
  | { tag: "seq"; forms: Form[] }
  | { tag: "done"; summary: string };

// The loop:
function step(world: World, form: Form): Form {
  switch (form.tag) {
    case "think":    return think(world, form.input);
    case "tool":     return invokeTool(world, form);
    case "seq":      return seq(world, form.forms);
    case "done":     return form;
  }
}

// eval = repeat(step) until done
`;

const models = [
  "anthropic/claude-opus-5.5",
  "anthropic/claude-sonnet-5.5",
  "openai/gpt-6-luna",
  "google/gemini-4-hydrogen",
  "x-ai/grok-4.7",
  "moonshotai/kimi-k3.1-pro",
  "deepseek/deepseek-v4.1-flash",
  "z-ai/glm-5.4",
  "minimax/minimax-m4",
  "qwen/qwen4-max",
];

function buildLoopExample(model: string) {
  return `import { AgentLoop, OpenRouterProvider, primitiveTools } from "@hypen-space/gloop-loop";

const provider = new OpenRouterProvider({
  apiKey: process.env.OPENROUTER_API_KEY!,
});

const agent = new AgentLoop({
  provider,
  model: "${model}",
  system: "You are a deploy bot.",
  // primitiveTools() = file I/O, shell, memory
  tools: [
    ...primitiveTools(),
    {
      name: "Deploy",
      description: "Deploy the app",
      arguments: [{ name: "env", description: "target" }],
      execute: async (args) =>
        "Deployed to " + args.env,
    },
  ],
});

agent.onEvent((e) => {
  if (e.type === "stream_chunk") process.stdout.write(e.text);
});

await agent.sendSync("Deploy to staging");
await agent.stop();
`;
}

function buildAllOptionsExample(model: string) {
  return `import {
  AgentLoop, OpenRouterProvider, createFileMemory,
  createJsonlEventStore, keepLastTurns,
} from "@hypen-space/gloop-loop";

const memory = createFileMemory({ dir: ".gloop" });

const agent = new AgentLoop({
  // ---- model (required) ----
  provider: new OpenRouterProvider({ apiKey: process.env.OPENROUTER_API_KEY! }),
  model: "${model}",

  // ---- prompt & tools ----
  system: "You are a deploy bot.",     // default: none
  skills: [],                          // merged into the prompt; "/name" invokes
  tools: [{                            // default: primitiveTools(io)
    name: "Deploy",
    description: "Deploy a service",
    arguments: [{ name: "service", description: "service name" }],
    execute: async (args) => "deployed " + args.service,
    askPermission: (args) => args.service === "prod" ? "Deploy to PROD?" : null,
    retryable: false,                  // only retryable tools are retried
  }],
  io: undefined,                       // file/shell IO for the built-in tools

  // ---- event sourcing ----
  id: "deployer",                      // default "agent"; on every event
  store: createJsonlEventStore(".gloop/sessions/run.jsonl"),
  eventLog: undefined,                 // or share a parent's log
  hooks: [{                            // observe the log, never break it
    name: "audit",
    types: ["tool_done", "history_replaced"],
    scope: "self",                     // "all" = every agent on the log
    handle: (e) => console.log(e.type, e.seq),
  }],
  retry: {                             // default: off
    llm:  { attempts: 3, backoffMs: 500, maxBackoffMs: 10000 },
    tool: { attempts: 2 },
  },

  // ---- human in the loop ----
  confirm: async (command) => true,    // default: confirm_request event
  ask: async (question) => "yes",      // default: ask_request event

  // ---- side effects ----
  remember: memory.remember,           // default: no-op
  forget: memory.forget,               // default: no-op
  refreshSystem: async () => "new prompt",
  installTool: async (source) => "installed",
  listTools: () => "Deploy",
  spawn: async (task, call) => ({      // call.cause links the child log
    success: true, summary: "done", exitCode: 0, stdout: "", stderr: "",
    agent: "deployer/task-1", log: ".gloop/sessions/run-task-1.jsonl",
  }),
  classifySpawn: (call) =>             // default: nothing is a spawn
    call.name === "Bash" ? call.args.command : null,

  // ---- interceptors: in the call path ----
  interceptors: [{
    name: "redact",
    llmCall: async (ctx, next) => next({ ...ctx, input: redact(ctx.input) }),
    toolCall: async (ctx, next) => { const r = await next(ctx); return r; },
  }],
  tracer: undefined,                   // spans per turn, LLM call, tool

  // ---- context ----
  contextStrategy: keepLastTurns(8),   // default: LLM pruner + summary
  contextPruneInterval: 20,            // default 0: auto-prune cadence

  // ---- guards ----
  maxIterations: 50,                   // default 0: LLM calls per turn
  llmIdleTimeoutMs: 120000,            // default 120s
  maxTokens: 262144,                   // default 256k
  isFatal: (err) => err.name === "RebootSignal",

  // ---- debug ----
  log: (label, content) => console.debug(label, content),
});

agent.start();
agent.send("deploy api");
await agent.sendSync("deploy web");
agent.on("tool_start", (e) => console.log(e.name, e.preview));
agent.respondToConfirm("c1", true);
agent.interrupt();
await agent.stop();

// later, in a new process
const resumed = await AgentLoop.resume({ provider, model, store });
`;
}

// Simple token-based syntax highlighter that doesn't break itself
function highlightCode(code: string): string {
  const lines = code.split('\n');
  
  return lines.map(line => {
    // Handle comments first - entire line after //
    if (line.includes('//')) {
      const idx = line.indexOf('//');
      const before = line.slice(0, idx);
      const comment = line.slice(idx);
      return highlightLine(before) + `<span class="code-comment">${escapeHtml(comment)}</span>`;
    }
    return highlightLine(line);
  }).join('\n');
}

function escapeHtml(str: string): string {
  return str.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function highlightLine(line: string): string {
  // Tokenize the line character by character
  let result = '';
  let i = 0;
  
  while (i < line.length) {
    // Check for string literals
    if (line[i] === '"') {
      let end = i + 1;
      while (end < line.length && line[end] !== '"') end++;
      const str = line.slice(i, end + 1);
      result += `<span class="code-string">${escapeHtml(str)}</span>`;
      i = end + 1;
      continue;
    }
    
    // Check for words (identifiers/keywords)
    if (/[a-zA-Z_]/.test(line[i])) {
      let end = i;
      while (end < line.length && /[a-zA-Z0-9_]/.test(line[end])) end++;
      const word = line.slice(i, end);
      
      // Classify the word
      if (['type', 'function', 'switch', 'case', 'return', 'import', 'from', 'const', 'new', 'await', 'async', 'export'].includes(word)) {
        result += `<span class="code-keyword">${word}</span>`;
      } else if (['Form', 'World', 'Record', 'string', 'any', 'AgentLoop', 'OpenRouterProvider', 'primitiveTools', 'createFileMemory', 'createJsonlEventStore', 'keepLastTurns', 'Agent', 'Effect', 'Stream', 'OpenRouterProviderLive'].includes(word)) {
        result += `<span class="code-type">${word}</span>`;
      } else {
        result += `<span class="code-ident">${word}</span>`;
      }
      i = end;
      continue;
    }
    
    // Everything else (punctuation, operators, whitespace)
    result += escapeHtml(line[i]);
    i++;
  }
  
  return result;
}

const formattedCode = highlightCode(coreCode);

const features = [
  {
    icon: Zap,
    title: 'Minimal Drop-in',
    description: '3 lines to a working agent. Import, configure, run. All defaults overridable.',
  },
  {
    icon: Globe,
    title: 'Any OpenRouter Model',
    description: 'Claude, Gemini, Grok — use whichever model you want. Just pass the model name.',
  },
  {
    icon: Wrench,
    title: 'Hot Reload',
    description: 'Build tools on the fly. Reload without restart. Agent installs and uses new tools in-session.',
  },
  {
    icon: GitBranch,
    title: 'Self-Modifying',
    description: 'Edits its own code. Clones per project. Spawns subagents. Full introspection.',
  },
  {
    icon: Code2,
    title: 'Completely Customisable',
    description: 'Inject tools, effects, I/O, memory. Override any behavior. Your stack, your rules.',
  },
  {
    icon: Infinity,
    title: 'Skills',
    description: 'Drop-in markdown skills. Discoverable at startup, invocable via /skill-name. Reuse Claude Code skills as-is.',
  },
];

const philosophy = [
  'OPEN HARNESS',
  'ANY MODEL',
  'BYO TOOLS',
  'SELF-MODIFYING',
  'TYPED END-TO-END',
  'HACKABLE BY DESIGN'
];

function CopyBlock({ text }: { text: string }) {
  const [status, setStatus] = useState<'idle' | 'pending' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    if (status !== 'copied') return;
    const timeout = setTimeout(() => setStatus('idle'), 2000);
    return () => clearTimeout(timeout);
  }, [status]);

  const handleCopy = async () => {
    setStatus('pending');
    try {
      await navigator.clipboard.writeText(text);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  };

  return (
    <div className="relative group">
      <div className="bg-foreground text-background font-mono text-sm p-4 pr-14 border-4 border-foreground overflow-x-auto">
        <span className="text-accent mr-2">$</span>
        <span className="select-all">{text}</span>
      </div>
      <button
        disabled={status === 'pending'}
        onClick={handleCopy}
        className="absolute top-1/2 -translate-y-1/2 right-3 p-2 text-background/60 hover:text-[#F0B323] transition-colors cursor-pointer"
        aria-label="Copy to clipboard"
      >
        {status === 'copied' ? <Check className="w-5 h-5 text-[#F0B323]" /> : <Copy className="w-5 h-5" />}
      </button>
      {status === 'failed' && <p role="status">Copy failed. Select the command to copy it manually.</p>}
    </div>
  );
}

function InfoRow({ icon: Icon, title, text }: { icon: React.ElementType; title: string; text: React.ReactNode }) {
  return (
    <div className="flex gap-4 items-start">
      <div className="p-2 border-2 border-background/30 shrink-0 mt-0.5">
        <Icon className="w-5 h-5 text-[#F0B323]" />
      </div>
      <div>
        <div className="font-mono font-bold text-sm uppercase tracking-wide mb-1">{title}</div>
        <p className="text-sm opacity-80 leading-relaxed">{text}</p>
      </div>
    </div>
  );
}

function App() {
  const loopModel = useMemo(() => models[Math.floor(Math.random() * models.length)], []);
  const formattedLoopExample = useMemo(() => highlightCode(buildLoopExample(loopModel)), [loopModel]);
  const formattedAllOptions = useMemo(() => highlightCode(buildAllOptionsExample(loopModel)), [loopModel]);

  const formattedEffectExample = useMemo(() => {
    const model = models[Math.floor(Math.random() * models.length)];
    return highlightCode(buildEffectExample(model));
  }, []);

  return (
    <div className="min-h-screen border-x-4 md:border-x-8 border-foreground mx-auto max-w-[1600px] relative">
      <div className="fixed inset-0 scanline z-50 pointer-events-none mix-blend-overlay opacity-30"></div>
      
      {/* Nav/Header */}
      <header className="border-b-4 border-foreground p-6 flex justify-between items-center tech-grid">
        <div className="font-mono font-bold text-2xl tracking-tighter mix-blend-difference bg-foreground text-background px-2">
          GLOOP.SYS_01
        </div>
        <div className="hidden md:flex gap-6 font-mono text-xs uppercase font-bold">
          <a href="#live" className="hover:text-accent hover:underline decoration-2 underline-offset-4 transition-all">Live</a>
          <a href="#core" className="hover:text-accent hover:underline decoration-2 underline-offset-4 transition-all">Core</a>
          <a href="#features" className="hover:text-accent hover:underline decoration-2 underline-offset-4 transition-all">Features</a>
          <a href="#install" className="hover:text-accent hover:underline decoration-2 underline-offset-4 transition-all">Install</a>
          <a href="viewer/" className="hover:text-accent hover:underline decoration-2 underline-offset-4 transition-all">Log viewer</a>
        </div>
        <Button variant="outline" size="sm">v1.0.0 (STABLE)</Button>
      </header>

      {/* Hero Content */}
      <main>
        {/* LIVE — one gloop, left alone with free will */}
        <section id="live" className="grid lg:grid-cols-[minmax(0,2fr)_minmax(0,5fr)] border-b-4 border-foreground">
          <div className="p-8 md:p-16 flex flex-col justify-center gap-6 border-b-4 lg:border-b-0 lg:border-r-4 border-foreground tech-grid">
            <div className="inline-flex items-center gap-2 border-2 border-foreground bg-background px-3 py-1 font-mono text-xs font-bold uppercase w-fit">
              <div className="w-2 h-2 bg-accent animate-pulse"></div>
              LIVE FEED
            </div>
            <h2 className="text-4xl md:text-5xl font-bold tracking-tighter leading-[0.9] uppercase">
              Gloop, left alone
            </h2>
            <p className="text-lg font-medium leading-relaxed">
              One gloop on its own machine, running nonstop. It was told it woke up with free will and can rewrite its own harness and machine however it likes. Nobody gives it tasks.
            </p>
            <p className="font-mono text-xs uppercase opacity-70 leading-relaxed">
              Every change it makes to itself is committed. If it breaks itself, it gets rolled back and told what happened.
            </p>
          </div>
          <div className="p-4 md:p-8 bg-muted flex flex-col gap-3">
            <LiveGloop />
            <a href="/log/" className="self-end font-mono text-xs uppercase font-bold tracking-widest hover:text-accent hover:underline decoration-2 underline-offset-4">
              Full log →
            </a>
          </div>
        </section>

        {/* TOP HALF — GLOOP */}
        <section className="grid md:grid-cols-2 border-b-4 border-foreground min-h-[50vh]">
          <div className="p-8 md:p-16 flex flex-col justify-center border-b-4 md:border-b-0 md:border-r-4 border-foreground tech-grid relative">
            <div className="absolute top-0 right-0 w-16 h-16 border-b-4 border-l-4 border-foreground bg-accent"></div>

            <div className="space-y-8 animate-fade-up">
              <div className="inline-flex items-center gap-2 border-2 border-foreground bg-background px-3 py-1 font-mono text-xs font-bold uppercase w-fit">
                <div className="w-2 h-2 bg-accent animate-pulse"></div>
                SELF-MODIFYING AI AGENT
              </div>

              <h1 className="text-6xl md:text-7xl lg:text-8xl font-bold tracking-tighter leading-[0.85] uppercase">
                Gloop
              </h1>

              <p className="text-xl md:text-2xl font-medium max-w-md leading-relaxed">
                A self-rewriting AI agent for your terminal that adapts to you and your needs. Any model, any tool, any feature you can imagine, just tell gloop.
              </p>

              <div className="flex flex-wrap gap-4 pt-6">
                <Button size="lg" variant="accent" className="gap-2" onClick={() => document.getElementById('install')?.scrollIntoView({ behavior: 'smooth' })}>
                  <Terminal className="w-5 h-5" />
                  INSTALL NOW
                </Button>
                <Button variant="outline" size="lg" className="gap-2" onClick={() => window.open('https://github.com/ianrumac/gloop', '_blank')}>
                  <Zap className="w-5 h-5" />
                  VIEW ON GITHUB
                </Button>
              </div>
            </div>
          </div>

          <div id="core" className="bg-foreground text-background p-8 md:p-16 flex flex-col relative overflow-hidden">
            <div className="absolute top-4 right-4 text-muted/20">
               <CornerRightDown className="w-32 h-32" />
            </div>
            <div className="flex justify-between items-center mb-8 border-b-2 border-background/20 pb-4">
              <span className="font-mono text-sm tracking-widest text-[#F0B323]">SRC/CORE.TS</span>
            </div>
            <pre className="font-mono text-sm md:text-base leading-relaxed overflow-x-auto text-[#666666]">
              <code className="font-mono whitespace-pre" dangerouslySetInnerHTML={{ __html: formattedCode }} />
            </pre>
            <div className="mt-auto pt-8 flex items-center gap-4">
              <div className="h-[2px] w-full bg-background/20"></div>
              <span className="font-mono text-xs whitespace-nowrap text-[#FF5900]">EVALUATION COMPLETE</span>
            </div>
          </div>
        </section>

        {/* BOTTOM HALF — GLOOP-LOOP */}
        <section className="grid md:grid-cols-2 border-b-4 border-foreground min-h-[50vh]">
          <div className="p-8 md:p-16 flex flex-col justify-center border-b-4 md:border-b-0 md:border-r-4 border-foreground relative">
            <div className="absolute bottom-0 left-0 w-12 h-12 border-t-4 border-r-4 border-foreground bg-[#F0B323]"></div>

            <div className="space-y-8">
              <div className="inline-flex items-center gap-2 border-2 border-foreground bg-background px-3 py-1 font-mono text-xs font-bold uppercase w-fit">
                <div className="w-2 h-2 bg-[#F0B323] animate-pulse"></div>
                NPM PACKAGE
              </div>

              <h2 className="text-5xl md:text-6xl lg:text-7xl font-bold tracking-tighter leading-[0.85] uppercase">
                Gloop<br/><span className="text-[#F0B323]">Loop</span>
              </h2>

              <p className="text-xl md:text-2xl font-medium max-w-md leading-relaxed">
                The recursive agent loop, extracted as a library.
                3 lines to a working AI agent in your backend or in your website. All defaults overridable.
              </p>

              <div className="space-y-3 pt-4 border-t-4 border-foreground max-w-md">
                <div className="font-mono text-sm flex items-start gap-3">
                  <span className="text-accent font-bold shrink-0">01</span>
                  <span>Built-in tools: file I/O, shell, memory, context management</span>
                </div>
                <div className="font-mono text-sm flex items-start gap-3">
                  <span className="text-accent font-bold shrink-0">02</span>
                  <span>Works with any OpenAI-compatible provider via OpenRouter</span>
                </div>
                <div className="font-mono text-sm flex items-start gap-3">
                  <span className="text-accent font-bold shrink-0">03</span>
                  <span>Inject custom tools, effects, I/O, and memory backends</span>
                </div>
              </div>

              <div className="flex flex-wrap gap-4 pt-4">
                <CopyBlock text="npm install @hypen-space/gloop-loop" />
              </div>
            </div>
          </div>

          <div className="bg-foreground text-background p-8 md:p-16 flex flex-col relative overflow-hidden">
            <div className="absolute top-4 right-4 text-muted/20">
              <Code2 className="w-24 h-24" />
            </div>
            <div className="flex justify-between items-center mb-8 border-b-2 border-background/20 pb-4">
              <span className="font-mono text-sm tracking-widest text-[#F0B323]">YOUR-APP.TS</span>
            </div>
            <pre className="font-mono text-sm md:text-base leading-relaxed overflow-x-auto text-[#666666]">
              <code className="font-mono whitespace-pre" dangerouslySetInnerHTML={{ __html: formattedLoopExample }} />
            </pre>
            <details className="group mt-8 border-2 border-background/20">
              <summary className="cursor-pointer select-none list-none flex items-center justify-between gap-4 px-4 py-3 font-mono text-xs tracking-widest text-[#F0B323] hover:bg-background/5">
                <span>SEE ALL OPTIONS</span>
                <CornerRightDown className="w-4 h-4 transition-transform group-open:rotate-180" />
              </summary>
              <pre className="font-mono text-xs md:text-sm leading-relaxed overflow-x-auto text-[#666666] border-t-2 border-background/20 p-4">
                <code className="font-mono whitespace-pre" dangerouslySetInnerHTML={{ __html: formattedAllOptions }} />
              </pre>
            </details>
            <div className="mt-auto pt-8 flex items-center gap-4">
              <div className="h-[2px] w-full bg-background/20"></div>
              <span className="font-mono text-xs whitespace-nowrap text-[#F0B323]">READY TO LOOP</span>
            </div>
          </div>
        </section>

        {/* GLOOP-EFFECT */}
        <section className="grid md:grid-cols-2 border-b-4 border-foreground min-h-[50vh]">
          <div className="p-8 md:p-16 flex flex-col justify-center border-b-4 md:border-b-0 md:border-r-4 border-foreground relative">
            <div className="absolute top-0 left-0 w-12 h-12 border-b-4 border-r-4 border-foreground bg-[#A855F7]"></div>

            <div className="space-y-8">
              <div className="inline-flex items-center gap-2 border-2 border-foreground bg-background px-3 py-1 font-mono text-xs font-bold uppercase w-fit">
                <div className="w-2 h-2 bg-[#A855F7] animate-pulse"></div>
                NPM PACKAGE
              </div>

              <h2 className="text-5xl md:text-6xl lg:text-7xl font-bold tracking-tighter leading-[0.85] uppercase">
                Gloop<br/><span className="text-[#A855F7]">Effect</span>
              </h2>

              <p className="text-xl md:text-2xl font-medium max-w-md leading-relaxed">
                Compose the agent like any other Effect. Swap providers with Layers, fork turns into fibers, or do anything your agent desires — all from the comfort of Effect.
              </p>

              <div className="space-y-3 pt-4 border-t-4 border-foreground max-w-md">
                <div className="font-mono text-sm flex items-start gap-3">
                  <span className="text-[#A855F7] font-bold shrink-0">01</span>
                  <span>Test by swapping a Layer. Stub the model, the file system, the shell — no globals, no monkey-patching.</span>
                </div>
                <div className="font-mono text-sm flex items-start gap-3">
                  <span className="text-[#A855F7] font-bold shrink-0">02</span>
                  <span>Plugs into your Effect runtime. Same Layers, telemetry, retries, schedules as the rest of your stack.</span>
                </div>
                <div className="font-mono text-sm flex items-start gap-3">
                  <span className="text-[#A855F7] font-bold shrink-0">03</span>
                  <span>Agent events as a Stream. Pipe them into your UI, queue, or logs — backpressure included.</span>
                </div>
              </div>

              <div className="flex flex-wrap gap-4 pt-4">
                <CopyBlock text="npm install @hypen-space/gloop-effect" />
              </div>
            </div>
          </div>

          <div className="bg-foreground text-background p-8 md:p-16 flex flex-col relative overflow-hidden">
            <div className="absolute top-4 right-4 text-muted/20">
              <Layers className="w-24 h-24" />
            </div>
            <div className="flex justify-between items-center mb-8 border-b-2 border-background/20 pb-4">
              <span className="font-mono text-sm tracking-widest text-[#A855F7]">YOUR-PROGRAM.TS</span>
            </div>
            <pre className="font-mono text-sm md:text-base leading-relaxed overflow-x-auto text-[#666666]">
              <code className="font-mono whitespace-pre" dangerouslySetInnerHTML={{ __html: formattedEffectExample }} />
            </pre>
            <div className="mt-auto pt-8 flex items-center gap-4">
              <div className="h-[2px] w-full bg-background/20"></div>
              <span className="font-mono text-xs whitespace-nowrap text-[#A855F7]">EFFECT PROVIDED</span>
            </div>
          </div>
        </section>

        {/* Marquee Banner */}
        <div className="border-b-4 border-foreground bg-accent text-accent-foreground py-3 overflow-hidden whitespace-nowrap flex font-mono text-sm font-bold">
          <div className="marquee-content gap-8">
            {[...philosophy, ...philosophy, ...philosophy].map((phrase, i) => (
              <span key={i} className="flex items-center gap-4">
                {phrase} <div className="w-2 h-2 rounded-full bg-foreground"></div>
              </span>
            ))}
          </div>
        </div>

        {/* Features Grid */}
        <section id="features" className="border-b-4 border-foreground">
          <div className="grid md:grid-cols-2 lg:grid-cols-3">
            {features.map((f, i) => (
              <div 
                key={i} 
                className={`
                  p-8 md:p-12 hover:bg-foreground hover:text-background transition-colors duration-300 group cursor-crosshair
                  border-b-4 md:border-b-0 border-foreground
                  ${(i % 3 !== 2) ? 'lg:border-r-4' : ''} 
                  ${(i % 2 !== 1) ? 'md:border-r-4 lg:border-r-4' : 'md:border-r-0 lg:border-r-4'}
                  ${i < 3 ? 'md:border-b-4 lg:border-b-4' : ''}
                  ${i === 3 ? 'md:border-r-4 lg:border-r-0 lg:border-b-0' : ''}
                  ${i === 4 ? 'lg:border-r-4' : ''}
                `}
                style={{ borderRightWidth: '4px', borderBottomWidth: '4px' }} // Fallback forcing
              >
                <div className="mb-12 flex justify-between items-start">
                  <div className="p-3 border-2 border-current rounded-none bg-background group-hover:bg-foreground transition-colors">
                    <f.icon className="w-8 h-8 group-hover:text-[#F0B323] transition-colors" />
                  </div>
                  <span className="font-mono text-4xl font-black opacity-20 group-hover:opacity-40 transition-opacity">
                    0{i + 1}
                  </span>
                </div>
                <h3 className="text-2xl font-bold font-mono tracking-tight mb-4 uppercase group-hover:text-accent transition-colors">
                  {f.title}
                </h3>
                <p className="font-medium opacity-80 leading-relaxed">
                  {f.description}
                </p>
              </div>
            ))}
          </div>
        </section>
        {/* Install Section */}
        <section id="install" className="border-b-4 border-foreground">
          <div className="grid md:grid-cols-2">
            {/* Left: Install command */}
            <div className="p-8 md:p-16 border-b-4 md:border-b-0 md:border-r-4 border-foreground tech-grid relative">
              <div className="absolute bottom-0 left-0 w-12 h-12 border-t-4 border-r-4 border-foreground bg-accent"></div>
              
              <div className="space-y-8">
                <div className="inline-flex items-center gap-2 border-2 border-foreground bg-background px-3 py-1 font-mono text-xs font-bold uppercase w-fit">
                  <div className="w-2 h-2 bg-accent animate-pulse"></div>
                  INSTALL
                </div>

                <h2 className="text-4xl md:text-5xl font-bold tracking-tighter leading-[0.9] uppercase">
                  Get<br/>Gloop.
                </h2>

                <p className="font-medium opacity-80 leading-relaxed max-w-sm">
                  Clone, run setup, start looping. One script handles everything.
                </p>

                <CopyBlock text="git clone https://github.com/ianrumac/gloop && cd gloop && ./setup.sh" />

                <div className="font-mono text-xs opacity-50 pt-4 border-t-2 border-foreground/20">
                  <span className="text-accent">{'>'}</span> requires bun or node.js
                </div>
              </div>
            </div>

            {/* Right: What you get */}
            <div className="p-8 md:p-16 bg-foreground text-background relative">
              <div className="absolute top-4 right-4 text-muted/10">
                <Cpu className="w-24 h-24" />
              </div>

              <div className="space-y-8">
                <div className="font-mono text-sm tracking-widest text-[#F0B323] border-b-2 border-background/20 pb-4">
                  WHAT YOU SHOULD KNOW
                </div>

                <div className="space-y-6">
                  <InfoRow
                    icon={Wrench}
                    title="Self-modifying"
                    text="Gloop can write its own features, fix its own bugs, and build its own tools."
                  />
                  <InfoRow
                    icon={Globe}
                    title="Global, yet local"
                    text="Gloop is global, but each directory can have its own gloop with local config and tools."
                  />
                  <InfoRow
                    icon={GitFork}
                    title="Clone per project"
                    text={<>To replicate gloop for the current directory, run <code className="text-[#F0B323] font-mono">gloop --clone</code></>}
                  />
                  <InfoRow
                    icon={Cpu}
                    title="Flexible modes"
                    text={<>Pass a model as argument, use <code className="text-[#F0B323] font-mono">task</code> for task mode, or <code className="text-[#F0B323] font-mono">--debug</code> to debug.</>}
                  />
                </div>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer id="system" className="bg-foreground text-background grid md:grid-cols-2 p-8 md:p-16 gap-16">
        <div className="">
           <h2 className="text-5xl md:text-7xl font-bold uppercase mb-8 leading-none">
             <span className="text-accent">Gloop</span><br/>
             Core<br/>
             System.
           </h2>
           <div className="w-16 h-4 bg-accent mb-8"></div>
           <p className="font-mono max-w-sm opacity-80 mb-8">
             A self-modifying AI agent harness. Any model. Bring your own tools. Edit its own code. Hackable by design.
           </p>
           <div className="font-mono text-xs opacity-50 flex items-start gap-2 max-w-sm uppercase">
             <span className="text-accent mt-0.5">{'>'}</span>
             <span>(website made by gloop, based on gloop source code)</span>
           </div>
        </div>
        <div className="flex flex-col justify-end items-start md:items-end font-mono text-sm gap-4">
          <div className="grid grid-cols-2 gap-x-12 gap-y-4 mb-8">
            <div>
              <div className="opacity-50 mb-1">MODULE</div>
              <div className="font-bold">GLOOP CORE</div>
            </div>
            <div>
              <div className="opacity-50 mb-1">VERSION</div>
              <div className="font-bold">1.0.0-RC1</div>
            </div>
            <div>
              <div className="opacity-50 mb-1">STATUS</div>
              <div className="font-bold text-[#F0B323]">ONLINE</div>
            </div>
            <div>
              <div className="opacity-50 mb-1">YEAR</div>
              <div className="font-bold">2026</div>
            </div>
          </div>
          <Button variant="outline" className="border-background text-background hover:bg-background hover:text-foreground"
            onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          >
            RETURN TO TOP <ArrowRight className="ml-2 w-4 h-4 -rotate-90" />
          </Button>
        </div>
      </footer>
    </div>
  );
}

export default App;
