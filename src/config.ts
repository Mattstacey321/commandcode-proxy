import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import {
	stringOr,
	booleanOr,
	optionalString,
	optionalBoolean,
	numberOr,
	stringRecordOr,
	recordOr,
	capabilitiesOr,
	inputOr,
	outputOr,
	costOr,
	thinkingLevelMapOr,
	isRecord,
	type ThinkingLevelMap,
	type OutputModality,
	type CapabilityFlags,
} from "./utils.ts";

export const COMMAND_CODE_API = "command-code-alpha" as const;

export interface CommandCodeModelCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface CommandCodeProviderModelConfig {
	id: string;
	name: string;
	api?: typeof COMMAND_CODE_API;
	baseUrl?: string;
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	input: ("text" | "image")[];
	output?: OutputModality[];
	capabilities?: CapabilityFlags;
	cost: CommandCodeModelCost;
	contextWindow: number;
	maxTokens: number;
	headers?: Record<string, string>;
	compat?: Record<string, unknown>;
	isFree?: boolean;
	importOwnership?: "model-discovery" | "manual" | string;
}

export interface ProviderConfig {
	url: string;
	key: string;
	timeout: number;
	version: string;
	auth: "configured" | "forward-bearer";
	host: string;
	port: number;
	authKey: string;
	cors: boolean;
}

export interface Config {
	enabled: boolean;
	debug: boolean;
	headers: Record<string, string>;
	excludeModels: string[];
	models: CommandCodeProviderModelConfig[];
	config: ProviderConfig;
}

export interface ConfigLoadResult {
	config: Config;
	warnings: string[];
}

type RawModel = Record<string, unknown>;

const FALLBACK_COMMAND_CODE_VERSION = "0.25.1";
const COMMAND_CODE_VERSION_AUTO = "auto";
const PACKAGE_JSON = "package.json";

const require = createRequire(import.meta.url);

const DEFAULT_MODEL_DEFAULTS = {
	reasoning: false,
	input: ["text"] as Array<"text" | "image">,
	contextWindow: 128_000,
	maxTokens: 8_192,
	cost: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
	},
} satisfies Omit<CommandCodeProviderModelConfig, "id" | "name">;

const OPENAI_REASONING_MAP = {
	off: "none",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: null,
} satisfies ThinkingLevelMap;
const ANTHROPIC_REASONING_MAP = {
	off: "disabled",
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: null,
} satisfies ThinkingLevelMap;
const ANTHROPIC_OPUS_4_7_REASONING_MAP = {
	...ANTHROPIC_REASONING_MAP,
	xhigh: "xhigh",
} satisfies ThinkingLevelMap;
const ANTHROPIC_OPUS_4_6_REASONING_MAP = {
	...ANTHROPIC_REASONING_MAP,
	xhigh: "max",
} satisfies ThinkingLevelMap;
const COMMAND_CODE_AUTO_REASONING_MAP = {
	off: "off",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: null,
} satisfies ThinkingLevelMap;

const DEFAULT_RAW_MODELS: RawModel[] = [
	{
		id: "moonshotai/Kimi-K2.5",
		name: "Kimi K2.5",
		reasoning: false,
		contextWindow: 262144,
		maxTokens: 262144,
		cost: { input: 0.6, output: 3, cacheRead: 0.1, cacheWrite: 0 },
	},
	{
		id: "moonshotai/Kimi-K2.6",
		name: "Kimi K2.6",
		reasoning: false,
		contextWindow: 262144,
		maxTokens: 262144,
		cost: { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0 },
	},
	{
		id: "deepseek/deepseek-v4-pro",
		name: "DeepSeek V4 Pro",
		reasoning: true,
		thinkingLevelMap: COMMAND_CODE_AUTO_REASONING_MAP,
		contextWindow: 1048576,
		maxTokens: 393216,
		cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
	},
	{
		id: "Qwen/Qwen3.6-Plus",
		name: "Qwen 3.6 Plus",
		reasoning: true,
		thinkingLevelMap: COMMAND_CODE_AUTO_REASONING_MAP,
		contextWindow: 1000000,
		maxTokens: 65536,
		cost: { input: 0.5, output: 3, cacheRead: 0.1, cacheWrite: 0 },
	},
	{
		id: "gpt-5.5",
		name: "GPT 5.5",
		reasoning: true,
		thinkingLevelMap: OPENAI_REASONING_MAP,
		contextWindow: 922000,
		maxTokens: 128000,
		cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
	},
	{
		id: "gpt-5.3-codex",
		name: "GPT 5.3 Codex",
		reasoning: true,
		thinkingLevelMap: OPENAI_REASONING_MAP,
		contextWindow: 272000,
		maxTokens: 128000,
		cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
	},
	{
		id: "claude-sonnet-4-6",
		name: "Claude Sonnet 4.6",
		reasoning: true,
		thinkingLevelMap: ANTHROPIC_REASONING_MAP,
		contextWindow: 1000000,
		maxTokens: 64000,
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	},
	{
		id: "claude-opus-4-7",
		name: "Claude Opus 4.7",
		reasoning: true,
		thinkingLevelMap: ANTHROPIC_OPUS_4_7_REASONING_MAP,
		contextWindow: 1000000,
		maxTokens: 128000,
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	},
	{
		id: "claude-opus-4-6",
		name: "Claude Opus 4.6",
		reasoning: true,
		thinkingLevelMap: ANTHROPIC_OPUS_4_6_REASONING_MAP,
		contextWindow: 1000000,
		maxTokens: 128000,
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	},
	{
		id: "zai-org/GLM-5.1",
		name: "GLM 5.1",
		reasoning: false,
		contextWindow: 200000,
		maxTokens: 131072,
		cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
	},
	{
		id: "zai-org/GLM-5",
		name: "GLM 5",
		reasoning: false,
		contextWindow: 204800,
		maxTokens: 131072,
		cost: { input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 0 },
	},
];

function modelDefaultsFrom(
	raw: Record<string, unknown>,
): Omit<CommandCodeProviderModelConfig, "id" | "name"> {
	const defaults = isRecord(raw.modelDefaults) ? raw.modelDefaults : {};
	return {
		api: COMMAND_CODE_API,
		baseUrl: optionalString(defaults.baseUrl),
		reasoning: booleanOr(defaults.reasoning, DEFAULT_MODEL_DEFAULTS.reasoning),
		thinkingLevelMap: thinkingLevelMapOr(defaults.thinkingLevelMap),
		input: inputOr(defaults.input, DEFAULT_MODEL_DEFAULTS.input),
		output: outputOr(defaults.output),
		capabilities: capabilitiesOr(defaults.capabilities),
		contextWindow: numberOr(
			defaults.contextWindow,
			DEFAULT_MODEL_DEFAULTS.contextWindow,
		),
		maxTokens: numberOr(defaults.maxTokens, DEFAULT_MODEL_DEFAULTS.maxTokens),
		cost: costOr(defaults.cost, DEFAULT_MODEL_DEFAULTS.cost),
		headers: stringRecordOr(defaults.headers),
		compat: recordOr(defaults.compat) as Record<string, unknown> | undefined,
		isFree: optionalBoolean(defaults.isFree, undefined),
		importOwnership: optionalString(defaults.importOwnership),
	};
}

function normalizeModel(
	rawModel: unknown,
	defaults: Omit<CommandCodeProviderModelConfig, "id" | "name">,
): CommandCodeProviderModelConfig | null {
	if (!isRecord(rawModel)) return null;
	const id = stringOr(rawModel.id, "");
	if (!id) return null;
	const model: CommandCodeProviderModelConfig = {
		id,
		name: stringOr(rawModel.name, id),
		api: COMMAND_CODE_API,
		baseUrl: optionalString(rawModel.baseUrl) ?? defaults.baseUrl,
		reasoning: booleanOr(rawModel.reasoning, defaults.reasoning),
		thinkingLevelMap: thinkingLevelMapOr(
			rawModel.thinkingLevelMap,
			defaults.thinkingLevelMap,
		),
		input: inputOr(rawModel.input, defaults.input),
		output: outputOr(rawModel.output, defaults.output),
		capabilities: capabilitiesOr(rawModel.capabilities, defaults.capabilities),
		contextWindow: numberOr(rawModel.contextWindow, defaults.contextWindow),
		maxTokens: numberOr(rawModel.maxTokens, defaults.maxTokens),
		cost: costOr(rawModel.cost, defaults.cost),
		headers: stringRecordOr(rawModel.headers, defaults.headers),
		compat: recordOr(
			rawModel.compat,
			defaults.compat as Record<string, unknown> | undefined,
		) as Record<string, unknown> | undefined,
		isFree: optionalBoolean(rawModel.isFree, defaults.isFree),
		importOwnership:
			optionalString(rawModel.importOwnership) ?? defaults.importOwnership,
	};

	for (const key of [
		"baseUrl",
		"thinkingLevelMap",
		"output",
		"capabilities",
		"headers",
		"compat",
		"isFree",
		"importOwnership",
	] as const) {
		if (model[key] === undefined) delete model[key];
	}
	return model;
}

function readRawConfig(
	extensionRoot: string,
	warnings: string[],
): Record<string, unknown> {
	try {
		const parsed = JSON.parse(
			readFileSync(join(extensionRoot, "config.json"), "utf-8"),
		);
		if (isRecord(parsed)) return parsed;
		warnings.push("config.json root must be an object; using defaults.");
	} catch (error) {
		warnings.push(
			`Unable to read config.json; using defaults: ${error instanceof Error ? error.message : "unknown error"}`,
		);
	}
	return {};
}

function resolveConfigPath(extensionRoot: string, pathValue: string): string {
	return isAbsolute(pathValue) ? pathValue : resolve(extensionRoot, pathValue);
}

function defaultModelsJsonPath(extensionRoot: string): string {
	return resolve(extensionRoot, "..", "..", "models.json");
}

function packageVersionFrom(path: string): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8"));
		return isRecord(parsed) ? optionalString(parsed.version) : undefined;
	} catch {
		return undefined;
	}
}

function commandCodePackageCandidates(extensionRoot: string): string[] {
	const candidates = new Set<string>();
	try {
		candidates.add(require.resolve("command-code/package.json"));
	} catch {
		// command-code is optional; direct provider requests still work without the CLI package.
	}

	candidates.add(
		resolve(extensionRoot, "node_modules", "command-code", PACKAGE_JSON),
	);
	candidates.add(
		resolve(extensionRoot, "..", "node_modules", "command-code", PACKAGE_JSON),
	);
	candidates.add(
		resolve(
			extensionRoot,
			"..",
			"..",
			"node_modules",
			"command-code",
			PACKAGE_JSON,
		),
	);

	if (process.env.APPDATA) {
		candidates.add(
			resolve(
				process.env.APPDATA,
				"npm",
				"node_modules",
				"command-code",
				PACKAGE_JSON,
			),
		);
	}
	if (process.env.NPM_CONFIG_PREFIX) {
		candidates.add(
			resolve(
				process.env.NPM_CONFIG_PREFIX,
				"node_modules",
				"command-code",
				PACKAGE_JSON,
			),
		);
		candidates.add(
			resolve(
				process.env.NPM_CONFIG_PREFIX,
				"lib",
				"node_modules",
				"command-code",
				PACKAGE_JSON,
			),
		);
	}

	const home = homedir();
	if (home) {
		candidates.add(
			resolve(
				home,
				".npm-global",
				"lib",
				"node_modules",
				"command-code",
				PACKAGE_JSON,
			),
		);
		candidates.add(
			resolve(
				home,
				".local",
				"share",
				"npm",
				"lib",
				"node_modules",
				"command-code",
				PACKAGE_JSON,
			),
		);
		candidates.add(
			resolve(
				home,
				"AppData",
				"Roaming",
				"npm",
				"node_modules",
				"command-code",
				PACKAGE_JSON,
			),
		);
	}

	const executableDir = dirname(process.execPath);
	candidates.add(
		resolve(executableDir, "node_modules", "command-code", PACKAGE_JSON),
	);
	candidates.add(
		resolve(
			executableDir,
			"..",
			"lib",
			"node_modules",
			"command-code",
			PACKAGE_JSON,
		),
	);

	return [...candidates];
}

function detectCommandCodeVersion(extensionRoot: string): string | undefined {
	for (const candidate of commandCodePackageCandidates(extensionRoot)) {
		if (!existsSync(candidate)) continue;
		const version = packageVersionFrom(candidate);
		if (version) return version;
	}
	return undefined;
}

function resolveCommandCodeVersion(
	raw: Record<string, unknown>,
	extensionRoot: string,
	warnings: string[],
): string {
	const configured = optionalString(raw.commandCodeVersion);
	if (configured && configured.toLowerCase() !== COMMAND_CODE_VERSION_AUTO)
		return configured;

	const detected = detectCommandCodeVersion(extensionRoot);
	if (detected) return detected;

	if (configured?.toLowerCase() === COMMAND_CODE_VERSION_AUTO) {
		warnings.push(
			`commandCodeVersion is auto, but the CommandCode CLI package was not found; using fallback ${FALLBACK_COMMAND_CODE_VERSION}.`,
		);
	}
	return FALLBACK_COMMAND_CODE_VERSION;
}

function readModelsJsonProvider(
	raw: Record<string, unknown>,
	extensionRoot: string,
	providerId: string,
	warnings: string[],
): Record<string, unknown> | undefined {
	const configuredPath = optionalString(raw.modelsJsonPath);
	const modelsJsonPath = configuredPath
		? resolveConfigPath(extensionRoot, configuredPath)
		: defaultModelsJsonPath(extensionRoot);
	if (!existsSync(modelsJsonPath)) {
		if (configuredPath)
			warnings.push(`modelsJsonPath does not exist: ${modelsJsonPath}`);
		return undefined;
	}

	try {
		const parsed = JSON.parse(readFileSync(modelsJsonPath, "utf-8"));
		if (!isRecord(parsed) || !isRecord(parsed.providers)) return undefined;
		const provider = parsed.providers[providerId];
		return isRecord(provider) ? provider : undefined;
	} catch (error) {
		warnings.push(
			`Unable to read models.json provider metadata: ${error instanceof Error ? error.message : "unknown error"}`,
		);
		return undefined;
	}
}

function normalizeModelList(
	rawModels: unknown,
	defaults: Omit<CommandCodeProviderModelConfig, "id" | "name">,
): CommandCodeProviderModelConfig[] {
	if (!Array.isArray(rawModels)) return [];
	return rawModels
		.map((model) => normalizeModel(model, defaults))
		.filter((model): model is CommandCodeProviderModelConfig => model !== null);
}

const KNOWN_TOP_LEVEL_KEYS = new Set([
	"enabled",
	"debug",
	"models",
	"excludeModels",
	"config",
	"providerId",
	"displayName",
	"modelsJsonPath",
	"commandCodeVersion",
	"upstreamUrl",
	"apiKey",
	"requestTimeoutMs",
	"headers",
	"memory",
	"commandCodeProvider",
	"proxy",
	"modelDefaults",
]);

function parseConfig(
	raw: Record<string, unknown>,
	warnings: string[],
): ProviderConfig {
	const rawConfig = isRecord(raw.config) ? raw.config : {};
	const auth =
		rawConfig.auth === "forward-bearer" ? "forward-bearer" : "configured";
	const authKey =
		typeof rawConfig.authKey === "string" ? rawConfig.authKey : "";

	// Validate forward-bearer + authKey combination
	if (auth === "forward-bearer" && authKey) {
		warnings.push(
			"config.auth is 'forward-bearer' while config.authKey is also set — this combination is rejected at startup to prevent forwarding the local proxy credential upstream.",
		);
	}

	return {
		url: stringOr(rawConfig.url, "https://api.commandcode.ai"),
		key: stringOr(rawConfig.key, "COMMAND_CODE_TOKEN"),
		timeout: numberOr(rawConfig.timeout, 300_000),
		version: stringOr(rawConfig.version, ""),
		auth,
		host: stringOr(rawConfig.host, "127.0.0.1"),
		port: numberOr(rawConfig.port, 8787),
		authKey,
		cors: booleanOr(rawConfig.cors, false),
	};
}

function warnUnknownKeys(
	raw: Record<string, unknown>,
	knownKeys: Set<string>,
	path: string,
	warnings: string[],
): void {
	for (const key of Object.keys(raw)) {
		if (!knownKeys.has(key)) {
			warnings.push(`Unknown key ${path ? path + "." : ""}${key}`);
		}
	}
}

// ── Model discovery from /provider/v1/models ───────────────────────────────

interface CommandCodeApiModel {
	id: string;
	object: string;
	created: number;
	owned_by: string;
	name?: string;
	context_length?: number;
}

interface CommandCodeApiModelList {
	object: string;
	data: CommandCodeApiModel[];
}

async function fetchDiscoveredModels(
	baseUrl: string,
	apiKey: string,
	headers: Record<string, string>,
	timeout: number,
): Promise<CommandCodeApiModel[]> {
	const url = `${baseUrl.replace(/\/+$/, "")}/provider/v1/models`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeout);
	try {
		const response = await fetch(url, {
			headers: {
				...headers,
				Authorization: `Bearer ${apiKey}`,
			},
			signal: controller.signal,
		});
		if (!response.ok) return [];
		const parsed = (await response.json()) as CommandCodeApiModelList;
		return Array.isArray(parsed.data) ? parsed.data : [];
	} catch {
		return [];
	} finally {
		clearTimeout(timer);
	}
}

function discoveredModelToConfig(
	model: CommandCodeApiModel,
	defaults: Omit<CommandCodeProviderModelConfig, "id" | "name">,
): CommandCodeProviderModelConfig {
	return {
		id: model.id,
		name: model.name ?? model.id,
		api: COMMAND_CODE_API,
		reasoning: defaults.reasoning,
		input: defaults.input,
		contextWindow: model.context_length ?? defaults.contextWindow,
		maxTokens: defaults.maxTokens,
		cost: defaults.cost,
		importOwnership: "model-discovery",
	};
}

function mergeModelLists(
	discovered: CommandCodeProviderModelConfig[],
	overrides: Map<string, Partial<CommandCodeProviderModelConfig>>,
	defaults: Omit<CommandCodeProviderModelConfig, "id" | "name">,
): CommandCodeProviderModelConfig[] {
	const merged = discovered.map((model) => {
		const override = overrides.get(model.id);
		if (!override) return model;
		return normalizeModel({ ...model, ...override }, defaults) ?? model;
	});
	// Add override-only models that weren't discovered
	for (const [id, override] of overrides) {
		if (!merged.some((m) => m.id === id)) {
			const normalized = normalizeModel({ id, ...override }, defaults);
			if (normalized) merged.push(normalized);
		}
	}
	return merged;
}

export async function loadDiscoveredModels(
	config: Config,
	warnings: string[],
): Promise<CommandCodeProviderModelConfig[]> {
	const apiKey = resolveConfigApiKey(config);
	if (!apiKey) {
		warnings.push("Cannot fetch discovered models: no API key configured.");
		return config.models;
	}

	const discovered = await fetchDiscoveredModels(
		config.config.url,
		apiKey,
		config.headers,
		config.config.timeout,
	);

	if (discovered.length === 0) {
		warnings.push(
			"Model discovery returned no models; using configured/fallback models.",
		);
		return config.models;
	}

	const defaults = DEFAULT_MODEL_DEFAULTS;
	const discoveredConfigs = discovered.map((m) =>
		discoveredModelToConfig(m, defaults),
	);

	// Build override map from user-configured models
	const overrides = new Map<string, Partial<CommandCodeProviderModelConfig>>();
	for (const model of config.models) {
		if (model.importOwnership !== "model-discovery") {
			overrides.set(model.id, model);
		}
	}

	return mergeModelLists(discoveredConfigs, overrides, defaults);
}

function resolveConfigApiKey(config: Config): string | undefined {
	const raw = config.config.key;
	if (/^[A-Z_][A-Z0-9_]*$/.test(raw)) {
		return process.env[raw] ?? undefined;
	}
	return raw;
}

const KNOWN_CONFIG_KEYS = new Set([
	"url",
	"key",
	"timeout",
	"version",
	"auth",
	"host",
	"port",
	"authKey",
	"cors",
]);

export function loadConfig(extensionRoot: string): ConfigLoadResult {
	const warnings: string[] = [];
	const raw = readRawConfig(extensionRoot, warnings);

	// Warn on unknown top-level keys
	warnUnknownKeys(raw, KNOWN_TOP_LEVEL_KEYS, "", warnings);

	// Warn on unknown config keys
	const rawConfig = isRecord(raw.config) ? raw.config : {};
	warnUnknownKeys(rawConfig, KNOWN_CONFIG_KEYS, "config", warnings);

	// Support legacy proxy config for migration
	if (isRecord(raw.proxy)) {
		warnings.push(
			"Legacy 'proxy' object detected. Please migrate to 'config' object. See config.schema.json for the new structure.",
		);
	}

	const providerId = stringOr(raw.providerId, "command-code");
	const modelsJsonProvider = readModelsJsonProvider(
		raw,
		extensionRoot,
		providerId,
		warnings,
	);
	const defaults = modelDefaultsFrom(raw);
	const modelsJsonModels = normalizeModelList(
		modelsJsonProvider?.models,
		defaults,
	);
	const configModels = normalizeModelList(
		Array.isArray(raw.models) ? raw.models : DEFAULT_RAW_MODELS,
		defaults,
	);
	const models = modelsJsonModels.length > 0 ? modelsJsonModels : configModels;

	if (models.length === 0) {
		warnings.push(
			"No valid models were configured; using the default CommandCode model list.",
		);
		models.push(...normalizeModelList(DEFAULT_RAW_MODELS, defaults));
	}

	// Merge legacy fields into config for backward compatibility
	if (!rawConfig.url && raw.upstreamUrl) {
		rawConfig.url = raw.upstreamUrl;
	}
	if (!rawConfig.key && raw.apiKey) {
		rawConfig.key = raw.apiKey;
	}
	if (!rawConfig.timeout && raw.requestTimeoutMs) {
		rawConfig.timeout = raw.requestTimeoutMs;
	}

	// Resolve command code version
	const version = resolveCommandCodeVersion(raw, extensionRoot, warnings);
	if (!rawConfig.version || rawConfig.version === "auto") {
		rawConfig.version = version;
	}

	return {
		config: {
			enabled: booleanOr(raw.enabled, true),
			debug: booleanOr(raw.debug, false),
			headers: stringRecordOr(raw.headers, {}) ?? {},
			excludeModels: Array.isArray(raw.excludeModels)
				? raw.excludeModels.filter((m): m is string => typeof m === "string")
				: [],
			models,
			config: parseConfig({ ...raw, config: rawConfig }, warnings),
		},
		warnings,
	};
}
