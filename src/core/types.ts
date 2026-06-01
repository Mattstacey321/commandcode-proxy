export interface CommandCodeRuntimeState {
  cwd?: string;
}

export interface CommandCodeContentPart {
  type: string;
  text?: string;
  image?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  arguments?: unknown;
  toolCallId?: string;
  toolName?: string;
  output?: { type: "text" | "error-text"; value: string };
  isError?: boolean;
}

export interface CommandCodeMessage {
  role: "user" | "assistant" | "tool";
  content: string | CommandCodeContentPart[];
}

export interface CommandCodeTool {
  name: string;
  description: string;
  input_schema: unknown;
}

export interface CommandCodeRequest {
  memory: string;
  taste: null;
  skills: string;
  params: {
    tools?: CommandCodeTool[];
    stream: true;
    max_tokens: number;
    temperature?: number;
    system?: string;
    messages: CommandCodeMessage[];
    model: string;
  };
  config: Record<string, unknown>;
}

export interface CommandCodeResponse {
  id?: unknown;
  role?: unknown;
  model?: unknown;
  content?: unknown;
  stop_reason?: unknown;
  usage?: unknown;
  error?: unknown;
  message?: unknown;
}

export interface CommandCodeToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type ParsedContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "toolCall"; toolCall: CommandCodeToolCall };

export interface ToolInputAccumulator {
  id: string;
  toolName: string;
  inputText: string;
}

export interface CommandCodeUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
}

export type CommandCodeStopReason = "stop" | "length" | "toolUse" | "error";

export interface MappedStopReason {
  stopReason: CommandCodeStopReason;
  errorMessage?: string;
}
