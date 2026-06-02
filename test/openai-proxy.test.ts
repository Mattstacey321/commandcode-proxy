import { test } from "node:test";
import assert from "node:assert/strict";
import {
	createServer,
	type Server,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";

import {
	startOpenAIProxy,
	type OpenAIProxyServer,
} from "../src/proxy/server.ts";
import type { Config, ProviderConfig } from "../src/config.ts";
import type {
	ChatCompletionResponse,
	ChatCompletionChunk,
	ResponsesResponse,
	OpenAIModelList,
	OpenAIError,
} from "../src/proxy/types.ts";

// ── Test helpers ────────────────────────────────────────────────────────────

// Minimal mock logger that satisfies DebugLogger interface without importing
// the real class (which uses TS parameter properties unsupported by strip-types).
const silentLogger = {
	debug(_event: string, _details?: unknown): void {},
	warn(_event: string, _details?: unknown): void {},
	error(_event: string, _details?: unknown): void {},
} as any;

function makeConfig(
	overrides?: Omit<Partial<Config>, "config"> & {
		config?: Partial<ProviderConfig>;
	},
): Config {
	const base: Config = {
		enabled: true,
		debug: false,
		headers: {},
		excludeModels: [],
		models: [
			{
				id: "test-model",
				name: "Test Model",
				contextWindow: 128000,
				maxTokens: 64000,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			{
				id: "reasoning-model",
				name: "Reasoning Model",
				contextWindow: 128000,
				maxTokens: 64000,
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
		config: {
			url: "",
			key: "test-api-key",
			timeout: 30_000,
			version: "1.0.0",
			auth: "configured",
			host: "127.0.0.1",
			port: 0,
			authKey: "",
			cors: false,
		},
	};
	if (!overrides) return base;
	const { config: configOverrides, ...rest } = overrides;
	return {
		...base,
		...rest,
		config: { ...base.config, ...configOverrides },
	};
}

interface MockUpstream {
	server: Server;
	url: string;
	lastRequest?: {
		body: unknown;
		headers: Record<string, string | string[] | undefined>;
	};
	close(): Promise<void>;
}

function createMockUpstream(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<MockUpstream> {
	return new Promise((resolve) => {
		const server = createServer(handler);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address() as { port: number };
			resolve({
				server,
				url: `http://127.0.0.1:${addr.port}`,
				close: () =>
					new Promise<void>((res, rej) =>
						server.close((err) => (err ? rej(err) : res())),
					),
			});
		});
	});
}

function readRequestBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
	});
}

async function startTestProxy(
	config: Config,
): Promise<{ proxy: OpenAIProxyServer; baseUrl: string }> {
	const proxy = startOpenAIProxy(config, {}, silentLogger);
	await new Promise<void>((resolve) => proxy.server.on("listening", resolve));
	const addr = proxy.server.address() as { port: number };
	return { proxy, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function parseSseEvents(text: string): unknown[] {
	return text
		.split("\n\n")
		.map((block) => block.trim())
		.filter((block) => block.startsWith("data: ") && !block.includes("[DONE]"))
		.map((block) => JSON.parse(block.slice(6)));
}

// ── Healthz ─────────────────────────────────────────────────────────────────

test("GET /healthz returns 200 ok", async () => {
	const config = makeConfig();
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/healthz`);
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.equal(body.status, "ok");
	} finally {
		await proxy.stop();
	}
});

// ── Models ──────────────────────────────────────────────────────────────────

test("GET /v1/models returns configured model ids", async () => {
	const config = makeConfig();
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/models`);
		assert.equal(res.status, 200);
		const body = (await res.json()) as OpenAIModelList;
		assert.equal(body.object, "list");
		assert.equal(body.data.length, 2);
		assert.equal(body.data[0].id, "test-model");
		assert.equal(body.data[0].object, "model");
		assert.equal(body.data[1].id, "reasoning-model");
	} finally {
		await proxy.stop();
	}
});

test("GET /v1/models excludes models listed in excludeModels", async () => {
	const config = makeConfig({ excludeModels: ["reasoning-model"] });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/models`);
		assert.equal(res.status, 200);
		const body = (await res.json()) as OpenAIModelList;
		assert.equal(body.object, "list");
		assert.equal(body.data.length, 1);
		assert.equal(body.data[0].id, "test-model");
	} finally {
		await proxy.stop();
	}
});

test("GET /v1/models excludes models matching wildcard patterns", async () => {
	const config = makeConfig({
		models: [
			{
				id: "gpt-5.5",
				name: "GPT 5.5",
				contextWindow: 128000,
				maxTokens: 64000,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			{
				id: "gpt-5.4-mini",
				name: "GPT 5.4 Mini",
				contextWindow: 128000,
				maxTokens: 64000,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			{
				id: "claude-sonnet-4-6",
				name: "Claude",
				contextWindow: 128000,
				maxTokens: 64000,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			{
				id: "deepseek/deepseek-v4-pro",
				name: "DeepSeek",
				contextWindow: 128000,
				maxTokens: 64000,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
		excludeModels: ["gpt-*", "deepseek/*"],
	});
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/models`);
		assert.equal(res.status, 200);
		const body = (await res.json()) as OpenAIModelList;
		assert.equal(body.object, "list");
		assert.equal(body.data.length, 1);
		assert.equal(body.data[0].id, "claude-sonnet-4-6");
	} finally {
		await proxy.stop();
	}
});

// ── Chat Completions non-streaming ──────────────────────────────────────────

test("POST /v1/chat/completions returns non-streaming text response", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		const body = await readRequestBody(req);
		const parsed = JSON.parse(body);
		// Return a simple CommandCode JSON response
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "cc-resp-1",
				role: "assistant",
				model: "test-model",
				content: [{ type: "text", text: "Hello from CommandCode!" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			}),
		);
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "Hello" }],
			}),
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as ChatCompletionResponse;
		assert.equal(body.object, "chat.completion");
		assert.equal(body.model, "test-model");
		assert.equal(body.choices.length, 1);
		assert.equal(body.choices[0].message.role, "assistant");
		assert.equal(body.choices[0].message.content, "Hello from CommandCode!");
		assert.equal(body.choices[0].finish_reason, "stop");
		assert.equal(body.usage.prompt_tokens, 10);
		assert.equal(body.usage.completion_tokens, 5);
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

test("POST /v1/chat/completions returns tool_calls finish_reason for tool use", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "cc-resp-2",
				role: "assistant",
				model: "test-model",
				content: [
					{
						type: "tool_use",
						id: "call_123",
						name: "read",
						input: { path: "package.json" },
					},
				],
				stop_reason: "tool_use",
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			}),
		);
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "Read package.json" }],
				tools: [
					{
						type: "function",
						function: {
							name: "read",
							description: "Read a file",
							parameters: {
								type: "object",
								properties: { path: { type: "string" } },
							},
						},
					},
				],
			}),
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as ChatCompletionResponse;
		assert.equal(body.choices[0].finish_reason, "tool_calls");
		assert.ok(body.choices[0].message.tool_calls);
		assert.equal(body.choices[0].message.tool_calls!.length, 1);
		assert.equal(body.choices[0].message.tool_calls![0].function.name, "read");
		const args = JSON.parse(
			body.choices[0].message.tool_calls![0].function.arguments,
		);
		assert.equal(args.path, "package.json");
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

// ── Chat Completions streaming ──────────────────────────────────────────────

test("POST /v1/chat/completions streams text deltas", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const events = [
			{ type: "start" },
			{ type: "text-start", id: "t1" },
			{ type: "text-delta", id: "t1", text: "Hello " },
			{ type: "text-delta", id: "t1", text: "world!" },
			{ type: "text-end", id: "t1" },
			{
				type: "finish",
				finishReason: "end_turn",
				totalUsage: { inputTokens: 5, outputTokens: 3, cachedInputTokens: 0 },
			},
		];
		for (const event of events) {
			res.write(`data: ${JSON.stringify(event)}\n\n`);
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "Hello" }],
				stream: true,
			}),
		});
		assert.equal(res.status, 200);
		assert.ok(res.headers.get("content-type")?.includes("text/event-stream"));
		const text = await res.text();
		const events = parseSseEvents(text);
		assert.ok(events.length >= 3); // role chunk + text deltas + finish

		// First chunk should have role
		const firstChunk = events[0] as ChatCompletionChunk;
		assert.equal(firstChunk.choices[0].delta.role, "assistant");

		// Check we got text deltas
		const textDeltas = events.filter(
			(e: any) => e.choices?.[0]?.delta?.content,
		);
		assert.ok(textDeltas.length >= 1);

		// Last real chunk should have finish_reason
		const lastChunk = events[events.length - 1] as ChatCompletionChunk;
		assert.equal(lastChunk.choices[0].finish_reason, "stop");

		// Check [DONE] was sent
		assert.ok(text.includes("data: [DONE]"));
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

test("POST /v1/chat/completions streams reasoning deltas and returns reasoning_content", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const events = [
			{ type: "start" },
			{ type: "thinking-start", id: "th1" },
			{ type: "thinking-delta", id: "th1", text: "Thinking " },
			{ type: "thinking-delta", id: "th1", text: "process" },
			{ type: "thinking-end", id: "th1" },
			{ type: "text-start", id: "t1" },
			{ type: "text-delta", id: "t1", text: "Hello world" },
			{ type: "text-end", id: "t1" },
			{
				type: "finish",
				finishReason: "end_turn",
				totalUsage: { inputTokens: 5, outputTokens: 3, cachedInputTokens: 0 },
			},
		];
		for (const event of events) {
			res.write(`data: ${JSON.stringify(event)}\n\n`);
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		// 1. Test streaming
		const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "Hello" }],
				stream: true,
			}),
		});
		assert.equal(streamRes.status, 200);
		const text = await streamRes.text();
		const events = parseSseEvents(text);

		// Find reasoning deltas
		const reasoningDeltas = events.filter(
			(e: any) => e.choices?.[0]?.delta?.reasoning_content,
		);
		assert.ok(reasoningDeltas.length >= 2);
		assert.equal(
			reasoningDeltas[0].choices[0].delta.reasoning_content,
			"Thinking ",
		);
		assert.equal(
			reasoningDeltas[1].choices[0].delta.reasoning_content,
			"process",
		);

		// 2. Test non-streaming internally (since upstream streams, this exercises internal accumulation)
		const nonStreamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "Hello" }],
				stream: false,
			}),
		});
		assert.equal(nonStreamRes.status, 200);
		const body = (await nonStreamRes.json()) as any;
		assert.equal(body.choices[0].message.content, "Hello world");
		assert.equal(body.choices[0].message.reasoning_content, "Thinking process");
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

// ── Responses non-streaming ─────────────────────────────────────────────────

test("POST /v1/responses returns non-streaming text response with output items", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "cc-resp-3",
				role: "assistant",
				model: "test-model",
				content: [{ type: "text", text: "Response text" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 8,
					output_tokens: 4,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			}),
		);
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/responses`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "test-model", input: "Tell me something" }),
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as ResponsesResponse;
		assert.equal(body.object, "response");
		assert.equal(body.status, "completed");
		assert.equal(body.model, "test-model");
		assert.ok(body.output.length >= 1);
		const messageItem = body.output.find((o) => o.type === "message");
		assert.ok(messageItem);
		assert.equal(messageItem!.type, "message");
		if (messageItem!.type === "message") {
			assert.equal(messageItem!.content[0].type, "output_text");
			assert.equal(messageItem!.content[0].text, "Response text");
		}
		assert.equal(body.usage.input_tokens, 8);
		assert.equal(body.usage.output_tokens, 4);
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

test("POST /v1/responses returns reasoning output items", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "cc-resp-4",
				role: "assistant",
				model: "reasoning-model",
				content: [
					{ type: "thinking", thinking: "Let me think about this..." },
					{ type: "text", text: "The answer is 42." },
				],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 10,
					output_tokens: 15,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			}),
		);
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/responses`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "reasoning-model",
				input: "What is the meaning of life?",
			}),
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as ResponsesResponse;
		// Should have both reasoning and message items
		const reasoningItem = body.output.find((o) => o.type === "reasoning");
		const messageItem = body.output.find((o) => o.type === "message");
		assert.ok(reasoningItem, "Expected reasoning output item");
		assert.ok(messageItem, "Expected message output item");
		if (reasoningItem!.type === "reasoning") {
			assert.equal(
				reasoningItem!.summary[0].text,
				"Let me think about this...",
			);
		}
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

test("POST /v1/responses returns function_call output items", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "cc-resp-5",
				role: "assistant",
				model: "test-model",
				content: [
					{
						type: "tool_use",
						id: "call_abc",
						name: "read",
						input: { path: "src/index.ts" },
					},
				],
				stop_reason: "tool_use",
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			}),
		);
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/responses`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "test-model", input: "Read the file" }),
		});
		assert.equal(res.status, 200);
		const body = (await res.json()) as ResponsesResponse;
		const fcItem = body.output.find((o) => o.type === "function_call");
		assert.ok(fcItem, "Expected function_call output item");
		if (fcItem!.type === "function_call") {
			assert.equal(fcItem!.name, "read");
			assert.equal(fcItem!.call_id, "call_abc");
			const args = JSON.parse(fcItem!.arguments);
			assert.equal(args.path, "src/index.ts");
		}
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

// ── Responses streaming ─────────────────────────────────────────────────────

test("POST /v1/responses streams text and reasoning deltas", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const events = [
			{ type: "start" },
			{ type: "thinking-start", id: "th1" },
			{ type: "thinking-delta", id: "th1", text: "Thinking..." },
			{ type: "thinking-end", id: "th1" },
			{ type: "text-start", id: "t1" },
			{ type: "text-delta", id: "t1", text: "Answer!" },
			{ type: "text-end", id: "t1" },
			{
				type: "finish",
				finishReason: "end_turn",
				totalUsage: { inputTokens: 5, outputTokens: 8, cachedInputTokens: 0 },
			},
		];
		for (const event of events) {
			res.write(`data: ${JSON.stringify(event)}\n\n`);
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/responses`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "reasoning-model",
				input: "Think about it",
				stream: true,
			}),
		});
		assert.equal(res.status, 200);
		assert.ok(res.headers.get("content-type")?.includes("text/event-stream"));
		const text = await res.text();
		const events = parseSseEvents(text);

		// Should have response.created, response.in_progress, output items, and response.completed
		const types = events.map((e: any) => e.type);
		assert.ok(
			types.includes("response.created"),
			"Expected response.created event",
		);
		assert.ok(
			types.includes("response.in_progress"),
			"Expected response.in_progress event",
		);
		assert.ok(
			types.includes("response.completed"),
			"Expected response.completed event",
		);

		// Should have reasoning events
		assert.ok(
			types.some((t: string) => t.includes("reasoning")),
			"Expected reasoning events",
		);

		// Should have text events
		assert.ok(
			types.some((t: string) => t.includes("output_text")),
			"Expected output text events",
		);

		assert.ok(text.includes("data: [DONE]"));
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

// ── Error scenarios ─────────────────────────────────────────────────────────

test("rejects invalid JSON with 400", async () => {
	const config = makeConfig({ config: { url: "http://127.0.0.1:1" } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "not valid json {{{",
		});
		assert.equal(res.status, 400);
		const body = (await res.json()) as OpenAIError;
		assert.equal(body.error.code, "invalid_json");
	} finally {
		await proxy.stop();
	}
});

test("rejects unsupported content-type with 415", async () => {
	const config = makeConfig({ config: { url: "http://127.0.0.1:1" } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "text/plain" },
			body: JSON.stringify({ model: "test-model", messages: [] }),
		});
		assert.equal(res.status, 415);
		const body = (await res.json()) as OpenAIError;
		assert.equal(body.error.code, "unsupported_content_type");
	} finally {
		await proxy.stop();
	}
});

test("rejects oversized body with 413", async () => {
	const config = makeConfig({ config: { url: "http://127.0.0.1:1" } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		// Body must exceed MAX_BODY_BYTES (1MB)
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "x".repeat(2 * 1024 * 1024), // 2MB
		});
		assert.equal(res.status, 413);
		const body = (await res.json()) as OpenAIError;
		assert.equal(body.error.code, "body_too_large");
	} finally {
		await proxy.stop();
	}
});

test("rejects unknown model with 404", async () => {
	const config = makeConfig({ config: { url: "http://127.0.0.1:1" } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "nonexistent-model",
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		assert.equal(res.status, 404);
		const body = (await res.json()) as OpenAIError;
		assert.equal(body.error.code, "model_not_found");
	} finally {
		await proxy.stop();
	}
});

test("rejects unsupported endpoint with 404", async () => {
	const config = makeConfig({ config: { url: "http://127.0.0.1:1" } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/embeddings`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		assert.equal(res.status, 404);
	} finally {
		await proxy.stop();
	}
});

test("rejects unsupported features like logprobs with 400", async () => {
	const config = makeConfig({ config: { url: "http://127.0.0.1:1" } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
				logprobs: true,
			}),
		});
		assert.equal(res.status, 400);
		const body = (await res.json()) as OpenAIError;
		assert.equal(body.error.code, "unsupported_feature");
	} finally {
		await proxy.stop();
	}
});

test("rejects n > 1 with unsupported_feature error", async () => {
	const config = makeConfig({ config: { url: "http://127.0.0.1:1" } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
				n: 3,
			}),
		});
		assert.equal(res.status, 400);
		const body = (await res.json()) as OpenAIError;
		assert.equal(body.error.code, "unsupported_feature");
	} finally {
		await proxy.stop();
	}
});

// ── Auth scenarios ──────────────────────────────────────────────────────────

test("requires bearer token when localApiKey is configured", async () => {
	const config = makeConfig({
		config: { url: "http://127.0.0.1:1", authKey: "test-secret-123" },
	});
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		// No auth header
		const res1 = await fetch(`${baseUrl}/v1/models`);
		assert.equal(res1.status, 401);

		// Wrong token
		const res2 = await fetch(`${baseUrl}/v1/models`, {
			headers: { Authorization: "Bearer wrong-token" },
		});
		assert.equal(res2.status, 401);

		// Correct token
		const res3 = await fetch(`${baseUrl}/v1/models`, {
			headers: { Authorization: "Bearer test-secret-123" },
		});
		assert.equal(res3.status, 200);
	} finally {
		await proxy.stop();
	}
});

test("healthz does not require auth even when localApiKey is configured", async () => {
	const config = makeConfig({
		config: { url: "http://127.0.0.1:1", authKey: "test-secret-123" },
	});
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/healthz`);
		assert.equal(res.status, 200);
	} finally {
		await proxy.stop();
	}
});

test("rejects non-loopback bind without localApiKey", () => {
	const config = makeConfig({
		config: { url: "http://127.0.0.1:1", host: "0.0.0.0" },
	});
	assert.throws(
		() => startOpenAIProxy(config, {}, silentLogger),
		/non-loopback.*authKey/i,
	);
});

test("rejects forward-bearer + localApiKey combination at startup", () => {
	const config = makeConfig({
		config: {
			url: "http://127.0.0.1:1",
			auth: "forward-bearer",
			authKey: "my-secret",
		},
	});
	assert.throws(
		() => startOpenAIProxy(config, {}, silentLogger),
		/forward-bearer.*authKey/i,
	);
});

test("local proxy bearer is not forwarded upstream", async () => {
	let capturedAuthHeader: string | undefined;
	const upstream = await createMockUpstream(async (req, res) => {
		capturedAuthHeader = req.headers.authorization;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "cc-resp-proof",
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 1,
					output_tokens: 1,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			}),
		);
	});

	const config = makeConfig({
		config: {
			url: upstream.url,
			key: "upstream-key-abc",
			authKey: "local-proxy-secret",
		},
	});
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer local-proxy-secret",
			},
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "test" }],
			}),
		});
		assert.equal(res.status, 200);
		// Upstream should receive the configured API key, not the local proxy key
		assert.ok(
			capturedAuthHeader,
			"Upstream should receive Authorization header",
		);
		assert.ok(
			!capturedAuthHeader!.includes("local-proxy-secret"),
			"Local proxy key MUST NOT be forwarded upstream",
		);
		assert.ok(
			capturedAuthHeader!.includes("upstream-key-abc"),
			"Upstream should receive configured API key",
		);
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

// ── Upstream error handling ─────────────────────────────────────────────────

test("returns 502 for upstream errors", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		res.writeHead(500, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: { message: "Internal server error" } }));
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		assert.equal(res.status, 502);
		const body = (await res.json()) as OpenAIError;
		assert.equal(body.error.type, "upstream_error");
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

// ── Tool result request mapping ─────────────────────────────────────────────

test("maps chat tool result messages to CommandCode tool-result blocks", async () => {
	let capturedBody: unknown;
	const upstream = await createMockUpstream(async (req, res) => {
		const body = await readRequestBody(req);
		capturedBody = JSON.parse(body);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "cc-resp-tool",
				role: "assistant",
				content: [{ type: "text", text: "I see the file." }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			}),
		);
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [
					{ role: "user", content: "Read the file" },
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: { name: "read", arguments: '{"path":"test.txt"}' },
							},
						],
					},
					{
						role: "tool",
						tool_call_id: "call_1",
						content: "file contents here",
					},
				],
			}),
		});
		assert.equal(res.status, 200);

		// Check that CommandCode request has tool-result blocks
		const ccReq = capturedBody as any;
		const toolMsg = ccReq.params.messages.find((m: any) => m.role === "tool");
		assert.ok(toolMsg, "Expected tool message in CommandCode request");
		assert.ok(
			Array.isArray(toolMsg.content),
			"Tool message content should be array",
		);
		assert.equal(toolMsg.content[0].type, "tool-result");
		assert.equal(toolMsg.content[0].toolCallId, "call_1");
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

// ── Responses input mapping ─────────────────────────────────────────────────

test("maps Responses function_call_output items to CommandCode tool-result blocks", async () => {
	let capturedBody: unknown;
	const upstream = await createMockUpstream(async (req, res) => {
		const body = await readRequestBody(req);
		capturedBody = JSON.parse(body);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "cc-resp-resp-tool",
				role: "assistant",
				content: [{ type: "text", text: "Done." }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			}),
		);
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/responses`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				input: [
					{ role: "user", content: "Read the file" },
					{
						type: "function_call",
						call_id: "call_2",
						name: "read",
						arguments: '{"path":"test.txt"}',
					},
					{
						type: "function_call_output",
						call_id: "call_2",
						output: "file contents",
					},
				],
			}),
		});
		assert.equal(res.status, 200);

		const ccReq = capturedBody as any;
		const toolMsg = ccReq.params.messages.find((m: any) => m.role === "tool");
		assert.ok(toolMsg, "Expected tool message");
		assert.equal(toolMsg.content[0].type, "tool-result");
		assert.equal(toolMsg.content[0].toolCallId, "call_2");
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

// ── Usage mapping ───────────────────────────────────────────────────────────

test("maps CommandCode usage to OpenAI-compatible usage fields", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "cc-resp-usage",
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				stop_reason: "end_turn",
				usage: {
					input_tokens: 100,
					output_tokens: 50,
					cache_read_input_tokens: 20,
					cache_creation_input_tokens: 10,
				},
			}),
		);
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		// Test Chat usage mapping
		const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		const chatBody = (await chatRes.json()) as ChatCompletionResponse;
		// prompt_tokens = input (70) + cacheRead (20) + cacheWrite (10) = 100
		// But parseUsage does: input = max(0, rawInput - cacheRead - cacheWrite) = 100 - 20 - 10 = 70
		assert.equal(chatBody.usage.prompt_tokens, 100); // 70 + 20 + 10
		assert.equal(chatBody.usage.completion_tokens, 50);
		assert.equal(chatBody.usage.total_tokens, 150); // 70 + 50 + 20 + 10

		// Test Responses usage mapping
		const respRes = await fetch(`${baseUrl}/v1/responses`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "test-model", input: "hi" }),
		});
		const respBody = (await respRes.json()) as ResponsesResponse;
		assert.equal(respBody.usage.input_tokens, 100);
		assert.equal(respBody.usage.output_tokens, 50);
		assert.equal(respBody.usage.total_tokens, 150);
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

// ── Finish reason mapping ───────────────────────────────────────────────────

test("maps CommandCode length stop reason to OpenAI length finish_reason", async () => {
	const upstream = await createMockUpstream(async (req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "cc-resp-len",
				role: "assistant",
				content: [{ type: "text", text: "truncated..." }],
				stop_reason: "max_tokens",
				usage: {
					input_tokens: 10,
					output_tokens: 100,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			}),
		);
	});

	const config = makeConfig({ config: { url: upstream.url } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [{ role: "user", content: "write a lot" }],
			}),
		});
		const body = (await res.json()) as ChatCompletionResponse;
		assert.equal(body.choices[0].finish_reason, "length");
	} finally {
		await proxy.stop();
		await upstream.close();
	}
});

// ── Multimodal rejection ────────────────────────────────────────────────────

test("rejects multimodal image content with 400", async () => {
	const config = makeConfig({ config: { url: "http://127.0.0.1:1" } });
	const { proxy, baseUrl } = await startTestProxy(config);
	try {
		const res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "test-model",
				messages: [
					{
						role: "user",
						content: [
							{
								type: "image_url",
								image_url: { url: "https://example.com/img.png" },
							},
						],
					},
				],
			}),
		});
		assert.equal(res.status, 400);
		const body = (await res.json()) as OpenAIError;
		assert.equal(body.error.code, "unsupported_feature");
		assert.ok(body.error.message.toLowerCase().includes("multimodal"));
	} finally {
		await proxy.stop();
	}
});
