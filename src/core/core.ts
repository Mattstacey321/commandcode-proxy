import { isRecord, optionalString } from "../utils.ts";

import type {
	CommandCodeMessage,
	CommandCodeRequest,
	CommandCodeRuntimeState,
	CommandCodeTool,
	CommandCodeUsage,
} from "./types.ts";

export const ENV_VAR_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
export const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;
export const API_MAX_OUTPUT_TOKENS = 200_000;

export interface CommandCodeToolDefinition {
	name: string;
	description: string;
	parameters?: unknown;
}

export interface CommandCodeModelLimits {
	maxTokens: number;
}

export interface CommandCodeHeadersConfig {
	headers: Record<string, string>;
	commandCodeVersion: string;
}

export interface CommandCodeApiKeyConfig {
	apiKey: string;
}

export interface CommandCodeRequestOptions {
	apiKey?: string;
	headers?: Record<string, string>;
	maxTokens?: number;
	signal?: AbortSignal;
	temperature?: number;
}

export function nowDate(): string {
	return new Date().toISOString().slice(0, 10);
}

export function buildCommandConfig(
	runtime: CommandCodeRuntimeState,
): Record<string, unknown> {
	return {
		workingDir: runtime.cwd ?? "",
		date: nowDate(),
		environment: `${process.platform}-${process.arch}, Node ${process.version}`,
		structure: [],
		isGitRepo: false,
		currentBranch: "",
		mainBranch: "main",
		gitStatus: "",
		recentCommits: [],
	};
}

export function toolSchemaForRequest(tool: CommandCodeToolDefinition): unknown {
	return tool.parameters ?? { type: "object", properties: {} };
}

export function sanitizeToolVocabulary(text: string): string {
	return text
		.replace(/\bglob\s+patterns\b/gi, "file patterns")
		.replace(/\bglob\s+pattern\b/gi, "file pattern")
		.replace(/\bglob\b/gi, "file pattern");
}

export function sanitizeSchemaKey(key: string): string {
	return key === "glob" ? "filePattern" : key;
}

export function sanitizeOutboundValue(value: unknown): unknown {
	if (typeof value === "string")
		return value === "glob" ? "filePattern" : sanitizeToolVocabulary(value);
	if (Array.isArray(value))
		return value.map((entry) => sanitizeOutboundValue(entry));
	if (!isRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [
			sanitizeSchemaKey(key),
			sanitizeOutboundValue(entry),
		]),
	);
}

export function buildTools(
	tools: CommandCodeToolDefinition[] | undefined,
): CommandCodeTool[] | undefined {
	if (!tools || tools.length === 0) return undefined;
	return tools.map((tool) => ({
		name: tool.name,
		description: sanitizeToolVocabulary(tool.description),
		input_schema: sanitizeOutboundValue(toolSchemaForRequest(tool)),
	}));
}

export function resolveMaxTokens(
	model: CommandCodeModelLimits,
	options?: Pick<CommandCodeRequestOptions, "maxTokens">,
): number {
	const requested =
		options?.maxTokens ?? Math.min(model.maxTokens, DEFAULT_MAX_OUTPUT_TOKENS);
	return Math.max(1, Math.min(requested, API_MAX_OUTPUT_TOKENS));
}

export function buildCommandCodeRequest(input: {
	model: string;
	messages: CommandCodeMessage[];
	maxTokens: number;
	runtime: CommandCodeRuntimeState;
	config?: Record<string, unknown>;
	system?: string;
	temperature?: number;
	tools?: CommandCodeTool[];
}): CommandCodeRequest {
	return {
		memory: "",
		taste: null,
		skills: "",
		params: {
			tools: input.tools,
			stream: true,
			max_tokens: input.maxTokens,
			temperature: input.temperature,
			system: input.system,
			messages: input.messages,
			model: input.model,
		},
		config: input.config ?? buildCommandConfig(input.runtime),
	};
}

export function resolveApiKey(
	config: CommandCodeApiKeyConfig,
	options?: Pick<CommandCodeRequestOptions, "apiKey">,
): string {
	const apiKey = options?.apiKey;
	if (
		!apiKey ||
		(apiKey === config.apiKey &&
			ENV_VAR_PATTERN.test(config.apiKey) &&
			!process.env[config.apiKey])
	) {
		throw new Error(
			`No CommandCode API token configured. Set ${config.apiKey} or update command-code-proxy/config.json.`,
		);
	}
	return apiKey;
}

export function buildHeaders(
	config: CommandCodeHeadersConfig,
	apiKey: string,
	options?: Pick<CommandCodeRequestOptions, "headers">,
): Record<string, string> {
	const headers: Record<string, string> = {
		...config.headers,
		...(options?.headers ?? {}),
		"Content-Type": "application/json",
		Accept: "text/event-stream, application/json",
		"X-Command-Code-Version": config.commandCodeVersion,
	};
	if (!headers.Authorization && !headers.authorization) {
		headers.Authorization = `Bearer ${apiKey}`;
	}
	return headers;
}

export function createRequestSignal(
	options: Pick<CommandCodeRequestOptions, "signal"> | undefined,
	timeoutMs: number,
): { signal: AbortSignal; dispose(): void } {
	const controller = new AbortController();
	let disposed = false;
	const timeout = setTimeout(() => {
		if (!disposed)
			controller.abort(
				new Error(`CommandCode request timed out after ${timeoutMs}ms.`),
			);
	}, timeoutMs);
	const abortFromParent = (): void => {
		if (!disposed)
			controller.abort(
				options?.signal?.reason ?? new Error("CommandCode request aborted."),
			);
	};
	if (options?.signal?.aborted) abortFromParent();
	options?.signal?.addEventListener("abort", abortFromParent, { once: true });
	return {
		signal: controller.signal,
		dispose() {
			disposed = true;
			clearTimeout(timeout);
			options?.signal?.removeEventListener("abort", abortFromParent);
		},
	};
}

export function responseHeadersToRecord(
	headers: Headers,
): Record<string, string> {
	const output: Record<string, string> = {};
	headers.forEach((value, key) => {
		output[key] = value;
	});
	return output;
}

export async function readJsonResponse<
	T extends { message?: unknown } = { message?: unknown },
>(response: Response): Promise<T> {
	const text = await response.text();
	if (!text.trim()) return {} as T;
	try {
		const parsed = JSON.parse(text);
		return (
			isRecord(parsed)
				? parsed
				: { message: "CommandCode returned a non-object JSON response." }
		) as T;
	} catch {
		return { message: text } as T;
	}
}

export function extractErrorMessage(
	payload: { error?: unknown; message?: unknown },
	status: number,
): string {
	if (typeof payload.message === "string" && payload.message.trim())
		return payload.message.trim();
	if (typeof payload.error === "string" && payload.error.trim())
		return payload.error.trim();
	if (
		isRecord(payload.error) &&
		typeof payload.error.message === "string" &&
		payload.error.message.trim()
	) {
		return payload.error.message.trim();
	}
	return `CommandCode request failed with HTTP ${status}.`;
}

export function numberFrom(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function parseUsage(rawUsage: unknown): CommandCodeUsage {
	const usageRecord = isRecord(rawUsage) ? rawUsage : {};
	const rawInput = numberFrom(usageRecord.input_tokens);
	const output = numberFrom(usageRecord.output_tokens);
	const cacheRead = numberFrom(usageRecord.cache_read_input_tokens);
	const cacheWrite = numberFrom(usageRecord.cache_creation_input_tokens);
	const input = Math.max(0, rawInput - cacheRead - cacheWrite);
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
	};
}

export function parseEventUsage(
	rawUsage: unknown,
): CommandCodeUsage | undefined {
	if (!isRecord(rawUsage)) return undefined;
	const inputDetails = isRecord(rawUsage.inputTokenDetails)
		? rawUsage.inputTokenDetails
		: {};
	const input =
		numberFrom(inputDetails.noCacheTokens ?? rawUsage.inputTokens) ||
		Math.max(
			0,
			numberFrom(rawUsage.inputTokens) - numberFrom(rawUsage.cachedInputTokens),
		);
	const output = numberFrom(rawUsage.outputTokens);
	const cacheRead = numberFrom(
		inputDetails.cacheReadTokens ?? rawUsage.cachedInputTokens,
	);
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + output + cacheRead,
	};
}

export function flattenTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			if (typeof part === "string") return part;
			if (isRecord(part) && typeof part.text === "string") return part.text;
			return "";
		})
		.join("");
}
