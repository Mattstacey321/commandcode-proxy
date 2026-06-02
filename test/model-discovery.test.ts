import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { loadConfig, loadDiscoveredModels } from "../src/config.ts";
import type { Config, CommandCodeProviderModelConfig } from "../src/config.ts";

function tempExtensionRoot(): string {
	return mkdtempSync(join(tmpdir(), "command-code-proxy-discovery-"));
}

const MOCK_MODELS = {
	object: "list",
	data: [
		{
			id: "test-model-1",
			object: "model",
			created: 1234567890,
			owned_by: "command-code",
			name: "Test Model 1",
			context_length: 128000,
		},
		{
			id: "test-model-2",
			object: "model",
			created: 1234567890,
			owned_by: "command-code",
			name: "Test Model 2",
			context_length: 256000,
		},
		{
			id: "gpt-5.5",
			object: "model",
			created: 1234567890,
			owned_by: "command-code",
			name: "GPT 5.5",
			context_length: 200000,
		},
	],
};

let mockServer: Server;
let mockServerUrl: string;

function startMockServer(
	handler: (req: any, res: any) => void,
): Promise<string> {
	return new Promise((resolve) => {
		mockServer = createServer(handler);
		mockServer.listen(0, "127.0.0.1", () => {
			const addr = mockServer.address() as { address: string; port: number };
			mockServerUrl = `http://${addr.address}:${addr.port}`;
			resolve(mockServerUrl);
		});
	});
}

function stopMockServer(): Promise<void> {
	return new Promise((resolve) => {
		if (mockServer) {
			mockServer.close(() => resolve());
		} else {
			resolve();
		}
	});
}

function makeConfig(
	overrides: Partial<Config> & { config?: Record<string, unknown> } = {},
): Config {
	const base: Config = {
		enabled: true,
		debug: false,
		headers: {},
		models: [
			{
				id: "default-model",
				name: "Default Model",
				reasoning: false,
				input: ["text"],
				contextWindow: 128000,
				maxTokens: 8192,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
		config: {
			url: "http://127.0.0.1:1",
			key: "TEST_API_KEY",
			timeout: 5000,
			version: "1.0.0",
			auth: "configured",
			host: "127.0.0.1",
			port: 8787,
			authKey: "",
			cors: false,
		},
	};

	return {
		...base,
		...overrides,
		config: { ...base.config, ...(overrides.config ?? {}) },
	};
}

afterEach(async () => {
	await stopMockServer();
});

test("fetches and returns discovered models", async () => {
	const url = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(MOCK_MODELS));
	});

	process.env.TEST_API_KEY = "test-key";

	const config = makeConfig({ config: { url } });
	const warnings: string[] = [];
	const models = await loadDiscoveredModels(config, warnings);

	assert.ok(models.length >= 3);
	assert.equal(models[0].id, "test-model-1");
	assert.equal(models[0].name, "Test Model 1");
	assert.equal(models[0].contextWindow, 128000);
	assert.equal(models[0].importOwnership, "model-discovery");
	assert.equal(models[1].id, "test-model-2");
	assert.equal(models[2].id, "gpt-5.5");

	delete process.env.TEST_API_KEY;
});

test("merges local overrides with discovered models", async () => {
	const url = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(MOCK_MODELS));
	});

	process.env.TEST_API_KEY = "test-key";

	const config = makeConfig({
		config: { url },
		models: [
			{
				id: "gpt-5.5",
				name: "GPT 5.5 (Custom)",
				reasoning: true,
				input: ["text"],
				contextWindow: 500000,
				maxTokens: 128000,
				cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
			},
		],
	});

	const warnings: string[] = [];
	const models = await loadDiscoveredModels(config, warnings);

	// Should have all 3 discovered models
	assert.equal(models.length, 3);

	// gpt-5.5 should have overrides applied
	const gpt55 = models.find((m) => m.id === "gpt-5.5")!;
	assert.equal(gpt55.name, "GPT 5.5 (Custom)");
	assert.equal(gpt55.reasoning, true);
	assert.equal(gpt55.contextWindow, 500000);
	assert.equal(gpt55.maxTokens, 128000);

	// Other models should be unchanged
	const testModel1 = models.find((m) => m.id === "test-model-1")!;
	assert.equal(testModel1.name, "Test Model 1");
	assert.equal(testModel1.importOwnership, "model-discovery");

	delete process.env.TEST_API_KEY;
});

test("adds override-only models not in discovery", async () => {
	const url = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(MOCK_MODELS));
	});

	process.env.TEST_API_KEY = "test-key";

	const config = makeConfig({
		config: { url },
		models: [
			{
				id: "custom-only-model",
				name: "Custom Only",
				reasoning: false,
				input: ["text"],
				contextWindow: 64000,
				maxTokens: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});

	const warnings: string[] = [];
	const models = await loadDiscoveredModels(config, warnings);

	// Should have 3 discovered + 1 custom
	assert.equal(models.length, 4);
	assert.ok(models.some((m) => m.id === "custom-only-model"));
	assert.ok(models.some((m) => m.id === "test-model-1"));

	delete process.env.TEST_API_KEY;
});

test("falls back to configured models when no API key", async () => {
	const config = makeConfig({
		config: { key: "UNSET_ENV_VAR" },
	});

	// Ensure env var is not set
	delete process.env.UNSET_ENV_VAR;

	const warnings: string[] = [];
	const models = await loadDiscoveredModels(config, warnings);

	// Should return original configured models
	assert.equal(models.length, 1);
	assert.equal(models[0].id, "default-model");
	assert.ok(warnings.some((w) => w.includes("no API key")));
});

test("falls back to configured models when discovery returns empty", async () => {
	const url = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ object: "list", data: [] }));
	});

	process.env.TEST_API_KEY = "test-key";

	const config = makeConfig({ config: { url } });
	const warnings: string[] = [];
	const models = await loadDiscoveredModels(config, warnings);

	assert.equal(models.length, 1);
	assert.equal(models[0].id, "default-model");
	assert.ok(warnings.some((w) => w.includes("no models")));

	delete process.env.TEST_API_KEY;
});

test("falls back to configured models on network error", async () => {
	process.env.TEST_API_KEY = "test-key";

	const config = makeConfig({
		config: { url: "http://127.0.0.1:1" },
	});

	const warnings: string[] = [];
	const models = await loadDiscoveredModels(config, warnings);

	assert.equal(models.length, 1);
	assert.equal(models[0].id, "default-model");
	assert.ok(warnings.some((w) => w.includes("no models")));

	delete process.env.TEST_API_KEY;
});
