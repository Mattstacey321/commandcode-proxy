import { randomUUID } from "node:crypto";

import { isRecord, optionalString } from "../utils.ts";

import {
  buildCommandCodeRequest,
  buildTools as buildCommandCodeTools,
  resolveMaxTokens,
  parseUsage as parseCommandCodeUsage,
  parseEventUsage as parseCommandCodeEventUsage,
  flattenTextContent,
  type CommandCodeToolDefinition,
  type CommandCodeModelLimits,
} from "../core/core.ts";
import { parseContentBlocks, mapStopReason, parseSseLine, eventId, eventText } from "../core/parsers.ts";
import type {
  CommandCodeMessage,
  CommandCodeContentPart,
  CommandCodeRequest,
  CommandCodeResponse,
  CommandCodeRuntimeState,
  CommandCodeToolCall,
  CommandCodeUsage,
  ToolInputAccumulator,
} from "../core/types.ts";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionChunk,
  ChatMessage,
  ChatToolCall,
  ChatToolDefinition,
  OpenAIUsage,
  ResponsesRequest,
  ResponsesResponse,
  ResponsesInputItem,
  ResponsesToolDefinition,
  ResponsesOutputItem,
  ResponsesOutputMessage,
  ResponsesReasoningItem,
  ResponsesFunctionCallItem,
  ResponsesStreamEvent,
  ResponsesUsage,
  ResponsesContentPart,
  OpenAIError,
} from "./types.ts";

// ── ID generators ───────────────────────────────────────────────────────────

function shortId(prefix: string): string {
  return `${prefix}${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

export function responseId(): string { return shortId("resp_"); }
export function messageItemId(): string { return shortId("msg_"); }
export function reasoningItemId(): string { return shortId("rs_"); }
export function functionCallItemId(): string { return shortId("fc_"); }
export function callId(): string { return shortId("call_"); }
export function chatCompletionId(): string { return shortId("chatcmpl-"); }

// ── Usage mapping ───────────────────────────────────────────────────────────

export function toOpenAIUsage(usage: CommandCodeUsage): OpenAIUsage {
  return {
    prompt_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
    completion_tokens: usage.output,
    total_tokens: usage.totalTokens,
  };
}

export function toResponsesUsage(usage: CommandCodeUsage): ResponsesUsage {
  return {
    input_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
    output_tokens: usage.output,
    total_tokens: usage.totalTokens,
  };
}

// ── Finish reason mapping ───────────────────────────────────────────────────

export type OpenAIChatFinishReason = "stop" | "length" | "tool_calls";
export type OpenAIResponsesStatus = "completed" | "failed" | "incomplete";

export function toChatFinishReason(commandCodeStop: string, hasToolCalls: boolean): OpenAIChatFinishReason {
  const mapped = mapStopReason(commandCodeStop, hasToolCalls);
  switch (mapped.stopReason) {
    case "toolUse": return "tool_calls";
    case "length": return "length";
    case "error": return "stop";
    default: return hasToolCalls ? "tool_calls" : "stop";
  }
}

export function toResponsesStatus(commandCodeStop: string, hasToolCalls: boolean): OpenAIResponsesStatus {
  const mapped = mapStopReason(commandCodeStop, hasToolCalls);
  switch (mapped.stopReason) {
    case "error": return "failed";
    case "length": return "incomplete";
    default: return "completed";
  }
}

// ── Error helpers ───────────────────────────────────────────────────────────

export function makeError(
  message: string,
  type: OpenAIError["error"]["type"],
  code: OpenAIError["error"]["code"],
): OpenAIError {
  return { error: { message, type, param: null, code } };
}

// ── Chat Completions → CommandCode mapping ──────────────────────────────────

function chatContentPartsToString(parts: unknown): string {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => {
      if (typeof p === "string") return p;
      if (isRecord(p) && p.type === "text" && typeof p.text === "string") return p.text;
      return "";
    })
    .join("");
}

function chatToolsToCommandCode(tools: ChatToolDefinition[] | undefined): CommandCodeToolDefinition[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    name: t.function.name,
    description: t.function.description ?? "",
    parameters: t.function.parameters,
  }));
}

export function chatMessagesToCommandCode(messages: ChatMessage[]): CommandCodeMessage[] {
  const result: CommandCodeMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "user") {
      result.push({ role: "user", content: chatContentPartsToString(msg.content) });
    } else if (msg.role === "assistant") {
      const parts: CommandCodeContentPart[] = [];
      if (msg.content) {
        parts.push({ type: "text", text: chatContentPartsToString(msg.content) });
      }
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          let args: Record<string, unknown>;
          try { args = JSON.parse(tc.function.arguments); } catch { args = { value: tc.function.arguments }; }
          parts.push({
            type: "tool-call",
            toolCallId: tc.id,
            toolName: tc.function.name,
            input: args,
          });
        }
      }
      result.push({ role: "assistant", content: parts.length === 1 && parts[0].type === "text" ? (parts[0].text ?? "") : parts });
    } else if (msg.role === "tool") {
      result.push({
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: msg.tool_call_id ?? "",
          toolName: "",
          output: { type: "text", value: chatContentPartsToString(msg.content) },
        }],
      });
    }
  }
  return result.length > 0 ? result : [{ role: "user", content: "" }];
}

export function chatRequestToCommandCode(
  req: ChatCompletionRequest,
  runtime: CommandCodeRuntimeState,
  modelLimits: CommandCodeModelLimits,
  system?: string,
): CommandCodeRequest {
  const maxTokens = resolveMaxTokens(modelLimits, { maxTokens: req.max_completion_tokens ?? req.max_tokens });
  const tools = chatToolsToCommandCode(req.tools);
  return buildCommandCodeRequest({
    model: req.model,
    messages: chatMessagesToCommandCode(req.messages),
    maxTokens,
    runtime,
    system,
    temperature: req.temperature,
    tools: tools ? buildCommandCodeTools(tools) : undefined,
  });
}

// ── Responses → CommandCode mapping ─────────────────────────────────────────

function responsesContentPartToString(part: ResponsesContentPart): string {
  if (part.type === "input_text") return part.text;
  if (part.type === "output_text") return part.text;
  return "";
}

function responsesToolsToCommandCode(tools: ResponsesToolDefinition[] | undefined): CommandCodeToolDefinition[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    parameters: t.parameters,
  }));
}

export function responsesInputToCommandCode(input: ResponsesRequest["input"]): CommandCodeMessage[] {
  if (typeof input === "string") {
    return [{ role: "user", content: input }];
  }
  const result: CommandCodeMessage[] = [];
  for (const item of input) {
    if (item.type === "function_call") {
      const args = (() => { try { return JSON.parse(item.arguments); } catch { return { value: item.arguments }; } })();
      result.push({
        role: "assistant",
        content: [{
          type: "tool-call",
          toolCallId: item.call_id,
          toolName: item.name,
          input: isRecord(args) ? args : { value: args },
        }],
      });
    } else if (item.type === "function_call_output") {
      result.push({
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: item.call_id,
          toolName: "",
          output: { type: "text", value: item.output },
        }],
      });
    } else {
      // message item (or untyped message)
      const msgItem = item as Extract<ResponsesInputItem, { role: string }>;
      const role = msgItem.role === "assistant" ? "assistant" : "user";
      let content: string;
      if (typeof msgItem.content === "string") {
        content = msgItem.content;
      } else if (Array.isArray(msgItem.content)) {
        content = msgItem.content.map(responsesContentPartToString).join("");
      } else {
        content = "";
      }
      result.push({ role, content });
    }
  }
  return result.length > 0 ? result : [{ role: "user", content: "" }];
}

export function responsesRequestToCommandCode(
  req: ResponsesRequest,
  runtime: CommandCodeRuntimeState,
  modelLimits: CommandCodeModelLimits,
): CommandCodeRequest {
  const maxTokens = resolveMaxTokens(modelLimits, { maxTokens: req.max_output_tokens });
  const tools = responsesToolsToCommandCode(req.tools);
  return buildCommandCodeRequest({
    model: req.model,
    messages: responsesInputToCommandCode(req.input),
    maxTokens,
    runtime,
    system: req.instructions,
    temperature: req.temperature,
    tools: tools ? buildCommandCodeTools(tools) : undefined,
  });
}

// ── CommandCode → Chat Completions non-streaming response ───────────────────

export function commandCodeToChatResponse(
  response: CommandCodeResponse,
  model: string,
  id: string,
): ChatCompletionResponse {
  const usage = parseCommandCodeUsage(response.usage);
  let blocks = parseContentBlocks(response.content);
  if (blocks.length === 0) {
    const text = flattenTextContent(response.content);
    if (text) blocks = [{ type: "text", text }];
  }

  let textContent = "";
  let reasoningContent = "";
  const toolCalls: ChatToolCall[] = [];
  for (const block of blocks) {
    if (block.type === "text") textContent += block.text;
    if (block.type === "thinking") reasoningContent += block.thinking;
    if (block.type === "toolCall") {
      toolCalls.push({
        id: block.toolCall.id,
        type: "function",
        function: {
          name: block.toolCall.name,
          arguments: JSON.stringify(block.toolCall.arguments),
        },
      });
    }
  }

  const hasToolCalls = toolCalls.length > 0;
  const finishReason = toChatFinishReason(
    typeof response.stop_reason === "string" ? response.stop_reason : "stop",
    hasToolCalls,
  );

  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: textContent || null,
        ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        ...(hasToolCalls ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: finishReason,
    }],
    usage: toOpenAIUsage(usage),
  };
}

// ── CommandCode → Responses non-streaming response ──────────────────────────

export function commandCodeToResponsesResponse(
  response: CommandCodeResponse,
  model: string,
  id: string,
): ResponsesResponse {
  const usage = parseCommandCodeUsage(response.usage);
  let blocks = parseContentBlocks(response.content);
  if (blocks.length === 0) {
    const text = flattenTextContent(response.content);
    if (text) blocks = [{ type: "text", text }];
  }

  const output: ResponsesOutputItem[] = [];
  let textParts: { type: "output_text"; text: string; annotations: unknown[] }[] = [];

  for (const block of blocks) {
    if (block.type === "text") {
      textParts.push({ type: "output_text", text: block.text, annotations: [] });
    }
    if (block.type === "thinking") {
      // flush text before reasoning
      if (textParts.length > 0) {
        output.push({ id: messageItemId(), type: "message", status: "completed", role: "assistant", content: textParts });
        textParts = [];
      }
      output.push({
        id: reasoningItemId(),
        type: "reasoning",
        summary: [{ type: "summary_text", text: block.thinking }],
      });
    }
    if (block.type === "toolCall") {
      // flush text before function call
      if (textParts.length > 0) {
        output.push({ id: messageItemId(), type: "message", status: "completed", role: "assistant", content: textParts });
        textParts = [];
      }
      output.push({
        id: functionCallItemId(),
        type: "function_call",
        status: "completed",
        call_id: block.toolCall.id,
        name: block.toolCall.name,
        arguments: JSON.stringify(block.toolCall.arguments),
      });
    }
  }
  // flush remaining text
  if (textParts.length > 0) {
    output.push({ id: messageItemId(), type: "message", status: "completed", role: "assistant", content: textParts });
  }

  const hasToolCalls = blocks.some((b) => b.type === "toolCall");
  const status = toResponsesStatus(
    typeof response.stop_reason === "string" ? response.stop_reason : "stop",
    hasToolCalls,
  );

  return {
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status,
    model,
    output,
    usage: toResponsesUsage(usage),
  };
}

// ── Chat Completions streaming helpers ──────────────────────────────────────

export function chatStreamChunk(
  id: string,
  model: string,
  delta: ChatCompletionChunk["choices"][0]["delta"],
  finishReason: ChatCompletionChunk["choices"][0]["finish_reason"],
  usage?: OpenAIUsage | null,
): ChatCompletionChunk {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage !== undefined ? { usage } : {}),
  };
}

// ── Responses streaming event helpers ───────────────────────────────────────

export function responsesCreatedEvent(resp: ResponsesResponse): ResponsesStreamEvent {
  return { type: "response.created", response: resp };
}

export function responsesInProgressEvent(resp: ResponsesResponse): ResponsesStreamEvent {
  return { type: "response.in_progress", response: { ...resp, status: "in_progress" as ResponsesResponse["status"] } };
}

export function responsesCompletedEvent(resp: ResponsesResponse): ResponsesStreamEvent {
  return { type: "response.completed", response: resp };
}

export function responsesOutputItemAdded(itemIndex: number, item: ResponsesOutputItem): ResponsesStreamEvent {
  return { type: "response.output_item.added", output_index: itemIndex, item };
}

export function responsesOutputItemDone(itemIndex: number, item: ResponsesOutputItem): ResponsesStreamEvent {
  return { type: "response.output_item.done", output_index: itemIndex, item };
}

export function responsesContentPartAdded(itemIndex: number, contentIndex: number, part: unknown): ResponsesStreamEvent {
  return { type: "response.content_part.added", output_index: itemIndex, content_index: contentIndex, part };
}

export function responsesOutputTextDelta(itemIndex: number, contentIndex: number, delta: string): ResponsesStreamEvent {
  return { type: "response.output_text.delta", output_index: itemIndex, content_index: contentIndex, delta };
}

export function responsesOutputTextDone(itemIndex: number, contentIndex: number, text: string): ResponsesStreamEvent {
  return { type: "response.output_text.done", output_index: itemIndex, content_index: contentIndex, text };
}

export function responsesReasoningDelta(itemIndex: number, summaryIndex: number, delta: string): ResponsesStreamEvent {
  return { type: "response.reasoning_summary_text.delta", output_index: itemIndex, summary_index: summaryIndex, delta };
}

export function responsesReasoningDone(itemIndex: number, summaryIndex: number, text: string): ResponsesStreamEvent {
  return { type: "response.reasoning_summary_text.done", output_index: itemIndex, summary_index: summaryIndex, text };
}

export function responsesFunctionCallArgsDelta(itemIndex: number, delta: string): ResponsesStreamEvent {
  return { type: "response.function_call_arguments.delta", output_index: itemIndex, delta };
}

export function responsesFunctionCallArgsDone(itemIndex: number, args: string): ResponsesStreamEvent {
  return { type: "response.function_call_arguments.done", output_index: itemIndex, arguments: args };
}

// ── Request validation helpers ──────────────────────────────────────────────

export function validateChatRequest(body: unknown): OpenAIError | null {
  if (!isRecord(body)) return makeError("Request body must be a JSON object.", "invalid_request_error", "invalid_json");
  if (typeof body.model !== "string" || !body.model.trim()) return makeError("'model' is required.", "invalid_request_error", "invalid_json");
  if (!Array.isArray(body.messages)) return makeError("'messages' is required and must be an array.", "invalid_request_error", "invalid_json");
  if (body.n !== undefined && body.n !== 1) return makeError("'n' other than 1 is not supported.", "invalid_request_error", "unsupported_feature");
  if (body.logprobs === true) return makeError("'logprobs' is not supported.", "invalid_request_error", "unsupported_feature");
  if (body.top_logprobs !== undefined) return makeError("'top_logprobs' is not supported.", "invalid_request_error", "unsupported_feature");
  if (body.response_format !== undefined) return makeError("'response_format' is not supported.", "invalid_request_error", "unsupported_feature");

  // Check for unsupported multimodal content
  const messages = body.messages as unknown[];
  for (const msg of messages) {
    if (!isRecord(msg)) continue;
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (isRecord(part) && (part.type === "image_url" || part.type === "input_audio")) {
          return makeError("Multimodal content (images, audio) is not supported.", "invalid_request_error", "unsupported_feature");
        }
      }
    }
  }

  return null;
}

export function validateResponsesRequest(body: unknown): OpenAIError | null {
  if (!isRecord(body)) return makeError("Request body must be a JSON object.", "invalid_request_error", "invalid_json");
  if (typeof body.model !== "string" || !body.model.trim()) return makeError("'model' is required.", "invalid_request_error", "invalid_json");
  if (body.input === undefined || body.input === null) return makeError("'input' is required.", "invalid_request_error", "invalid_json");
  if (body.n !== undefined && body.n !== 1) return makeError("'n' other than 1 is not supported.", "invalid_request_error", "unsupported_feature");
  if (body.response_format !== undefined) return makeError("'response_format' is not supported.", "invalid_request_error", "unsupported_feature");

  // Check for unsupported multimodal content in input items
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!isRecord(item)) continue;
      if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isRecord(part) && (part.type === "input_image" || part.type === "input_audio" || part.type === "input_file")) {
            return makeError("Multimodal content (images, audio, files) is not supported.", "invalid_request_error", "unsupported_feature");
          }
        }
      }
    }
  }

  return null;
}

// ── CommandCode SSE stream consumer for OpenAI proxy ────────────────────────

export interface StreamConsumerCallbacks {
  onTextDelta(delta: string): void;
  onTextDone(text: string): void;
  onThinkingDelta(delta: string): void;
  onThinkingDone(text: string): void;
  onToolCall(toolCall: CommandCodeToolCall): void;
  onUsage(usage: CommandCodeUsage): void;
  onFinish(reason: string, hasToolCalls: boolean): void;
  onError(message: string): void;
}

export async function consumeCommandCodeStream(
  response: Response,
  callbacks: StreamConsumerCallbacks,
): Promise<void> {
  const textBlocks = new Map<string, string>();
  const thinkingBlocks = new Map<string, string>();
  const toolInputs = new Map<string, ToolInputAccumulator>();
  let hasToolCalls = false;
  let finalReason = "stop";
  let finalError: string | undefined;

  const handleEvent = (event: unknown): void => {
    if (!isRecord(event)) return;
    const type = optionalString(event.type);
    if (!type || type === "start" || type === "start-step" || type === "provider-metadata") return;

    // Text events
    if (type === "text-start") {
      textBlocks.set(eventId(event), "");
      return;
    }
    if (type === "text-delta") {
      const id = eventId(event);
      const delta = eventText(event);
      textBlocks.set(id, (textBlocks.get(id) ?? "") + delta);
      callbacks.onTextDelta(delta);
      return;
    }
    if (type === "text-end") {
      const id = eventId(event);
      const text = textBlocks.get(id) ?? "";
      callbacks.onTextDone(text);
      textBlocks.delete(id);
      return;
    }

    // Thinking/reasoning events
    if (type === "reasoning-start" || type === "thinking-start") {
      thinkingBlocks.set(eventId(event), "");
      return;
    }
    if (type === "reasoning-delta" || type === "thinking-delta") {
      const id = eventId(event);
      const delta = eventText(event);
      thinkingBlocks.set(id, (thinkingBlocks.get(id) ?? "") + delta);
      callbacks.onThinkingDelta(delta);
      return;
    }
    if (type === "reasoning-end" || type === "thinking-end") {
      const id = eventId(event);
      const text = thinkingBlocks.get(id) ?? "";
      callbacks.onThinkingDone(text);
      thinkingBlocks.delete(id);
      return;
    }

    // Tool input accumulation
    if (type === "tool-input-start") {
      const id = eventId(event);
      toolInputs.set(id, { id, toolName: optionalString(event.toolName) ?? "tool", inputText: "" });
      return;
    }
    if (type === "tool-input-delta") {
      const id = eventId(event);
      const acc = toolInputs.get(id) ?? { id, toolName: optionalString(event.toolName) ?? "tool", inputText: "" };
      acc.inputText += eventText(event);
      toolInputs.set(id, acc);
      return;
    }
    if (type === "tool-call") {
      const id = optionalString(event.toolCallId) ?? optionalString(event.id) ?? `command-code-tool-${Date.now()}`;
      const acc = toolInputs.get(id);
      const rawInput = event.input ?? acc?.inputText ?? {};
      let args: Record<string, unknown>;
      if (isRecord(rawInput)) { args = rawInput; }
      else if (typeof rawInput === "string" && rawInput.trim()) {
        try { const p = JSON.parse(rawInput); args = isRecord(p) ? p : { value: p }; } catch { args = { value: rawInput }; }
      } else { args = {}; }
      hasToolCalls = true;
      callbacks.onToolCall({
        type: "toolCall",
        id,
        name: optionalString(event.toolName) ?? acc?.toolName ?? "tool",
        arguments: args,
      });
      return;
    }

    // Finish events
    if (type === "finish-step" || type === "finish") {
      const rawUsage = event.totalUsage ?? event.usage;
      const usage = parseCommandCodeEventUsage(rawUsage);
      if (usage) callbacks.onUsage(usage);
      finalReason = typeof event.finishReason === "string" ? event.finishReason : typeof event.rawFinishReason === "string" ? event.rawFinishReason : "stop";
      return;
    }

    if (type === "error") {
      finalReason = "error";
      finalError = optionalString(event.message) ?? optionalString(event.error) ?? "CommandCode stream returned an error.";
    }
  };

  const decoder = new TextDecoder();
  let buffered = "";
  if (!response.body) throw new Error("CommandCode response did not include a readable body.");
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? "";
    for (const line of lines) handleEvent(parseSseLine(line));
  }
  buffered += decoder.decode();
  if (buffered.trim()) {
    for (const line of buffered.split(/\r?\n/)) handleEvent(parseSseLine(line));
  }

  // Flush unclosed blocks
  for (const [id, text] of textBlocks) { callbacks.onTextDone(text); textBlocks.delete(id); }
  for (const [id, text] of thinkingBlocks) { callbacks.onThinkingDone(text); thinkingBlocks.delete(id); }

  if (finalError) {
    callbacks.onError(finalError);
  } else {
    callbacks.onFinish(finalReason, hasToolCalls);
  }
}
