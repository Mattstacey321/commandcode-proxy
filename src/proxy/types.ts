// ── Shared ──────────────────────────────────────────────────────────────────

export interface OpenAIError {
  error: {
    message: string;
    type: "invalid_request_error" | "authentication_error" | "not_found_error" | "upstream_error" | "timeout_error";
    param: string | null;
    code: "invalid_json" | "unauthorized" | "model_not_found" | "unsupported_feature" | "upstream_failed" | "timeout" | "body_too_large" | "unsupported_content_type" | null;
  };
}

export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ResponsesUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

// ── Models ──────────────────────────────────────────────────────────────────

export interface OpenAIModel {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
}

export interface OpenAIModelList {
  object: "list";
  data: OpenAIModel[];
}

// ── Chat Completions ────────────────────────────────────────────────────────

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | ChatContentPart[] | null;
  name?: string;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: string } };

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: unknown;
  };
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  tool_choice?: "auto" | "none" | { type: "function"; function: { name: string } };
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  n?: number;
  logprobs?: boolean;
  top_logprobs?: number;
  response_format?: unknown;
  parallel_tool_calls?: boolean;
}

export interface ChatCompletionChoice {
  index: number;
  message: {
    role: "assistant";
    content: string | null;
    reasoning_content?: string | null;
    tool_calls?: ChatToolCall[];
  };
  finish_reason: "stop" | "length" | "tool_calls" | null;
}

export interface ChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage: OpenAIUsage;
}

// ── Chat Completions Streaming ──────────────────────────────────────────────

export interface ChatCompletionChunkDelta {
  role?: "assistant";
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: ChatToolCallDelta[];
}

export interface ChatToolCallDelta {
  index: number;
  id?: string;
  type?: "function";
  function?: { name?: string; arguments?: string };
}

export interface ChatCompletionChunkChoice {
  index: number;
  delta: ChatCompletionChunkDelta;
  finish_reason: "stop" | "length" | "tool_calls" | null;
}

export interface ChatCompletionChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: ChatCompletionChunkChoice[];
  usage?: OpenAIUsage | null;
}

// ── Responses ───────────────────────────────────────────────────────────────

export type ResponsesInput = string | ResponsesInputItem[];

export type ResponsesInputItem =
  | { type?: "message"; role: "user" | "assistant" | "system"; content: string | ResponsesContentPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

export type ResponsesContentPart =
  | { type: "input_text"; text: string }
  | { type: "output_text"; text: string; annotations?: unknown[] }
  | { type: "input_image"; image_url?: string; file_id?: string };

export interface ResponsesToolDefinition {
  type: "function";
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface ResponsesRequest {
  model: string;
  input: ResponsesInput;
  tools?: ResponsesToolDefinition[];
  stream?: boolean;
  temperature?: number;
  max_output_tokens?: number;
  instructions?: string;
  n?: number;
  response_format?: unknown;
}

// ── Responses Output ────────────────────────────────────────────────────────

export interface ResponsesOutputMessage {
  id: string;
  type: "message";
  status: "completed";
  role: "assistant";
  content: ResponsesOutputContentPart[];
}

export interface ResponsesOutputContentPart {
  type: "output_text";
  text: string;
  annotations: unknown[];
}

export interface ResponsesReasoningItem {
  id: string;
  type: "reasoning";
  summary: { type: "summary_text"; text: string }[];
}

export interface ResponsesFunctionCallItem {
  id: string;
  type: "function_call";
  status: "completed";
  call_id: string;
  name: string;
  arguments: string;
}

export type ResponsesOutputItem = ResponsesOutputMessage | ResponsesReasoningItem | ResponsesFunctionCallItem;

export interface ResponsesResponse {
  id: string;
  object: "response";
  created_at: number;
  status: "completed" | "failed" | "incomplete";
  model: string;
  output: ResponsesOutputItem[];
  usage: ResponsesUsage;
}

// ── Responses Streaming Events ──────────────────────────────────────────────

export interface ResponsesStreamEvent {
  type: string;
  [key: string]: unknown;
}
