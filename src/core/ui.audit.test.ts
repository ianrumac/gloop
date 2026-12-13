import { test, expect } from "bun:test";
import { formatTokens } from "./ui.ts";

// Rounding to the nearest thousand must not print "1000k" just below 1M.
test("formatTokens rolls over to M instead of printing 1000k", () => {
  expect(formatTokens(999_499)).toBe("999k");
  expect(formatTokens(999_500)).toBe("1M");
  expect(formatTokens(999_999)).toBe("1M");
});
