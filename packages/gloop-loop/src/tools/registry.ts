import { SdkPathIndex } from "../codemode/paths.js";
import type { ToolDefinition } from "./types.js";
import type { JsonTool } from "../ai/types.js";
import { argumentSchema, type JsonSchema } from "./schema.js";

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  private paths?: SdkPathIndex;
  private version = 0;

  constructor(
    tools: ToolDefinition[] = [],
    private readonly changed?: (added?: string) => void,
    private readonly sdkExclusions?: ReadonlySet<string>,
  ) {
    this.prepare(tools);
  }

  get revision(): number {
    return this.version;
  }

  private prepare(tools: ToolDefinition[]): void {
    const next = new Map(tools.map(tool => [tool.name, tool]));
    const paths = this.sdkExclusions && new SdkPathIndex();
    if (paths) {
      for (const tool of next.values()) {
        if (!this.sdkExclusions?.has(tool.name)) paths.register(tool);
      }
    }
    this.tools = next;
    this.paths = paths;
    this.version++;
  }

  replace(tools: ToolDefinition[]): void {
    this.prepare(tools);
    this.changed?.();
  }

  register(tool: ToolDefinition): void {
    if (!this.sdkExclusions?.has(tool.name)) this.paths?.register(tool, true);
    const added = !this.tools.has(tool.name);
    this.tools.set(tool.name, tool);
    this.version++;
    this.changed?.(added ? tool.name : undefined);
  }

  unregister(name: string): boolean {
    if (!this.tools.delete(name)) return false;
    this.paths?.remove(name);
    this.version++;
    this.changed?.();
    return true;
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  getAll(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  clear(): void {
    this.replace([]);
  }

  /** Convert all tool definitions to JSON tool calling format (OpenAI-compatible) */
  toJsonTools(): JsonTool[] {
    return this.getAll().map((tool) => {
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];

      for (const arg of tool.arguments) {
        properties[arg.name] = { ...argumentSchema(arg), description: arg.description };
        if (!arg.optional) required.push(arg.name);
      }

      return {
        type: "function" as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: {
            type: "object" as const,
            properties,
            ...(required.length > 0 && { required }),
          },
        },
      };
    });
  }
}
