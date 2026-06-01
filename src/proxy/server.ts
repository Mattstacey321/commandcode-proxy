import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";

import { isRecord } from "../utils.ts";

import {
  buildHeaders,
  resolveApiKey,
  createRequestSignal,
  readJsonResponse,
  extractErrorMessage,
  parseUsage as parseCommandCodeUsage,
  flattenTextContent,
} from "../core/core.ts";
import { parseContentBlocks } from "../core/parsers.ts";
import type { CommandCodeRuntimeState, CommandCodeContentPart, CommandCodeUsage, CommandCodeResponse } from "../core/types.ts";
import type { ExtensionConfig, ProxyConfig, CommandCodeProviderModelConfig } from "../config.ts";
import type { DebugLogger } from "../debug-logger.ts";
import {
  chatRequestToCommandCode,
  responsesRequestToCommandCode,
  commandCodeToChatResponse,
  commandCodeToResponsesResponse,
  chatCompletionId,
  responseId,
  chatStreamChunk,
  responsesCreatedEvent,
  responsesInProgressEvent,
  responsesCompletedEvent,
  responsesOutputItemAdded,
  responsesOutputItemDone,
  responsesContentPartAdded,
  responsesOutputTextDelta,
  responsesOutputTextDone,
  responsesReasoningDelta,
  responsesReasoningDone,
  responsesFunctionCallArgsDelta,
  responsesFunctionCallArgsDone,
  consumeCommandCodeStream,
  makeError,
  validateChatRequest,
  validateResponsesRequest,
  toOpenAIUsage,
  toResponsesUsage,
  toChatFinishReason,
  toResponsesStatus,
  messageItemId,
  reasoningItemId,
  functionCallItemId,
  callId,
} from "./mappers.ts";
import type {
  OpenAIModelList,
  OpenAIError,
  ChatCompletionRequest,
  ResponsesRequest,
  ResponsesResponse,
  ResponsesOutputItem,
  ResponsesOutputMessage,
  ResponsesReasoningItem,
  ResponsesFunctionCallItem,
  ChatToolCallDelta,
} from "./types.ts";

// ── Helpers ─────────────────────────────────────────────────────────────────

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(json) });
  res.end(json);
}

function errorResponse(res: ServerResponse, status: number, error: OpenAIError): void {
  jsonResponse(res, status, error);
}

function sseWrite(res: ServerResponse, data: unknown): void {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function sseDone(res: ServerResponse): void {
  res.write("data: [DONE]\n\n");
  res.end();
}

function sseHeaders(res: ServerResponse, allowCors: boolean): void {
  const headers: Record<string, string> = {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  };
  if (allowCors) {
    headers["Access-Control-Allow-Origin"] = "*";
  }
  res.writeHead(200, headers);
}

async function readBody(req: IncomingMessage, limitBytes: number): Promise<{ body: string; error?: OpenAIError; status?: number }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalSize = 0;
    let overLimit = false;
    let resolved = false;
    req.on("data", (chunk: Buffer) => {
      if (overLimit) return; // already exceeded, just drain
      totalSize += chunk.length;
      if (totalSize > limitBytes) {
        overLimit = true;
        // Resume draining so the stream completes without hanging
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (resolved) return;
      resolved = true;
      if (overLimit) {
        resolve({ body: "", error: makeError(`Request body exceeds ${limitBytes} bytes.`, "invalid_request_error", "body_too_large"), status: 413 });
      } else {
        resolve({ body: Buffer.concat(chunks).toString("utf-8") });
      }
    });
    req.on("error", () => {
      if (resolved) return;
      resolved = true;
      resolve({ body: "", error: makeError("Failed to read request body.", "invalid_request_error", null), status: 400 });
    });
  });
}

function parseJson(body: string): { parsed: unknown; error?: OpenAIError } {
  try {
    return { parsed: JSON.parse(body) };
  } catch {
    return { parsed: null, error: makeError("Invalid JSON in request body.", "invalid_request_error", "invalid_json") };
  }
}

function validateContentType(req: IncomingMessage): OpenAIError | null {
  const ct = req.headers["content-type"] ?? "";
  if (!ct.includes("application/json")) {
    return makeError("Content-Type must be application/json.", "invalid_request_error", "unsupported_content_type");
  }
  return null;
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function redactBearer(value: string | undefined): string {
  if (!value) return "[none]";
  if (value.length <= 8) return "[redacted]";
  return value.slice(0, 4) + "..." + value.slice(-4);
}

// ── Auth ────────────────────────────────────────────────────────────────────

function resolveLocalApiKey(proxyConfig: ProxyConfig): string | undefined {
  const raw = proxyConfig.localApiKey;
  if (!raw) return undefined;
  // If it looks like an env var name, try to resolve from env
  if (/^[A-Z_][A-Z0-9_]*$/.test(raw)) {
    return process.env[raw] || raw;
  }
  return raw;
}

function authenticateRequest(req: IncomingMessage, localSecret: string | undefined): OpenAIError | null {
  if (!localSecret) return null; // no local auth configured
  const authHeader = req.headers.authorization ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token || token !== localSecret) {
    return makeError("Invalid or missing bearer token.", "authentication_error", "unauthorized");
  }
  return null;
}

function resolveUpstreamApiKey(
  config: ExtensionConfig,
  proxyConfig: ProxyConfig,
  _inboundBearer?: string,
): string {
  if (proxyConfig.upstreamAuth === "forward-bearer" && _inboundBearer) {
    return _inboundBearer;
  }
  // Default: use configured apiKey with env resolution
  const apiKey = config.apiKey;
  if (/^[A-Z_][A-Z0-9_]*$/.test(apiKey)) {
    return process.env[apiKey] ?? apiKey;
  }
  return apiKey;
}

// ── Model lookup ────────────────────────────────────────────────────────────

function findModel(models: CommandCodeProviderModelConfig[], modelId: string): CommandCodeProviderModelConfig | undefined {
  return models.find((m) => m.id === modelId);
}

// ── Route handlers ──────────────────────────────────────────────────────────

function handleHealthz(_req: IncomingMessage, res: ServerResponse): void {
  jsonResponse(res, 200, { status: "ok" });
}

function handleModels(config: ExtensionConfig, _req: IncomingMessage, res: ServerResponse): void {
  const data: OpenAIModelList = {
    object: "list",
    data: config.models.map((m) => ({
      id: m.id,
      object: "model" as const,
      created: Math.floor(Date.now() / 1000),
      owned_by: "commandcode",
    })),
  };
  jsonResponse(res, 200, data);
}

async function handleChatCompletions(
  req: IncomingMessage,
  res: ServerResponse,
  config: ExtensionConfig,
  proxyConfig: ProxyConfig,
  runtime: CommandCodeRuntimeState,
  logger: DebugLogger,
  upstreamApiKey: string,
): Promise<void> {
  // Validate content type
  const ctError = validateContentType(req);
  if (ctError) { errorResponse(res, 415, ctError); return; }

  // Read and parse body
  const { body, error: readError, status: readStatus } = await readBody(req, proxyConfig.bodyLimitBytes);
  if (readError) { errorResponse(res, readStatus ?? 400, readError); return; }

  const { parsed, error: jsonError } = parseJson(body);
  if (jsonError) { errorResponse(res, 400, jsonError); return; }

  // Validate request shape
  const validationError = validateChatRequest(parsed);
  if (validationError) { errorResponse(res, 400, validationError); return; }

  const chatReq = parsed as ChatCompletionRequest;

  // Validate model
  const model = findModel(config.models, chatReq.model);
  if (!model) {
    errorResponse(res, 404, makeError(`Model '${chatReq.model}' not found.`, "not_found_error", "model_not_found"));
    return;
  }

  // Build CommandCode request
  const ccRequest = chatRequestToCommandCode(chatReq, runtime, model);

  // Call upstream
  const signal = createRequestSignal(undefined, proxyConfig.requestTimeoutMs);

  // Abort upstream on client disconnect
  const onClose = (): void => { signal.dispose(); };
  req.on("close", onClose);

  try {
    const upstreamResponse = await fetch(`${config.upstreamUrl.replace(/\/+$/, "")}/alpha/generate`, {
      method: "POST",
      headers: buildHeaders(config, upstreamApiKey),
      body: JSON.stringify(ccRequest),
      signal: signal.signal,
    });

    if (!upstreamResponse.ok) {
      const errorPayload = await readJsonResponse(upstreamResponse);
      const msg = extractErrorMessage(errorPayload, upstreamResponse.status);
      logger.error("proxy_upstream_error", { status: upstreamResponse.status, message: "[redacted]" });
      errorResponse(res, 502, makeError(msg, "upstream_error", "upstream_failed"));
      return;
    }

    const contentType = upstreamResponse.headers.get("content-type") ?? "";

    if (contentType.includes("text/event-stream")) {
      if (chatReq.stream) {
        // Streaming response
        sseHeaders(res, proxyConfig.allowCors);
        const id = chatCompletionId();
        let toolCallIndex = 0;

        // Send initial role chunk
        sseWrite(res, chatStreamChunk(id, chatReq.model, { role: "assistant" }, null));

        await consumeCommandCodeStream(upstreamResponse, {
          onTextDelta(delta) {
            if (res.destroyed) return;
            sseWrite(res, chatStreamChunk(id, chatReq.model, { content: delta }, null));
          },
          onTextDone() { /* text done handled by finish */ },
          onThinkingDelta(delta) {
            if (res.destroyed) return;
            sseWrite(res, chatStreamChunk(id, chatReq.model, { reasoning_content: delta }, null));
          },
          onThinkingDone() { /* reasoning done handled by finish or done */ },
          onToolCall(toolCall) {
            if (res.destroyed) return;
            const tc: ChatToolCallDelta = {
              index: toolCallIndex++,
              id: toolCall.id,
              type: "function",
              function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) },
            };
            sseWrite(res, chatStreamChunk(id, chatReq.model, { tool_calls: [tc] }, null));
          },
          onUsage(usage) {
            if (res.destroyed) return;
            // Usage is sent in the final chunk
          },
          onFinish(reason, hasToolCalls) {
            if (res.destroyed) return;
            const finishReason = toChatFinishReason(reason, hasToolCalls);
            sseWrite(res, chatStreamChunk(id, chatReq.model, {}, finishReason));
            sseDone(res);
          },
          onError(message) {
            if (res.destroyed) return;
            sseWrite(res, chatStreamChunk(id, chatReq.model, {}, "stop"));
            sseDone(res);
          },
        });
      } else {
        // Non-streaming client request but upstream returned event-stream.
        // We consume the event stream internally, accumulate, and send a single JSON response.
        const id = chatCompletionId();
        const contentParts: CommandCodeContentPart[] = [];
        let accumulatedText = "";
        let accumulatedThinking = "";
        let lastUsage: CommandCodeUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
        let finalStopReason = "stop";

        const flushAccumulated = (): void => {
          if (accumulatedText) {
            contentParts.push({ type: "text", text: accumulatedText });
            accumulatedText = "";
          }
          if (accumulatedThinking) {
            contentParts.push({ type: "thinking", thinking: accumulatedThinking });
            accumulatedThinking = "";
          }
        };

        try {
          await consumeCommandCodeStream(upstreamResponse, {
            onTextDelta(delta) {
              accumulatedText += delta;
            },
            onTextDone() { },
            onThinkingDelta(delta) {
              accumulatedThinking += delta;
            },
            onThinkingDone() { },
            onToolCall(toolCall) {
              flushAccumulated();
              contentParts.push({
                type: "tool-call",
                toolCallId: toolCall.id,
                toolName: toolCall.name,
                input: toolCall.arguments,
              });
            },
            onUsage(usage) {
              lastUsage = usage;
            },
            onFinish(reason) {
              finalStopReason = reason;
            },
            onError(message) {
              throw new Error(message);
            },
          });

          flushAccumulated();

          const ccResponse: CommandCodeResponse = {
            id,
            role: "assistant",
            model: chatReq.model,
            content: contentParts,
            stop_reason: finalStopReason,
            usage: {
              input_tokens: lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite,
              output_tokens: lastUsage.output,
              cache_read_input_tokens: lastUsage.cacheRead,
              cache_creation_input_tokens: lastUsage.cacheWrite,
            },
          };

          const chatResponse = commandCodeToChatResponse(ccResponse, chatReq.model, id);
          jsonResponse(res, 200, chatResponse);
        } catch (err) {
          logger.error("proxy_stream_error", { error: err instanceof Error ? err.message : "unknown" });
          errorResponse(res, 502, makeError(err instanceof Error ? err.message : "Stream processing failed", "upstream_error", "upstream_failed"));
        }
      }
    } else {
      // Non-streaming response
      const ccResponsePayload = await readJsonResponse(upstreamResponse);
      const id = chatCompletionId();
      const chatResponse = commandCodeToChatResponse(ccResponsePayload, chatReq.model, id);
      jsonResponse(res, 200, chatResponse);
    }
  } catch (error) {
    if (signal.signal.aborted) {
      if (!res.destroyed && !res.headersSent) {
        errorResponse(res, 504, makeError("Upstream request timed out.", "timeout_error", "timeout"));
      }
    } else if (!res.destroyed && !res.headersSent) {
      logger.error("proxy_request_error", { error: error instanceof Error ? error.message : "[unknown]" });
      errorResponse(res, 502, makeError("Upstream request failed.", "upstream_error", "upstream_failed"));
    }
  } finally {
    signal.dispose();
    req.removeListener("close", onClose);
  }
}

async function handleResponses(
  req: IncomingMessage,
  res: ServerResponse,
  config: ExtensionConfig,
  proxyConfig: ProxyConfig,
  runtime: CommandCodeRuntimeState,
  logger: DebugLogger,
  upstreamApiKey: string,
): Promise<void> {
  // Validate content type
  const ctError = validateContentType(req);
  if (ctError) { errorResponse(res, 415, ctError); return; }

  // Read and parse body
  const { body, error: readError, status: readStatus } = await readBody(req, proxyConfig.bodyLimitBytes);
  if (readError) { errorResponse(res, readStatus ?? 400, readError); return; }

  const { parsed, error: jsonError } = parseJson(body);
  if (jsonError) { errorResponse(res, 400, jsonError); return; }

  // Validate request shape
  const validationError = validateResponsesRequest(parsed);
  if (validationError) { errorResponse(res, 400, validationError); return; }

  const responsesReq = parsed as ResponsesRequest;

  // Validate model
  const model = findModel(config.models, responsesReq.model);
  if (!model) {
    errorResponse(res, 404, makeError(`Model '${responsesReq.model}' not found.`, "not_found_error", "model_not_found"));
    return;
  }

  // Build CommandCode request
  const ccRequest = responsesRequestToCommandCode(responsesReq, runtime, model);

  // Call upstream
  const signal = createRequestSignal(undefined, proxyConfig.requestTimeoutMs);

  const onClose = (): void => { signal.dispose(); };
  req.on("close", onClose);

  try {
    const upstreamResponse = await fetch(`${config.upstreamUrl.replace(/\/+$/, "")}/alpha/generate`, {
      method: "POST",
      headers: buildHeaders(config, upstreamApiKey),
      body: JSON.stringify(ccRequest),
      signal: signal.signal,
    });

    if (!upstreamResponse.ok) {
      const errorPayload = await readJsonResponse(upstreamResponse);
      const msg = extractErrorMessage(errorPayload, upstreamResponse.status);
      logger.error("proxy_upstream_error", { status: upstreamResponse.status, message: "[redacted]" });
      errorResponse(res, 502, makeError(msg, "upstream_error", "upstream_failed"));
      return;
    }

    const contentType = upstreamResponse.headers.get("content-type") ?? "";

    if (contentType.includes("text/event-stream")) {
      if (responsesReq.stream) {
        // Streaming response
        sseHeaders(res, proxyConfig.allowCors);
        const respId = responseId();
        const created_at = Math.floor(Date.now() / 1000);

        // Build initial empty response shell
        const responseSkeleton: ResponsesResponse = {
          id: respId,
          object: "response",
          created_at,
          status: "completed",
          model: responsesReq.model,
          output: [],
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        };

        sseWrite(res, responsesCreatedEvent(responseSkeleton));
        sseWrite(res, responsesInProgressEvent(responseSkeleton));

        let outputIndex = 0;
        let currentTextItem: ResponsesOutputMessage | null = null;
        let currentTextItemIndex = -1;
        let currentTextContentIndex = 0;
        let currentTextAccumulator = "";
        let currentReasoningItem: ResponsesReasoningItem | null = null;
        let currentReasoningItemIndex = -1;
        let currentReasoningAccumulator = "";

        const flushTextItem = (): void => {
          if (currentTextItem && !res.destroyed) {
            currentTextItem.content[currentTextContentIndex] = { type: "output_text", text: currentTextAccumulator, annotations: [] };
            sseWrite(res, responsesOutputTextDone(currentTextItemIndex, currentTextContentIndex, currentTextAccumulator));
            sseWrite(res, responsesOutputItemDone(currentTextItemIndex, currentTextItem));
            responseSkeleton.output.push(currentTextItem);
            currentTextItem = null;
          }
        };

        const flushReasoningItem = (): void => {
          if (currentReasoningItem && !res.destroyed) {
            currentReasoningItem.summary = [{ type: "summary_text", text: currentReasoningAccumulator }];
            sseWrite(res, responsesReasoningDone(currentReasoningItemIndex, 0, currentReasoningAccumulator));
            sseWrite(res, responsesOutputItemDone(currentReasoningItemIndex, currentReasoningItem));
            responseSkeleton.output.push(currentReasoningItem);
            currentReasoningItem = null;
          }
        };

        await consumeCommandCodeStream(upstreamResponse, {
          onTextDelta(delta) {
            if (res.destroyed) return;
            if (!currentTextItem) {
              currentTextItem = { id: messageItemId(), type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "", annotations: [] }] };
              currentTextItemIndex = outputIndex++;
              currentTextContentIndex = 0;
              currentTextAccumulator = "";
              sseWrite(res, responsesOutputItemAdded(currentTextItemIndex, currentTextItem));
              sseWrite(res, responsesContentPartAdded(currentTextItemIndex, 0, { type: "output_text", text: "", annotations: [] }));
            }
            currentTextAccumulator += delta;
            sseWrite(res, responsesOutputTextDelta(currentTextItemIndex, currentTextContentIndex, delta));
          },
          onTextDone(_text) {
            flushTextItem();
          },
          onThinkingDelta(delta) {
            if (res.destroyed) return;
            // Flush text before reasoning
            flushTextItem();
            if (!currentReasoningItem) {
              currentReasoningItem = { id: reasoningItemId(), type: "reasoning", summary: [{ type: "summary_text", text: "" }] };
              currentReasoningItemIndex = outputIndex++;
              currentReasoningAccumulator = "";
              sseWrite(res, responsesOutputItemAdded(currentReasoningItemIndex, currentReasoningItem));
            }
            currentReasoningAccumulator += delta;
            sseWrite(res, responsesReasoningDelta(currentReasoningItemIndex, 0, delta));
          },
          onThinkingDone(_text) {
            flushReasoningItem();
          },
          onToolCall(toolCall) {
            if (res.destroyed) return;
            flushTextItem();
            flushReasoningItem();
            const fcItem: ResponsesFunctionCallItem = {
              id: functionCallItemId(),
              type: "function_call",
              status: "completed",
              call_id: toolCall.id,
              name: toolCall.name,
              arguments: JSON.stringify(toolCall.arguments),
            };
            const fcIndex = outputIndex++;
            sseWrite(res, responsesOutputItemAdded(fcIndex, fcItem));
            sseWrite(res, responsesFunctionCallArgsDelta(fcIndex, fcItem.arguments));
            sseWrite(res, responsesFunctionCallArgsDone(fcIndex, fcItem.arguments));
            sseWrite(res, responsesOutputItemDone(fcIndex, fcItem));
            responseSkeleton.output.push(fcItem);
          },
          onUsage(usage) {
            responseSkeleton.usage = toResponsesUsage(usage);
          },
          onFinish(reason, hasToolCalls) {
            if (res.destroyed) return;
            flushTextItem();
            flushReasoningItem();
            responseSkeleton.status = toResponsesStatus(reason, hasToolCalls);
            sseWrite(res, responsesCompletedEvent(responseSkeleton));
            sseDone(res);
          },
          onError(message) {
            if (res.destroyed) return;
            flushTextItem();
            flushReasoningItem();
            responseSkeleton.status = "failed";
            sseWrite(res, responsesCompletedEvent(responseSkeleton));
            sseDone(res);
          },
        });
      } else {
        // Non-streaming client request but upstream returned event-stream.
        // We consume the event stream internally, accumulate, and send a single JSON response.
        const respId = responseId();
        const contentParts: CommandCodeContentPart[] = [];
        let accumulatedText = "";
        let accumulatedThinking = "";
        let lastUsage: CommandCodeUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
        let finalStopReason = "stop";

        const flushAccumulated = (): void => {
          if (accumulatedText) {
            contentParts.push({ type: "text", text: accumulatedText });
            accumulatedText = "";
          }
          if (accumulatedThinking) {
            contentParts.push({ type: "thinking", thinking: accumulatedThinking });
            accumulatedThinking = "";
          }
        };

        try {
          await consumeCommandCodeStream(upstreamResponse, {
            onTextDelta(delta) {
              accumulatedText += delta;
            },
            onTextDone() { },
            onThinkingDelta(delta) {
              accumulatedThinking += delta;
            },
            onThinkingDone() { },
            onToolCall(toolCall) {
              flushAccumulated();
              contentParts.push({
                type: "tool-call",
                toolCallId: toolCall.id,
                toolName: toolCall.name,
                input: toolCall.arguments,
              });
            },
            onUsage(usage) {
              lastUsage = usage;
            },
            onFinish(reason) {
              finalStopReason = reason;
            },
            onError(message) {
              throw new Error(message);
            },
          });

          flushAccumulated();

          const ccResponse: CommandCodeResponse = {
            id: respId,
            role: "assistant",
            model: responsesReq.model,
            content: contentParts,
            stop_reason: finalStopReason,
            usage: {
              input_tokens: lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite,
              output_tokens: lastUsage.output,
              cache_read_input_tokens: lastUsage.cacheRead,
              cache_creation_input_tokens: lastUsage.cacheWrite,
            },
          };

          const responsesRes = commandCodeToResponsesResponse(ccResponse, responsesReq.model, respId);
          jsonResponse(res, 200, responsesRes);
        } catch (err) {
          logger.error("proxy_stream_error", { error: err instanceof Error ? err.message : "unknown" });
          errorResponse(res, 502, makeError(err instanceof Error ? err.message : "Stream processing failed", "upstream_error", "upstream_failed"));
        }
      }
    } else {
      // Non-streaming response
      const ccResponsePayload = await readJsonResponse(upstreamResponse);
      const respId = responseId();
      const responsesRes = commandCodeToResponsesResponse(ccResponsePayload, responsesReq.model, respId);
      jsonResponse(res, 200, responsesRes);
    }
  } catch (error) {
    if (signal.signal.aborted) {
      if (!res.destroyed && !res.headersSent) {
        errorResponse(res, 504, makeError("Upstream request timed out.", "timeout_error", "timeout"));
      }
    } else if (!res.destroyed && !res.headersSent) {
      logger.error("proxy_request_error", { error: error instanceof Error ? error.message : "[unknown]" });
      errorResponse(res, 502, makeError("Upstream request failed.", "upstream_error", "upstream_failed"));
    }
  } finally {
    signal.dispose();
    req.removeListener("close", onClose);
  }
}

// ── Server lifecycle ────────────────────────────────────────────────────────

export interface OpenAIProxyServer {
  server: Server;
  stop(): Promise<void>;
}

export function startOpenAIProxy(
  config: ExtensionConfig,
  proxyConfig: ProxyConfig,
  runtime: CommandCodeRuntimeState,
  logger: DebugLogger,
): OpenAIProxyServer {
  // Validate config safety
  const localSecret = resolveLocalApiKey(proxyConfig);
  if (!isLoopback(proxyConfig.host) && !localSecret) {
    throw new Error(
      `Proxy is configured to listen on non-loopback host '${proxyConfig.host}' without a localApiKey. ` +
      "This would expose an unauthenticated HTTP proxy. Set proxy.localApiKey or use 127.0.0.1.",
    );
  }

  // Reject forward-bearer + localApiKey combination
  if (proxyConfig.upstreamAuth === "forward-bearer" && localSecret) {
    throw new Error(
      "Cannot use upstreamAuth: 'forward-bearer' when localApiKey is configured. " +
      "This would forward the local proxy credential upstream.",
    );
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method?.toUpperCase() ?? "GET";
    const url = req.url ?? "/";

    // CORS preflight
    if (proxyConfig.allowCors && method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "86400",
      });
      res.end();
      return;
    }

    // Add CORS headers to all responses if enabled
    if (proxyConfig.allowCors) {
      res.setHeader("Access-Control-Allow-Origin", "*");
    }

    // Health check (no auth required)
    if (method === "GET" && url === "/healthz") {
      handleHealthz(req, res);
      return;
    }

    // Auth for /v1/* endpoints
    if (url.startsWith("/v1/")) {
      const authError = authenticateRequest(req, localSecret);
      if (authError) {
        errorResponse(res, 401, authError);
        return;
      }
    }

    // Resolve upstream API key
    const inboundBearer = (req.headers.authorization ?? "").startsWith("Bearer ")
      ? (req.headers.authorization ?? "").slice(7).trim()
      : undefined;
    const upstreamApiKey = resolveUpstreamApiKey(config, proxyConfig, inboundBearer);

    // Route dispatch
    try {
      if (method === "GET" && url === "/v1/models") {
        handleModels(config, req, res);
      } else if (method === "POST" && url === "/v1/chat/completions") {
        await handleChatCompletions(req, res, config, proxyConfig, runtime, logger, upstreamApiKey);
      } else if (method === "POST" && url === "/v1/responses") {
        await handleResponses(req, res, config, proxyConfig, runtime, logger, upstreamApiKey);
      } else {
        errorResponse(res, 404, makeError(`Endpoint ${method} ${url} not found.`, "not_found_error", null));
      }
    } catch (error) {
      logger.error("proxy_unhandled_error", { error: error instanceof Error ? error.message : "[unknown]" });
      if (!res.destroyed && !res.headersSent) {
        errorResponse(res, 500, makeError("Internal proxy error.", "upstream_error", null));
      }
    }
  });

  server.listen(proxyConfig.port, proxyConfig.host, () => {
    logger.debug("proxy_started", { host: proxyConfig.host, port: proxyConfig.port, auth: localSecret ? "enabled" : "disabled" });
  });

  return {
    server,
    stop(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
