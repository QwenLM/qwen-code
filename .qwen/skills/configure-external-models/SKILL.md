---
name: configure-external-models
description: How to add external LLM API providers (Cursor, OpenRouter, etc.) to
  Qwen Code settings.json, including AuthType constraints and troubleshooting.
source: auto-skill
extracted_at: '2026-06-12T01:39:43.639Z'
---

# Configure External LLM API Providers

Use this skill when adding external model providers (Cursor API, OpenRouter,
local vLLM, etc.) to Qwen Code's `~/.qwen/settings.json`.

## Core Constraint: AuthType Keys

`modelProviders` keys **must** be valid `AuthType` enum values. There is no
free-form provider naming.

Valid keys:

| Key | AuthType enum | Description |
|-----|---------------|-------------|
| `openai` | `AuthType.USE_OPENAI` | OpenAI-compatible APIs |
| `anthropic` | `AuthType.USE_ANTHROPIC` | Anthropic API |
| `gemini` | `AuthType.USE_GEMINI` | Google GenAI |
| `vertex-ai` | `AuthType.USE_VERTEX_AI` | Google Vertex AI |
| `qwen-oauth` | `AuthType.QWEN_OAUTH` | Qwen OAuth (built-in) |

**Common mistake:** Using a custom key like `cursor`, `openrouter`, or
`local` — these are silently ignored because `getModelsForAuthType()` only
looks up by valid `AuthType` values. Models under invalid keys never appear
in `/model`.

## Adding an OpenAI-Compatible Provider

Cursor API, OpenRouter, local vLLM, and any OpenAI-compatible endpoint use
the `openai` key:

```jsonc
{
  "modelProviders": {
    "openai": [
      {
        "id": "my-local-model",
        "name": "My Local Model",
        "baseUrl": "http://localhost:8000/v1",
        "envKey": "LOCAL_API_KEY",
        "generationConfig": {
          "contextWindowSize": 131072
        }
      }
    ]
  },
  "env": {
    "LOCAL_API_KEY": "your-api-key-here"
  }
}
```

### Field Reference

| Field | Required | Description |
|-------|----------|-------------|
| `id` | Yes | Model ID sent to the API (e.g. `gpt-4o`, `claude-opus-4-8`) |
| `name` | Yes | Display name shown in `/model` picker |
| `baseUrl` | Yes (non-default) | API endpoint URL |
| `envKey` | Yes | Environment variable name holding the API key |
| `generationConfig.contextWindowSize` | No | Max context window in tokens |
| `generationConfig.timeout` | No | Request timeout in ms |
| `generationConfig.modalities` | No | `{ "image": true, "video": true }` |
| `generationConfig.extra_body` | No | Extra fields sent in the request body |
| `generationConfig.samplingParams` | No | vLLM-specific sampling parameters |

## Cursor Cloud Agent API — Not Directly Compatible

**Important:** Cursor's Cloud Agent API (`https://api.cursor.com/v1`) is **not**
OpenAI-compatible. It uses a proprietary agent/run structure:

- `POST /v1/agents` — create agent
- `POST /v1/agents/{id}/runs` — create run
- `GET /v1/agents/{id}/runs/{runId}/stream` — SSE stream

Qwen Code expects `/v1/chat/completions` (OpenAI chat completions protocol).
**Cursor API cannot be added directly to `modelProviders`.**

### Workarounds

1. **composer-api** (recommended): https://github.com/standardagents/composer-api
   - macOS: official signed app stores the Cursor API key locally
   - Linux: requires Cloudflare Worker deployment (legacy flow)
   - Exposes `/v1/chat/completions` proxy at `localhost:8787`

2. **OpenRouter** (simplest): https://openrouter.ai
   - Provides OpenAI-compatible access to Claude, GPT, and other models
   - No proxy needed; just set `baseUrl: "https://openrouter.ai/api/v1"`

3. **BYOKEY** (https://github.com/AprilNEA/BYOKEY): NOT suitable
   - Supports Claude, Codex, Gemini, Copilot, Qwen, etc.
   - Does NOT support Cursor Cloud Agent API

## Adding Multiple Providers

Mix different auth types in the same file:

```jsonc
{
  "modelProviders": {
    "openai": [
      { "id": "gpt-4o", "name": "GPT-4o", "baseUrl": "...", "envKey": "OPENAI_API_KEY" }
    ],
    "anthropic": [
      { "id": "claude-opus-4", "name": "Claude Opus 4", "baseUrl": "...", "envKey": "ANTHROPIC_API_KEY" }
    ]
  }
}
```

## Setting Default Model

```jsonc
{
  "model": {
    "name": "Qwen-Coder-35B"
  },
  "security": {
    "auth": {
      "selectedType": "openai"
    }
  }
}
```

- `model.name` — the `id` of the default model
- `security.auth.selectedType` — the provider key (`openai`, `anthropic`, etc.)

## Verifying Configuration

1. Restart Qwen Code (settings are read at startup)
2. Run `/model` — all models under valid AuthType keys should appear
3. If models are missing, check:
   - Is the provider key a valid AuthType value?
   - Did you restart Qwen Code after editing settings.json?
   - Is the `envKey` variable actually set?

## Testing API Connectivity

Use curl to verify the API responds before relying on Qwen Code:

```bash
curl -s --request GET \
  --url https://api.cursor.com/v1/models \
  -u "$CURSOR_API_KEY:" \
  | python3 -c "import json,sys; [print(m['id']) for m in json.load(sys.stdin).get('items',[])]"
```

## Common Pitfalls

1. **Wrong provider key** — `cursor` is not valid; use `openai` for
   OpenAI-compatible endpoints
2. **Not restarting** — settings.json is read at startup, not hot-reloaded
3. **Missing env var** — `envKey` must resolve to an actual environment
   variable; set it in `env` section of settings.json or in your shell profile
4. **Duplicate model IDs** — if two models share the same `id` + `baseUrl`,
   only the first one is registered (warning logged)
5. **contextWindowSize too large** — setting it larger than the actual model
   limit is safe; the API ignores excess. But be aware the actual limit may
   be smaller than configured.
6. **Cursor API not OpenAI-compatible** — Cursor Cloud Agent API uses agent/run
   protocol, not `/v1/chat/completions`. Cannot be added directly; needs a
   proxy like composer-api or use OpenRouter instead.
