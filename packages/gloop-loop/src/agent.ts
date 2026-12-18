// Only the Node/Bun entry point installs filesystem and shell tools by default.
import { AgentLoop as PortableAgentLoop, type AgentLoopOptions } from "./actor.js";
import { localCode } from "./codemode/run.js";
import { primitiveTools } from "./tools/builtins.js";

export * from "./actor.js";

export class AgentLoop extends PortableAgentLoop {
  constructor(options: AgentLoopOptions) {
    super({ ...options, tools: options.tools ?? primitiveTools(options.io) }, localCode);
  }
}
