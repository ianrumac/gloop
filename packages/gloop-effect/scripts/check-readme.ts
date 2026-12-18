/** Typecheck each complete TS example as a consumer of the built package. */
import ts from "typescript"
import { buildEffectExample } from "../../../lander/src/effectExample.js"
import { resolve } from "node:path"
import { readFileSync } from "node:fs"

const root = resolve(import.meta.dir, "..")
const markdown = readFileSync(resolve(root, "README.md"), "utf8")
const examples = new Map<string, string>()
for (const match of markdown.matchAll(/^```ts\r?\n([\s\S]*?)^```\s*$/gm)) {
  const line = markdown.slice(0, match.index).split("\n").length
  examples.set(resolve(root, `README-line-${line}.ts`), match[1]!)
}
if (!examples.size) throw new Error("No TypeScript examples in README.md")

examples.set(resolve(root, "landing-page.ts"), buildEffectExample("test"))

const options: ts.CompilerOptions = {
  module: ts.ModuleKind.NodeNext,
  target: ts.ScriptTarget.ESNext,
  strict: true,
  skipLibCheck: true,
  types: ["bun"],
  noEmit: true,
}
const host = ts.createCompilerHost(options)
const read = host.readFile
host.readFile = (name) => examples.get(name) ?? read(name)
const program = ts.createProgram([...examples.keys()], options, host)
const errors = ts.getPreEmitDiagnostics(program)
if (errors.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(errors, host))
  process.exitCode = 1
} else {
  console.log(`Checked ${examples.size} README and landing page examples against the package declarations`)
}
