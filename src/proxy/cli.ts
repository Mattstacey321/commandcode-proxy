#!/usr/bin/env node --experimental-strip-types
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.ts";
import { startOpenAIProxy } from "./server.ts";

const EXTENSION_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

console.log(`Loading config from: ${EXTENSION_ROOT}/config.json`);
const { config, warnings } = loadConfig(EXTENSION_ROOT);

for (const warning of warnings) {
  console.warn(`[WARN] Config warning: ${warning}`);
}

if (!config.proxy.enabled) {
  console.log("Note: config.proxy.enabled was false in config.json. Overriding to true for CLI testing.");
  config.proxy.enabled = true;
}

const stdoutLogger = {
  debug: (event: string, details?: unknown) => {
    console.log(`[DEBUG] ${event}`, details ? JSON.stringify(details, null, 2) : "");
  },
  warn: (event: string, details?: unknown) => {
    console.warn(`[WARN] ${event}`, details ? JSON.stringify(details, null, 2) : "");
  },
  error: (event: string, details?: unknown) => {
    console.error(`[ERROR] ${event}`, details ? JSON.stringify(details, null, 2) : "");
  },
} as any;

console.log(`Starting OpenAI Proxy for provider "${config.displayName}"...`);
try {
  const proxy = startOpenAIProxy(config, config.proxy, {}, stdoutLogger);
  await new Promise<void>((resolve) => proxy.server.once("listening", resolve));
  const addr = proxy.server.address() as { address: string; port: number };
  console.log(`\n============================================================`);
  console.log(`OpenAI Proxy is listening at http://${addr.address}:${addr.port}`);
  console.log(`Press Ctrl+C to stop.`);
  console.log(`============================================================\n`);
} catch (error) {
  console.error("Failed to start proxy:", error);
  process.exit(1);
}
