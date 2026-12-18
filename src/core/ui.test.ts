import { test, expect, describe } from "bun:test";
import { formatTokens, formatUsageLine } from "./ui.ts";

describe("usage status line", () => {
  test("formatTokens", () => {
    expect(formatTokens(842)).toBe("842");
    expect(formatTokens(4_210)).toBe("4.2k");
    expect(formatTokens(42_100)).toBe("42.1k");
    expect(formatTokens(12_000)).toBe("12k");
    expect(formatTokens(310_000)).toBe("310k");
    expect(formatTokens(1_250_000)).toBe("1.25M");
    expect(formatTokens(2_000_000)).toBe("2M");
  });

  test("formatUsageLine", () => {
    expect(formatUsageLine({ totals: { promptTokens: 0, completionTokens: 0 } })).toBe("");
    expect(formatUsageLine({ contextTokens: 42_100, totals: { promptTokens: 310_000, completionTokens: 12_000 } }))
      .toBe("ctx 42.1k · in 310k · out 12k");
    // Resumed session: totals known, no request yet this run.
    expect(formatUsageLine({ totals: { promptTokens: 5_000, completionTokens: 300 } })).toBe("in 5k · out 300");
    // Relative to the context window when it is known.
    expect(formatUsageLine({ contextTokens: 42_100, contextWindow: 200_000, totals: { promptTokens: 310_000, completionTokens: 12_000 } }))
      .toBe("ctx 42.1k/200k (21%) · in 310k · out 12k");
    expect(formatUsageLine({ contextTokens: 900, contextWindow: 1_000_000, totals: { promptTokens: 900, completionTokens: 5 } }))
      .toBe("ctx 900/1M (0%) · in 900 · out 5");
  });
});
