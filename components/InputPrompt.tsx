import React, { useRef, useState } from "react";
import { Box, Text, useInput } from "ink";

interface Props {
  onSubmit: (value: string) => void;
  onEscape?: () => void;
  isActive?: boolean;
}

export default function InputPrompt({ onSubmit, onEscape, isActive = true }: Props) {
  const [value, setValueState] = useState("");
  // The handler below is re-bound only on render, so separate input events
  // that arrive back to back (fast typing, a paste followed by Enter) would
  // all see the same stale `value`.  Keep the live text in a ref, updated
  // synchronously on every keystroke, and render from state.
  const valueRef = useRef("");
  const setValue = (next: string | ((v: string) => string)) => {
    valueRef.current = typeof next === "function" ? next(valueRef.current) : next;
    setValueState(valueRef.current);
  };

  useInput((input, key) => {
    if (key.escape) {
      onEscape?.();
      return;
    }

    if (key.return) {
      const trimmed = valueRef.current.trim();
      if (!trimmed) return;
      setValue("");
      onSubmit(trimmed);
      return;
    }

    if (key.backspace || key.delete) {
      setValue((v) => v.slice(0, -1));
      return;
    }

    // Ignore control keys that aren't printable
    if (key.ctrl || key.meta) return;
    if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) return;
    if (key.tab) return;

    // Append printable input (handles paste — all chars arrive as `input` string)
    if (input) {
      // Replace newlines from paste with spaces (terminals send a bare CR
      // between pasted lines in raw mode).
      const cleaned = input.replace(/\r\n?|\n/g, " ");
      setValue((v) => v + cleaned);
    }
  }, { isActive });

  return (
    <Box marginTop={1}>
      <Text bold color="green">&gt; </Text>
      <Text>{value}</Text>
    </Box>
  );
}
