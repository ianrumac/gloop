import { expect, test } from "bun:test";
import {
  createDynamicWorkerExecutor,
  type DynamicWorkerLoader,
  type ExecutorSdk,
  type RunCodeResult,
} from "../src/core.js";

const sdk = (signal = new AbortController().signal): ExecutorSdk => ({
  signal,
  timeoutMs: 2000,
  methods: ["drafts.read"],
  invoke: async (_, args) => args,
});

type Run = (invoke: ExecutorSdk["invoke"]) => Promise<unknown>;

function mockLoader(run: Run) {
  const loads: Parameters<DynamicWorkerLoader["load"]>[0][] = [];
  const loader: DynamicWorkerLoader = {
    load(spec) {
      loads.push(spec);
      return { getEntrypoint: () => ({ run }) };
    },
  };
  return { loads, loader };
}

test("the Dynamic Worker adapter creates a fresh network-disabled module per run and copies RPC data", async () => {
  const input = { id: "A" };
  const hostValue = { title: "draft" };
  const { loader, loads } = mockLoader(async (invoke) => {
    const response = await invoke("drafts.read", [input]);
    expect(response).toEqual({ value: hostValue });
    expect((response as { value: object }).value).not.toBe(hostValue);
    return { ok: true, output: "done", extra: "ignored" };
  });
  const executor = createDynamicWorkerExecutor(loader);
  const api: ExecutorSdk = {
    ...sdk(),
    invoke: async (method, args) => {
      expect(method).toBe("drafts.read");
      expect(args).toEqual([input]);
      expect((args as object[])[0]).not.toBe(input);
      return hostValue;
    },
  };
  for (const id of ["A", "B"]) {
    const result = await executor(`return await drafts.read("${id}")`, api);
    expect(result).toEqual({ ok: true, output: "done" });
  }
  expect(loads).toHaveLength(2);
  expect(loads[0]).toMatchObject({ globalOutbound: null, limits: { cpuMs: 2000 } });
  expect(loads[0]).not.toHaveProperty("env");
  expect(loads[0]!.modules["run.js"]).toContain('drafts.read("A")');
  expect(loads[1]!.modules["run.js"]).toContain('drafts.read("B")');
});

test("RPC errors are data, and malformed child responses cannot impersonate success", async () => {
  const { loader, loads } = mockLoader(async (invoke) => {
    expect(await invoke("drafts.read", [])).toEqual({ error: "Error: unavailable" });
    expect(await invoke("drafts.read", [() => 1])).toHaveProperty("error");
    return { ok: 1, output: "unexpected" };
  });
  const executor = createDynamicWorkerExecutor(loader, { cpuMs: 45 });
  await expect(
    executor("", {
      ...sdk(),
      invoke: async () => {
        throw new Error("unavailable");
      },
    }),
  ).rejects.toThrow("Invalid response");
  expect(loads[0]!.limits).toEqual({ cpuMs: 45 });
});

test("pre-aborted snippets never load and a stalled response releases its RPC handle once", async () => {
  let disposals = 0;
  const controller = new AbortController();
  const api = sdk(controller.signal);
  const { loader, loads } = mockLoader(() =>
    Object.assign(new Promise<RunCodeResult>(() => {}), {
      [Symbol.dispose]() {
        disposals++;
      },
    }),
  );
  const executor = createDynamicWorkerExecutor(loader);
  const pending = executor("", api);
  controller.abort();
  await expect(pending).rejects.toThrow();
  await expect(executor("", api)).rejects.toThrow();
  expect(disposals).toBe(1);
  expect(loads).toHaveLength(1);
}, 1000);
