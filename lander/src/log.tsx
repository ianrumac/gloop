import React from 'react';
import ReactDOM from 'react-dom/client';
import { LiveGloop } from './components/LiveGloop';
import './index.css';

/** /log/: the whole of gloop's current life, live, back to its first wake. */
function LogPage() {
  return (
    <div className="h-screen flex flex-col border-x-4 md:border-x-8 border-foreground mx-auto max-w-[1600px]">
      <header className="border-b-4 border-foreground px-6 py-4 flex justify-between items-center gap-4 tech-grid">
        <a href="/" className="font-mono font-bold text-xl tracking-tighter bg-foreground text-background px-2">
          GLOOP.SYS_01
        </a>
        <span className="font-mono text-xs uppercase font-bold tracking-widest">Full log · scroll up for earlier</span>
        <a href="/#live" className="font-mono text-xs uppercase font-bold hover:text-accent hover:underline decoration-2 underline-offset-4">
          ← Back
        </a>
      </header>
      <main className="flex-1 min-h-0 p-2 md:p-4 bg-muted">
        <LiveGloop full />
      </main>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <LogPage />
  </React.StrictMode>,
);
