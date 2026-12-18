export function buildEffectExample(model: string) {
  return `import { Effect, Stream } from "effect";
import {
  Agent,
  OpenRouterProviderLive,
  primitiveTools,
} from "@hypen-space/gloop-effect";

const layer = OpenRouterProviderLive({
  apiKey: process.env.OPENROUTER_API_KEY!,
});

const program = Effect.gen(function* () {
  const agent = yield* Agent.make({
    model: "${model}",
    system: "You are a deploy bot.",
    tools: primitiveTools(),
  });

  yield* Effect.forkChild(
    agent.events.pipe(Stream.runForEach((e) =>
      Effect.sync(() => {
        if (e._tag === "StreamChunk")
          process.stdout.write(e.text);
      })
    )),
  );

  yield* agent.sendSync("Deploy to staging");
});

await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide(layer)),
);
`;
}
