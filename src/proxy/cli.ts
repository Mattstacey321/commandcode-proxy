#!/usr/bin/env node --experimental-strip-types
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, loadDiscoveredModels } from "../config.ts";
import { startOpenAIProxy } from "./server.ts";

const EXTENSION_ROOT = dirname(
	dirname(dirname(fileURLToPath(import.meta.url))),
);

console.log(`Loading config from: ${EXTENSION_ROOT}/config.json`);
const { config, warnings } = loadConfig(EXTENSION_ROOT);

if (!config.enabled) {
	console.log(
		"OpenAI-compatible proxy is disabled by config (enabled: false). Exiting.",
	);
	process.exit(0);
}

const stdoutLogger = {
	debug: (event: string, details?: unknown) => {
		console.log(
			`[DEBUG] ${event}`,
			details ? JSON.stringify(details, null, 2) : "",
		);
	},
	warn: (event: string, details?: unknown) => {
		console.warn(
			`[WARN] ${event}`,
			details ? JSON.stringify(details, null, 2) : "",
		);
	},
	error: (event: string, details?: unknown) => {
		console.error(
			`[ERROR] ${event}`,
			details ? JSON.stringify(details, null, 2) : "",
		);
	},
} as any;

console.log("Discovering models from CommandCode API...");
try {
	config.models = await loadDiscoveredModels(config, warnings);
} catch (error) {
	console.warn(
		"[WARN] Model discovery failed, using configured models:",
		error instanceof Error ? error.message : error,
	);
}

for (const warning of warnings) {
	console.warn(`[WARN] Config warning: ${warning}`);
}

console.log(`Starting OpenAI Proxy...`);
try {
	const proxy = startOpenAIProxy(config, {}, stdoutLogger);
	await new Promise<void>((resolve) => proxy.server.once("listening", resolve));
	const addr = proxy.server.address() as { address: string; port: number };
	console.log(`\n============================================================`);
	console.log(
		`OpenAI Proxy is listening at http://${addr.address}:${addr.port}`,
	);
	console.log(`Press Ctrl+C to stop.`);
	console.log(`============================================================\n`);
} catch (error) {
	console.error("Failed to start proxy:", error);
	process.exit(1);
}
