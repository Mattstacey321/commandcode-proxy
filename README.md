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

Create `config.json` in the extension root. Example:

```json
{
  "enabled": true,
  "debug": false,
  "providerId": "command-code",
  "displayName": "Command Code",
  "upstreamUrl": "https://api.commandcode.dev",
  "apiKey": "YOUR_API_KEY",
  "commandCodeVersion": "auto",
  "commandCodeProvider": "commandcode",
  "requestTimeoutMs": 300000,
  "memory": "",
  "headers": {},
  "models": [
    {
      "id": "moonshotai/Kimi-K2.5",
      "name": "Kimi K2.5",
      "contextWindow": 262144,
      "maxTokens": 262144
    }
  ]
}
```

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | `boolean` | `true` | Toggle the provider on/off. |
| `debug` | `boolean` | `false` | Enable debug logging to a local file. |
| `providerId` | `string` | `"command-code"` | Internal provider identifier. |
| `displayName` | `string` | `"Command Code"` | Human-readable provider name. |
| `upstreamUrl` | `string` | `"https://api.commandcode.dev"` | Base URL for the CommandCode API. |
| `apiKey` | `string` | `""` | API key for authentication. |
| `commandCodeVersion` | `string` | `"auto"` | API version (or `"auto"` to detect from `package.json`). |
| `commandCodeProvider` | `string` | `"commandcode"` | Provider slug sent to the API. |
| `requestTimeoutMs` | `number` | `300000` | Request timeout in milliseconds (default 5 minutes). |
| `memory` | `string` | `""` | Optional memory/context string. |
| `headers` | `object` | `{}` | Extra HTTP headers to send with each request. |
| `models` | `array` | bundled defaults | Model catalog; uses bundled defaults when omitted. |

## OpenAI-Compatible Proxy

This extension includes a built-in, lightweight, un-dependency-burdened HTTP proxy that exposes CommandCode models via standard OpenAI-compatible endpoints (`/v1/chat/completions`, `/v1/models`, and `/v1/responses`).

### Configuration

You can configure the proxy inside your `config.json` via the optional `"proxy"` object:

```json
{
  "proxy": {
    "enabled": true,
    "host": "127.0.0.1",
    "port": 8787,
    "localApiKey": "my-secret-proxy-key",
    "upstreamAuth": "configured",
    "bodyLimitBytes": 1048576,
    "allowCors": false,
    "exposeReasoningInChat": false
  }
}
```

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | `boolean` | `false` | Enable/disable the local HTTP proxy. |
| `host` | `string` | `"127.0.0.1"` | Host interface to bind to. (Binding to non-loopback addresses requires `localApiKey` to be set for security). |
| `port` | `number` | `8787` | Port for the local proxy server. |
| `localApiKey` | `string` | `""` | If set, requests to `/v1/*` endpoints must provide this bearer token in the `Authorization` header. |
| `upstreamAuth` | `string` | `"configured"` | How to authenticate upstream: `"configured"` uses the extension's `apiKey`; `"forward-bearer"` forwards the incoming client token (rejected if `localApiKey` is configured). |
| `bodyLimitBytes` | `number` | `1048576` | Max size of incoming JSON request payloads (default 1MB). |
| `allowCors` | `boolean` | `false` | Enable Access-Control-Allow-Origin headers and OPTIONS preflights. |
| `exposeReasoningInChat`| `boolean`| `false` | Expose reasoning/thinking blocks in standard Chat completions. |

### Supported Endpoints

- **`GET /healthz`**: Unauthenticated health check. Returns `{"status":"ok"}`.
- **`GET /v1/models`**: Returns the list of configured models.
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
