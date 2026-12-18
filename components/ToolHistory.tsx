import React, { useCallback, useRef, useState } from "react";
import { Box, Text, useInput, useStdout } from "ink";
import ToolExecution from "./ToolExecution.tsx";

interface Preview {
  id: string;
  name: string;
  preview: string;
}

const HISTORY_LIMIT = 100;

export function useToolHistory() {
  // Ink's Static output is append-only. Keep a group live until the next
  // message, then print its summary exactly once. Never retain tool bodies.
  const counts = useRef(new Map<string, number>());
  const pending = useRef("");
  const [summary, setSummary] = useState("");
  const [recent, setRecent] = useState<Preview[]>([]);

  const record = useCallback(({ id, name, preview }: Preview) => {
    const tools = counts.current;
    tools.set(name, (tools.get(name) ?? 0) + 1);
    const labels: string[] = [];
    for (const [tool, count] of tools) {
      if (labels.length === 3) break;
      labels.push(count === 1 ? tool : `${tool} ×${count}`);
    }
    if (tools.size > labels.length) labels.push(`+${tools.size - labels.length} more`);
    pending.current = labels.join(" · ");
    setSummary(pending.current);
    const item = { id, name, preview: preview.slice(0, 64).replace(/\s+/g, " ") };
    setRecent((items) => [...items.slice(-(HISTORY_LIMIT - 1)), item]);
  }, []);

  const finish = useCallback(() => {
    const text = pending.current;
    if (text) {
      counts.current.clear();
      pending.current = "";
      setSummary("");
    }
    return text;
  }, []);

  return { record, finish, recent, summary };
}

export function ToolSummary({ text }: { text: string }) {
  return (
    <Box>
      <Text dimColor wrap="truncate-end">
        {" "}
        ✔ {text} (ctrl+o for details)
      </Text>
    </Box>
  );
}

export function ToolHistory({ items, active }: { items: Preview[]; active: boolean }) {
  const { stdout } = useStdout();
  const pageSize = Math.max(1, Math.min(8, (stdout.rows || 24) - 10));
  // null means closed. Use a single state update per key, even when
  // several input events arrive before Ink can render another frame.
  const [offset, setOffset] = useState<number | null>(null);
  useInput(
    (input, key) => {
      if (key.ctrl && input === "o") {
        setOffset((value) => (value === null ? 0 : null));
      } else if (key.upArrow) {
        setOffset((value) => (value !== null && value + pageSize < items.length ? value + pageSize : value));
      } else if (key.downArrow) {
        setOffset((value) => (value === null ? null : Math.max(0, value - pageSize)));
      }
    },
    { isActive: active && items.length > 0 },
  );

  if (offset === null || !active) return null;
  const end = items.length - offset;
  const start = Math.max(0, end - pageSize);
  return (
    <Box flexDirection="column">
      <Text dimColor wrap="truncate-end">
        Recent tools {start + 1}–{end} of {items.length} {items.length > pageSize ? " ↑/↓ to page · " : " "}ctrl+o to
        close
      </Text>
      {items.slice(start, end).map((item) => (
        <ToolExecution key={item.id} name={item.name} preview={item.preview} status="success" />
      ))}
    </Box>
  );
}
