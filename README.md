# command-code-proxy

Pi extension provider for [CommandCode](https://commandcode.dev/)'s native `/alpha/generate` API.

## Overview

This extension registers CommandCode as a model provider inside Pi.
It supports streaming completions, tool calling, reasoning/thinking levels, and configurable model catalogs via a local `config.json`.

## Installation

1. Clone or copy this extension into your Pi `agent/extensions/` directory (or any path Pi loads extensions from).
2. Install dependencies:
   ```bash
   npm install
   ```
3. Drop a `config.json` next to `package.json` (see **Configuration** below).
4. Restart Pi.

## Configuration

Create `config.json` in the extension root. All fields except `config.key` have sensible defaults and can be omitted.

### Minimal config

```json
{
  "$schema": "./config.schema.json",
  "config": {
    "key": "COMMAND_CODE_TOKEN"
  }
}
```

Set the `COMMAND_CODE_TOKEN` environment variable to your API key. Alternatively, embed the key directly (not recommended for version control).

### Full config

```json
{
  "$schema": "./config.schema.json",
  "enabled": true,
  "debug": false,
  "headers": {},
  "models": [
    {
      "id": "moonshotai/Kimi-K2.5",
      "name": "Kimi K2.5",
      "contextWindow": 262144,
      "maxTokens": 262144
    }
  ],
  "config": {
    "url": "https://api.commandcode.ai",
    "key": "COMMAND_CODE_TOKEN",
    "timeout": 300000,
    "version": "auto",
    "auth": "configured",
    "host": "127.0.0.1",
    "port": 8787,
    "authKey": "",
    "cors": false
  }
}
```

### Top-level fields

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | `boolean` | `true` | Enable or disable the proxy server. When `false`, the proxy will not start. |
| `debug` | `boolean` | `false` | Enable debug logging to a local file. |
| `headers` | `object` | `{}` | Global custom headers sent with every upstream request. |
| `models` | `array` | _(discovered)_ | Optional model overrides. See **Model Discovery** below. |
| `excludeModels` | `array` | `[]` | Model IDs to hide from `/v1/models`. Supports wildcard `*` at the end (e.g. `"gpt-*"`). |

### `config` object

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `url` | `string` | `"https://api.commandcode.ai"` | CommandCode API endpoint URL. |
| `key` | `string` | `"COMMAND_CODE_TOKEN"` | API key or environment variable name for upstream authentication. |
| `timeout` | `number` | `300000` | Request timeout in milliseconds (default: 5 minutes). |
| `version` | `string` | `"auto"` | CommandCode API version header. Use `"auto"` to detect from installed package. |
| `auth` | `string` | `"configured"` | Upstream auth mode: `"configured"` uses `key`; `"forward-bearer"` forwards the client's token. |
| `host` | `string` | `"127.0.0.1"` | Proxy server bind address. Non-loopback requires `authKey` to be set. |
| `port` | `number` | `8787` | Proxy server listen port. |
| `authKey` | `string` | `""` | Bearer token required to access the proxy. Leave empty for no auth. Can be an environment variable name. |
| `cors` | `boolean` | `false` | Allow cross-origin requests. Enables `Access-Control-Allow-Origin: *` header. |

### Environment variables

Both `config.key` and `config.authKey` support environment variable names. If the value looks like an env var name (e.g. `COMMAND_CODE_TOKEN`), it will be resolved from `process.env`. If the env var is not set, the literal string is used as-is.

### Body limit

The maximum incoming request body size is hardcoded to **1 MB**. This is a safety limit and is not configurable.

## Model Discovery

On startup, the proxy fetches available models from CommandCode's `/provider/v1/models` endpoint. This means you don't need to manually configure models — they're discovered automatically.

### How it works

1. **Fetch**: The proxy calls `{config.url}/provider/v1/models` using your API key.
2. **Merge**: If you have `models` in your config, they're treated as **overrides by model `id`**, not replacements.
3. **Fallback**: If discovery fails (no API key, network error, empty response), built-in defaults are used.

### Overriding specific models

You can override specific fields on discovered models without listing all models:

```json
{
  "$schema": "./config.schema.json",
  "config": {
    "key": "COMMAND_CODE_TOKEN"
  },
  "models": [
    {
      "id": "gpt-5.5",
      "reasoning": true,
      "maxTokens": 128000
    }
  ]
}
```

This discovers all models from CommandCode, then applies your override to `gpt-5.5`. All other models are included as-is.

### Adding custom models

You can also add models not in the discovery response:

```json
{
  "models": [
    {
      "id": "my-custom-model",
      "name": "My Custom Model",
      "reasoning": false,
      "contextWindow": 64000,
      "maxTokens": 4096
    }
  ]
}
```

If `my-custom-model` isn't found in discovery, it's added to the list with your specified values.

## OpenAI-Compatible Proxy

This extension includes a built-in, zero-dependency HTTP proxy that exposes CommandCode models via standard OpenAI-compatible endpoints (`/v1/chat/completions`, `/v1/models`, and `/v1/responses`).

### Supported Endpoints

- **`GET /healthz`**: Unauthenticated health check. Returns `{"status":"ok"}`.
- **`GET /v1/models`**: Returns the list of available models (discovered + overrides).
- **`POST /v1/chat/completions`**: Standard OpenAI Chat completions endpoint (supports streaming and tools/function calling).
- **`POST /v1/responses`**: OpenAI-compatible endpoint mapping to CommandCode response structures.

### Compatibility Limits

- **No Multimodal Content**: Requests containing images, audio, or files will return a `400 Bad Request` with an `unsupported_feature` error code.
- **No Logprobs**: `logprobs` and `top_logprobs` are not supported.
- **Single Choice Only**: Only `n: 1` is supported. Setting `n` to any other value is rejected.
- **Response Format**: `response_format` is not supported.

## Scripts

| Script | Command | Description |
|--------|---------|-------------|
| `typecheck` | `tsc --noEmit` | Type-check the codebase. |
| `build` | `npm run typecheck` | Build check (typecheck only). |
| `test` | `node --experimental-strip-types --test test/*.test.ts` | Run the test suite. |

## License

[MIT](LICENSE)
