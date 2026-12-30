/** What the agent needs from a language model. gemini.ts implements it; the tests script it. */

export type Tool = {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  parameters: object;
};

export type ToolCall = { id: string; name: string; args: Record<string, unknown> };
export type ToolResult = { call: ToolCall; result: string; failed: boolean };

export type ModelChat = {
  /**
   * Runs one model turn. Yields text as it arrives and returns the tools the
   * model wants called. Pass their results to the next call.
   */
  turn(results: ToolResult[], signal: AbortSignal): AsyncGenerator<string, ToolCall[]>;
};

export type Model = (request: { system: string; prompt: string; tools: Tool[] }) => ModelChat;
