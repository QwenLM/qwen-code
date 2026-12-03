# Model Providers

Qwen Code allows you to configure multiple model providers through the `modelProviders` setting in your `settings.json`. This enables you to switch between different AI models and providers using the `/model` command.

## Overview

Use `modelProviders` to declare models per provider id that the `/model` picker can switch between. Each key is a provider id and its value is **an array of model definitions** (`ModelConfig[]`). For built-in providers the key must be a valid auth type (`openai`, `anthropic`, `gemini`, `vertex-ai`); a custom provider id (e.g. `idealab`) is allowed as long as you map it to a protocol via the top-level [`providerProtocol`](#custom-provider-ids-providerprotocol) setting. Each model entry requires an `id`; `envKey` is **optional and recommended** (when omitted, it falls back to the auth type's default env key, e.g. `OPENAI_API_KEY` for `openai`), with optional `name`, `description`, `baseUrl`, and `generationConfig`. Credentials are never persisted in settings; the runtime reads them from `process.env[envKey]`. Legacy free Qwen OAuth models remain hard-coded and cannot be overridden.

> [!note]
>
> Earlier previews wrapped each provider's models in a `{ "protocol": ..., "models": [...] }` object. That shape has been reverted — the current value is the bare `ModelConfig[]` array shown throughout this page. A wrapped entry in an already-migrated (`$version: 4`) settings file is silently skipped, so update any old configs to the array form.

> [!note]
>
> Configure API-key providers through `modelProviders`, then select them with `/model`. For Qwen account sign-in, choose [**Qwen Account with Subscription**](https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli) in `/auth`; no API key or manual `modelProviders` configuration is needed. Use `/model` to choose from the models available with your subscription. See [Authentication](./auth.md) for sign-in instructions.

> [!note]
>
> **Model uniqueness:** Models are identified by their effective API protocol, `id`, and configured `baseUrl`. You can define the same model and URL with both `wireApi: "chat-completions"` and `wireApi: "responses"`, or use different URLs for the same model and API. If entries share all three values, the first occurrence wins and subsequent duplicates are skipped with a warning.

> [!note]
>
> **Hot reload vs. restart:** `modelProviders` edits in `settings.json` are picked up by a running interactive session without a restart (the file watcher debounces ~300ms; reopen `/model` to see new entries, the current selection is kept). Changing the active model's `wireApi` creates a different route; select that route explicitly or restart to use it. Invalid API edits leave the prior registry usable. `providerProtocol` is read once at startup and **requires a restart**.

### Image generation routes

Set `supportsImageGeneration: true` when a route can be used by the built-in
`image_gen` tool. This capability is independent from image input support such
as `capabilities.vision` or `generationConfig.modalities.image`.

Use `imageOnly: true` when the route is dedicated to image generation and must
not appear in ordinary model selectors. For backward compatibility,
`imageOnly: true` also implies image-generation capability, so existing settings
do not need to be migrated.

A dual-role route can be selected both as the main model and through
`/model --image`:

```json
{
  "modelProviders": {
    "openai": [
      {
        "id": "omni-model",
        "envKey": "MODEL_API_KEY",
        "baseUrl": "https://gateway.example.com/model-api",
        "supportsImageGeneration": true
      }
    ]
  }
}
```

A dedicated image route sets both fields. The legacy form with only
`imageOnly: true` remains valid:

```json
{
  "id": "image-model",
  "envKey": "MODEL_API_KEY",
  "baseUrl": "https://images.example.com/api/v1",
  "supportsImageGeneration": true,
  "imageOnly": true
}
```

The selected route must declare an explicit HTTPS `baseUrl` and a non-empty
`envKey`. Image generation uses the same endpoint and credential as the route;
if chat and image generation require different endpoints or credentials,
configure two routes instead.

See [Image Generation](../features/image-generation.md) for selecting the
image model and generating images in the terminal or Web Shell.

### Live Voice routes

Set `realtimeOnly: true` on a route that speaks the DashScope Realtime
(speech-to-speech) protocol. Such a route is never offered as a chat, fast,
vision, voice or image model; it can only be chosen as the Live Voice model
through `experimental.liveVoice.model` (a `modelId`, or `provider:modelId` when
the same id exists under more than one provider).

```json
{
  "modelProviders": {
    "openai": [
      {
        "id": "qwen3.5-omni-plus-realtime",
        "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "envKey": "DASHSCOPE_API_KEY",
        "realtimeOnly": true
      }
    ]
  },
  "experimental": {
    "liveVoice": {
      "enabled": true,
      "model": "qwen3.5-omni-plus-realtime",
      "voice": "Tina"
    }
  }
}
```

When the selected model names a `realtimeOnly` route, Live Voice reads the API
key through the route's `envKey` (process environment first, then the `env`
block of `settings.json`) and derives the WebSocket endpoint from its `baseUrl`
(`https://<host>/compatible-mode/v1` becomes `wss://<host>/api-ws/v1/realtime`).
The route must declare both `baseUrl` and `envKey`, and the host must be a
DashScope endpoint.

Two rules are deliberate:

- Workspace settings are never consulted, only user- and system-level ones. A
  project's `.qwen/settings.json` cannot add or redirect a Live Voice route.
- A **bare** `modelId` that matches no `realtimeOnly` route uses the
  free-standing `experimental.liveVoice.endpoint` and
  `experimental.liveVoice.apiKey` fields as before, so existing setups keep
  working unchanged. A `provider:modelId` selector whose provider exists but
  has no such route is an error instead: a deleted or mistyped route never
  falls back to a stored key silently.
- While a route is selected, `experimental.liveVoice.apiKey` and
  `experimental.liveVoice.endpoint` are unused, and the setup API refuses to
  store new ones.

On the free-standing path the Web Shell's Qwen Live settings set the endpoint
and model directly. Enter the OpenAI-compatible base URL of the region or
dedicated domain your key belongs to, such as
`https://dashscope-intl.aliyuncs.com/compatible-mode/v1`; left empty, Live uses
Beijing (`https://dashscope.aliyuncs.com/compatible-mode/v1`), and a key from
elsewhere is rejected with `401`. The base URL is stored as entered and
converted to `wss://<host>/api-ws/v1/realtime` when a call starts; the host must
be a DashScope or `*.maas.aliyuncs.com` endpoint. While Live Voice is on, a new
endpoint is checked with a Realtime handshake before it is saved.

See [Qwen Live](../features/qwen-live.md) for enabling and using Live Voice in
the Web Shell.

## Override reasoning capabilities

Set `capabilities.reasoning` on a model entry to override its reasoning format,
offered effort tiers and default. Known models inherit omitted fields from the
provider catalog at the selected endpoint; for example,
`"capabilities": { "reasoning": { "defaultEffort": "medium" } }` makes a
DashScope `qwen3.8-max` route use medium when no explicit effort is selected.
For an unknown alias, declare all three fields:

```json
{
  "id": "company-model-v2",
  "baseUrl": "https://gateway.example.com/v1",
  "envKey": "COMPANY_MODEL_API_KEY",
  "capabilities": {
    "reasoning": {
      "profile": "openai-effort",
      "efforts": ["low", "medium", "high"],
      "defaultEffort": "medium"
    }
  }
}
```

`efforts` replaces the supported subset of `low/medium/high/xhigh/max`.
An explicit default must belong to that subset. Profiles reuse existing formats:
Chat accepts `openai-effort`, `openai-reasoning`, `deepseek-openai`,
`dashscope-effort`, `dashscope-thinking` and `qwen-chat-template`;
Responses accepts `openai-reasoning`; Anthropic accepts `anthropic-manual`,
`anthropic-adaptive` and `deepseek-anthropic`; Gemini/Vertex uses `gemini`.
The two toggle-only profiles omit `efforts` and `defaultEffort`. Gemini uses
`low`/`medium`/`high` (and `xhigh` for models that support it; `max` is not
supported). An adaptive profile selects adaptive thinking even when a
legacy manual budget is configured. Existing complete capability declarations
continue to work.

An undeclared `gemini-4*` model on a `gemini` or `vertex-ai` route inherits the
Gemini profile defaulting to `high`: `gemini-4-neon` and `gemini-4-hydrogen`
(including dated, `-preview`, and suffixed aliases) offer `low`, `medium`,
`high`, and `xhigh`, while other `gemini-4*` models offer `low`, `medium`, and
`high`. `/effort` and the provider reasoning controls offer only the model's
supported tiers and allow thinking off. A persisted stronger legacy tier clamps
to the highest supported tier on the wire (`xhigh` for Neon/Hydrogen, `high` for
other Gemini 4 models) rather than being offered as a new selection. These
routes also have built-in fallbacks of 1,000,000 input tokens and 65,536 output
tokens; an explicit `generationConfig.contextWindowSize` still takes precedence,
and published model-catalog values retain their normal precedence. The same
model id on an OpenAI-compatible route does not inherit these Gemini protocol
defaults.

Undeclared Kimi K3 models on OpenAI-compatible routes inherit mandatory
thinking with `low`, `high`, and `max` tiers, defaulting to `max`. Recognized
ids include `kimi-k3`, bare `k3` and `k3.1`, `kimi-k3.1-pro`, bare `k3.1-pro`,
dotted or dashed sub-versions, and `-pro-highspeed`/`-pro-high-speed` variants. Vendor prefixes
such as `moonshot/` and normalized version/tag spellings are supported, as are
the exact 256K aliases `kimi-k3-256k` and `k3-256k`; not every `k3`-prefixed id
is a recognized K3 model. Other OpenAI-compatible endpoints send the default
as `reasoning_effort`, while OpenRouter uses the nested
`reasoning: { "effort": "max" }` shape. An explicit flat OpenRouter effort
takes precedence over this inferred nested default. Use an explicit
`capabilities.reasoning` declaration to define exceptions to a custom route's
inferred tiers, wire format, or disable behavior.

Reasoning changes apply before the next user prompt. Its requests, retries and
child agents share the captured reasoning configuration. Invalid updates retain
the previous configuration and log the model/field error. Invalid declarations
in fresh sessions safely fall back to the existing model behavior. Explicit user choices
and provider-native overrides in `reasoning`, `samplingParams` and `extra_body`
retain their existing precedence; a model default is not saved as a user choice.
This mechanism does not change endpoint, credential or image-model lifecycles.

## Configuration Examples by Auth Type

Below are comprehensive configuration examples for different authentication types, showing the available parameters and their combinations.

### Supported Auth Types

Use one of the built-in provider ids below, or map a custom id with `providerProtocol`:

| Effective protocol | Description                                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai`           | OpenAI-compatible APIs. Defaults to Chat Completions; set a model's `wireApi` to `responses` for the Responses API.                             |
| `anthropic`        | Anthropic Claude API                                                                                                                            |
| `gemini`           | Google Gemini API                                                                                                                               |
| `vertex-ai`        | Google Vertex AI (uses the `gemini` protocol and the `@google/genai` SDK in Vertex AI mode; selecting it sets `GOOGLE_GENAI_USE_VERTEXAI=true`) |

> [!note]
> Vertex AI entries can authenticate with **Application Default Credentials**. Set `GOOGLE_CLOUD_PROJECT` (and optionally `GOOGLE_CLOUD_LOCATION`, which defaults to `global`) and leave `envKey` unset, along with every other key source the resolver reads: `GOOGLE_API_KEY`, `settings.security.auth.apiKey`, and the CLI key flags. Any API key value that reaches a Vertex entry switches the Google SDK to Vertex Express mode, which ignores the project, the location and your ADC credentials. An entry that declares an `envKey` is never routed to ADC, so a key that fails to be injected keeps failing on that variable instead of silently authenticating as a different principal.

> [!warning]
> A provider id that is neither a built-in protocol nor mapped via `providerProtocol` (e.g. a typo like `"openai-custom"`) cannot be routed, so its whole entry is **skipped** with a warning — its models simply won't appear in the `/model` picker. Use one of the supported auth type values above for built-in providers, or add a [`providerProtocol`](#custom-provider-ids-providerprotocol) mapping for a custom id.

### Custom provider ids (`providerProtocol`)

Built-in provider ids (`openai`, `gemini`, `anthropic`, `vertex-ai`, `qwen-oauth`) are routed to their SDK protocol automatically. To use a **custom** provider id — for example to group several OpenAI-compatible endpoints under a friendlier name — declare it under `modelProviders` and map it to a built-in protocol with the top-level `providerProtocol` setting:

```json
{
  "modelProviders": {
    "idealab": [
      {
        "id": "my-model",
        "envKey": "IDEALAB_API_KEY",
        "baseUrl": "https://idealab.example.com/v1"
      }
    ]
  },
  "providerProtocol": {
    "idealab": "openai"
  }
}
```

Without a matching `providerProtocol` entry, a custom provider id is skipped (see the warning above).

### Selecting the OpenAI API

Set `wireApi` beside `id`, `envKey`, and `baseUrl` on an OpenAI-compatible model:

```json
{
  "modelProviders": {
    "openai": [
      {
        "id": "my-model",
        "wireApi": "responses",
        "envKey": "OPENAI_API_KEY",
        "baseUrl": "https://api.openai.com/v1"
      }
    ]
  },
  "security": { "auth": { "selectedType": "openai" } },
  "model": { "name": "my-model" }
}
```

The supported values are `chat-completions` and `responses`. Omitting `wireApi` uses Chat Completions for `openai`, including custom providers mapped to `openai`. Other values, or `wireApi` on an Anthropic, Gemini, Vertex AI, or Qwen OAuth model, are configuration errors.

Use `openai` with per-model `wireApi` for new configurations. The `modelProviders.openai-responses` format and `providerProtocol` mappings to `openai-responses` released in v0.23.3 remain readable. Explicit provider mappings take precedence over bucket names; explicit `wireApi` takes precedence over either OpenAI protocol. Loading does not rewrite settings or change credential references. Reconfiguration writes the selected routes in the new format and removes only their matching old entries in the writable scope; entries under a provider id that contains a dot are left in place, and unrelated models, endpoints, APIs and scopes remain unchanged. `api` is not an alias for `wireApi`.

`wireApi` is local routing metadata; it does not belong in `generationConfig` or `extra_body` and is not sent in the request body. New custom setup shares one credential slot for the same OpenAI endpoint across both APIs, so rotating that key updates both routes. Manually configured models can use distinct explicit `envKey` references when independent credentials are needed. In `/auth` → Custom Provider, select OpenAI-compatible and then the API format.

At startup, `selectedType: "openai"` can resolve a model explicitly configured with `wireApi: "responses"` when there is no matching Chat route at the selected configured endpoint. The model picker and recorded sessions retain the effective protocol (`openai` or `openai-responses`) so both routes can be selected and resumed independently. No endpoint detection or automatic fallback occurs when an API request fails.

### Transports Used for API Requests

The effective model protocol determines the transport. Both OpenAI APIs use the `openai` provider group; `wireApi` selects Chat Completions or Responses:

| Effective protocol | Transport                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `openai`           | [`openai`](https://www.npmjs.com/package/openai) - Official OpenAI Node.js SDK                                     |
| `openai-responses` | Direct HTTP/SSE calls to `/v1/responses` (no SDK); embeddings use [`openai`](https://www.npmjs.com/package/openai) |
| `anthropic`        | [`@anthropic-ai/sdk`](https://www.npmjs.com/package/@anthropic-ai/sdk) - Official Anthropic SDK                    |
| `gemini`           | [`@google/genai`](https://www.npmjs.com/package/@google/genai) - Official Google GenAI SDK                         |
| `qwen-oauth`       | [`openai`](https://www.npmjs.com/package/openai) with custom provider (DashScope-compatible)                       |

This means the `baseUrl` you configure should be compatible with the corresponding transport's expected API format. For example, `wireApi: "responses"` requires a Responses-compatible endpoint.

### OpenAI-compatible providers (`openai`)

This auth type supports not only OpenAI's official API but also any OpenAI-compatible endpoint, including aggregated model providers like OpenRouter and Requesty.

```json
{
  "env": {
    "OPENAI_API_KEY": "sk-your-actual-openai-key-here",
    "OPENROUTER_API_KEY": "sk-or-your-actual-openrouter-key-here",
    "REQUESTY_API_KEY": "sk-your-actual-requesty-key-here"
  },
  "modelProviders": {
    "openai": [
      {
        "id": "gpt-4o",
        "name": "GPT-4o",
        "envKey": "OPENAI_API_KEY",
        "baseUrl": "https://api.openai.com/v1",
        "generationConfig": {
          "timeout": 60000,
          "maxRetries": 3,
          "retryInitialDelayMs": 3000,
          "retryMaxDelayMs": 30000,
          "enableCacheControl": true,
          "contextWindowSize": 128000,
          "modalities": {
            "image": true
          },
          "customHeaders": {
            "X-Client-Request-ID": "req-123"
          },
          "extra_body": {
            "enable_thinking": true,
            "service_tier": "priority"
          },
          "samplingParams": {
            "temperature": 0.2,
            "top_p": 0.8,
            "max_tokens": 4096,
            "presence_penalty": 0.1,
            "frequency_penalty": 0.1
          }
        }
      },
      {
        "id": "gpt-4o-mini",
        "name": "GPT-4o Mini",
        "envKey": "OPENAI_API_KEY",
        "baseUrl": "https://api.openai.com/v1",
        "generationConfig": {
          "timeout": 30000,
          "samplingParams": {
            "temperature": 0.5,
            "max_tokens": 2048
          }
        }
      },
      {
        "id": "openai/gpt-4o",
        "name": "GPT-4o (via OpenRouter)",
        "envKey": "OPENROUTER_API_KEY",
        "baseUrl": "https://openrouter.ai/api/v1",
        "generationConfig": {
          "timeout": 120000,
          "maxRetries": 3,
          "samplingParams": {
            "temperature": 0.7
          }
        }
      },
      {
        "id": "openai/gpt-4o-mini",
        "name": "GPT-4o Mini (via Requesty)",
        "envKey": "REQUESTY_API_KEY",
        "baseUrl": "https://router.requesty.ai/v1",
        "generationConfig": {
          "timeout": 120000,
          "maxRetries": 3,
          "samplingParams": {
            "temperature": 0.7
          }
        }
      }
    ]
  }
}
```

When pointing an entry at a hosted OpenAI-compatible gateway, set `baseUrl` to the API's `/v1` root (for example, `https://gateway.example.com/v1`) rather than the full `/v1/chat/completions` path — the SDK appends the request path itself.

### Oracle Cloud Infrastructure (OCI) Generative AI

OCI Generative AI exposes an OpenAI-compatible endpoint per region and authenticates with an OCI Generative AI API key sent as a Bearer token, so it works with the `openai` protocol and no extra code. Model ids carry the publisher as a prefix (`openai.gpt-5.5`, `xai.grok-4.3`, `openai.gpt-oss-120b`).

Two base URLs matter:

- Chat Completions: `https://inference.generativeai.<region>.oci.oraclecloud.com/openai/v1`
- Responses: `https://inference.generativeai.<region>.oci.oraclecloud.com/v1` with `wireApi: "responses"`

With an API key, the OpenAI-compatible endpoints are available in `us-chicago-1`, `us-ashburn-1`, `us-phoenix-1`, `eu-frankfurt-1`, `ap-hyderabad-1` and `ap-osaka-1`; see [OCI OpenAI-Compatible Endpoints](https://docs.oracle.com/en-us/iaas/Content/generative-ai/openai-compatible-api.htm) and [API Keys](https://docs.oracle.com/en-us/iaas/Content/generative-ai/api-keys.htm) for the current region list and the models API keys cover.

```json
{
  "env": {
    "OCI_GENAI_API_KEY": "<your OCI Generative AI API key>"
  },
  "modelProviders": {
    "openai": [
      {
        "id": "xai.grok-4.3",
        "name": "Grok 4.3 (OCI)",
        "envKey": "OCI_GENAI_API_KEY",
        "baseUrl": "https://inference.generativeai.us-chicago-1.oci.oraclecloud.com/openai/v1",
        "generationConfig": { "contextWindowSize": 1000000 }
      },
      {
        "id": "openai.gpt-oss-120b",
        "name": "gpt-oss-120b (OCI)",
        "envKey": "OCI_GENAI_API_KEY",
        "baseUrl": "https://inference.generativeai.us-chicago-1.oci.oraclecloud.com/openai/v1",
        "generationConfig": { "contextWindowSize": 131072 }
      },
      {
        "id": "openai.gpt-5.5",
        "name": "GPT-5.5 (OCI, Responses)",
        "wireApi": "responses",
        "envKey": "OCI_GENAI_API_KEY",
        "baseUrl": "https://inference.generativeai.us-chicago-1.oci.oraclecloud.com/v1",
        "generationConfig": { "contextWindowSize": 400000 }
      }
    ]
  },
  "security": { "auth": { "selectedType": "openai" } },
  "model": { "name": "openai.gpt-5.5" }
}
```

Things to know about this endpoint:

- **Pin `contextWindowSize`.** The dotted publisher prefix is not stripped by the built-in model lookup, so an entry without it gets the generic defaults.
- **No `GET /models`.** Model discovery is not available; list the models you want explicitly.
- **GPT-5 and o-series on Chat Completions need `max_completion_tokens`.** Those families reject `max_tokens`. Until that key is chosen automatically, either use the Responses wire as above or add `"samplingParams": { "max_completion_tokens": 32000 }` to the entry's `generationConfig`.
- **gpt-5.6 and GPT-6 families with tools: use the Responses wire.** On Chat Completions these models refuse function tools unless `reasoning_effort` is `none`, and some of them (for example `gpt-6-astra`) do not accept `none` at all. On Responses they work without any extra configuration.
- **gpt-oss stays on Chat Completions.** Its Responses route rejects function tools.
- **Error bodies arrive compressed.** A rejected request can show as `400 status code (no body)`; the message is readable with `Accept-Encoding: identity` in a direct call.
- **Imported models on a dedicated AI cluster** (for example Qwen models imported from Hugging Face) are addressed by the endpoint OCID as the model id on the Responses wire. Treat that as an advanced, per-tenancy setup.

### Wally (RunAnywhere)

[Wally](https://www.runwally.com) by RunAnywhere serves open-weight models through an OpenAI-compatible endpoint at `https://inference.runanywhere.ai/v1` and authenticates with an API key sent as a Bearer token, so it works with the `openai` protocol and no extra code. Create a key in the [RunAnywhere console](https://console.runanywhere.ai). The current model ids, context windows and input modalities are listed in the public catalog at `https://inference.runanywhere.ai/v1/models`.

```json
{
  "env": {
    "WALLY_API_KEY": "<your Wally API key>"
  },
  "modelProviders": {
    "openai": [
      {
        "id": "deepseek-v4.1-flash",
        "name": "DeepSeek V4.1 Flash (Wally)",
        "envKey": "WALLY_API_KEY",
        "baseUrl": "https://inference.runanywhere.ai/v1",
        "generationConfig": { "modalities": { "image": true } }
      },
      {
        "id": "glm-5.3-flash",
        "name": "GLM-5.3 Flash (Wally)",
        "envKey": "WALLY_API_KEY",
        "baseUrl": "https://inference.runanywhere.ai/v1",
        "generationConfig": { "modalities": {} }
      }
    ]
  },
  "security": { "auth": { "selectedType": "openai" } },
  "model": { "name": "deepseek-v4.1-flash" }
}
```

Things to know about this endpoint:

- **Set `modalities` from the catalog, not the model family.** On Wally, `deepseek-v4.1-flash` reads images while the built-in model lookup records it as text-only, and `glm-5.3-flash` is text-only (a request with an image part fails with `400 glm-5.3-flash does not take image, audio, video or file input`) while the lookup marks it as image-capable. The example sets both explicitly; for any other id, use its `input_modalities` from the catalog.
- **No `contextWindowSize` needed for these two.** Both ids resolve in the built-in model lookup to a window no larger than the 1,048,576 tokens Wally serves, and the default output request stays below their output limits. If you add an id whose catalog `context_length` is smaller than what the lookup assumes, pin `contextWindowSize` to the catalog value.

### Wiro AI

[Wiro AI](https://wiro.ai/llm) serves models from several vendors through an OpenAI-compatible endpoint at `https://llm.wiro.ai/v1` and authenticates with an API key sent as a Bearer token, so it works with the `openai` protocol and no extra code. Create a [Wiro AI project](https://wiro.ai/panel/project/new) to get a key. Model ids are lowercase `owner/model`. The catalog at `GET https://llm.wiro.ai/v1/models`, called with the same key, returns the current ids with each model's `context_length` and input modalities, and the [models page](https://wiro.ai/models?categories=llm-tool-call) shows the models that support tool calls. The [gateway docs](https://wiro.ai/docs/completions-api) describe the endpoint in full.

```json
{
  "env": {
    "WIRO_API_KEY": "<your Wiro AI API key>"
  },
  "modelProviders": {
    "openai": [
      {
        "id": "openai/gpt-5-4-nano",
        "name": "GPT-5.4 Nano (Wiro AI)",
        "envKey": "WIRO_API_KEY",
        "baseUrl": "https://llm.wiro.ai/v1"
      },
      {
        "id": "claude/sonnet-5",
        "name": "Claude Sonnet 5 (Wiro AI)",
        "envKey": "WIRO_API_KEY",
        "baseUrl": "https://llm.wiro.ai/v1",
        "generationConfig": {
          "contextWindowSize": 1000000,
          "modalities": { "image": true }
        }
      }
    ]
  },
  "security": { "auth": { "selectedType": "openai" } },
  "model": { "name": "openai/gpt-5-4-nano" }
}
```

Things to know about this endpoint:

- **The built-in model lookup sees only the segment after the last `/`.** An id whose last segment is a name the lookup knows resolves on its own. Any other id inherits nothing and needs its fields set from the catalog.
- **Nothing to set for `openai/gpt-5-4-nano`.** Its last segment, `gpt-5-4-nano`, is in the lookup, which gives it image input and a window no larger than the 400,000 tokens the catalog reports.
- **Set `contextWindowSize` and `modalities` for `claude/sonnet-5`.** Its last segment, `sonnet-5`, is not a name the lookup knows (the lookup has `claude-sonnet-5`), so without them the entry gets the generic 200K window and is treated as text-only. The example sets the 1,000,000-token `context_length` and the image input the catalog reports. The default output request stays below the output limit of both models.

### Morse

[Morse](https://trymorse.ai/inference) serves open-weight models (DeepSeek, GLM, Qwen, Kimi and others) through an OpenAI-compatible endpoint at `https://inference.trymorse.ai/v1` and authenticates with an API key sent as a Bearer token, so it works with the `openai` protocol and no extra code. Every model in its catalog is served with zero data retention. Create a key in the [Morse console](https://console.trymorse.ai). Model ids are `lab/model`. The public catalog at `GET https://inference.trymorse.ai/v1/models` needs no key and lists each model's `context_tokens` and `max_output_tokens`, plus `input_modalities` for models that take images. The [docs](https://trymorse.ai/inference/docs) describe the endpoint in full.

```json
{
  "env": {
    "MORSE_API_KEY": "<your Morse API key>"
  },
  "modelProviders": {
    "openai": [
      {
        "id": "deepseek/deepseek-v4.1-flash",
        "name": "DeepSeek V4.1 Flash (Morse)",
        "envKey": "MORSE_API_KEY",
        "baseUrl": "https://inference.trymorse.ai/v1",
        "generationConfig": { "modalities": { "image": true } }
      },
      {
        "id": "qwen/qwen3-coder",
        "name": "Qwen3 Coder (Morse)",
        "envKey": "MORSE_API_KEY",
        "baseUrl": "https://inference.trymorse.ai/v1"
      }
    ]
  },
  "security": { "auth": { "selectedType": "openai" } },
  "model": { "name": "deepseek/deepseek-v4.1-flash" }
}
```

Things to know about this endpoint:

- **Set `modalities` from the catalog, not the model family.** On Morse, `deepseek/deepseek-v4.1-flash` reads images while the built-in model lookup records `deepseek-v4.1-flash` as text-only, so the example sets `image` explicitly. The lookup goes the other way for some ids: it marks `qwen3.6-35b-a3b` and `gpt-oss-120b` as image-capable, while their Morse catalog entries list no `image` input, so give those entries `"modalities": {}`. A model that reads images lists `image` in its `input_modalities`.
- **No `contextWindowSize` needed for these two.** `deepseek-v4.1-flash` resolves to a 1,000,000-token window, below the 1,048,576 tokens Morse serves, and `qwen3-coder` resolves to 262,144, the same as Morse's window. The default output request stays below both models' output limits. If you add an id whose catalog `context_tokens` is smaller than what the lookup assumes, pin `contextWindowSize` to the catalog value.

### Straitly

[Straitly](https://straitly.ai) is an AI gateway with one OpenAI-compatible API key for 150+ models, including Claude, GPT, Gemini, Grok and DeepSeek. It serves an OpenAI-compatible endpoint at `https://api.straitly.ai/v1` and authenticates with an API key sent as a Bearer token, so it works with the `openai` protocol and no extra code. Create a key on the [API keys page](https://straitly.ai/app/keys); the [quickstart](https://straitly.ai/docs/quickstart) covers account setup. Model ids are lowercase `owner/model`. The catalog at `GET https://api.straitly.ai/v1/models` needs no key and returns the current ids with each model's `context_length`, `top_provider.max_completion_tokens` and input modalities.

```json
{
  "env": {
    "STRAITLY_API_KEY": "<your Straitly API key>"
  },
  "modelProviders": {
    "openai": [
      {
        "id": "deepseek/deepseek-v4-1-flash",
        "name": "DeepSeek V4.1 Flash (Straitly)",
        "envKey": "STRAITLY_API_KEY",
        "baseUrl": "https://api.straitly.ai/v1",
        "generationConfig": {
          "modalities": { "image": true }
        }
      }
    ]
  },
  "security": { "auth": { "selectedType": "openai" } },
  "model": { "name": "deepseek/deepseek-v4-1-flash" }
}
```

Things to know about this endpoint:

- **The built-in model lookup sees only the segment after the last `/`.** `deepseek/deepseek-v4-1-flash` resolves as `deepseek-v4-1-flash`. For any other id, compare what the lookup gives with the catalog and set the fields that differ.
- **Set `modalities` for `deepseek/deepseek-v4-1-flash`.** The lookup gives it a 1,000,000-token window and a 384,000-token output limit (Straitly's catalog lists 1,048,576 tokens for both), and the default output request stays below that output limit, but the lookup treats it as text-only while the catalog lists text and image input. The example turns image input on.

### UncensoredLabs

[UncensoredLabs](https://uncensoredlabs.dev) serves standard and abliterated open-weight models (DeepSeek V4.1 Flash, MiniMax M3.1 Flash, Kimi K3.1 Pro, and GLM-5.3) through an OpenAI-compatible endpoint at `https://uncensoredlabs.dev/v1` with Bearer token authentication, so it works with the `openai` protocol and no extra code. Every model in the catalog runs with zero prompt/response retention and a 1,048,576-token context window. Create an API key in the [UncensoredLabs dashboard](https://uncensoredlabs.dev/dashboard/keys) (new accounts include a $0.10 trial credit, no card required). Model IDs are unprefixed (e.g. `deepseek-v4.1-flash-fast`, `deepseek-v4.1-flash-1017-abliterated`, `kimi-k3.1-pro-abliterated`, `glm-5.3-abliterated`). The public catalog at `GET https://uncensoredlabs.dev/v1/models` needs no key and reports each model's `context_length`, `max_output_tokens`, `capabilities`, and `pricing`; see the [docs](https://uncensoredlabs.dev/docs) for full details.

```json
{
  "env": {
    "UNCENSOREDLABS_API_KEY": "<your UncensoredLabs API key>"
  },
  "modelProviders": {
    "openai": [
      {
        "id": "deepseek-v4.1-flash-fast",
        "name": "DeepSeek V4.1 Flash Fast (UncensoredLabs)",
        "envKey": "UNCENSOREDLABS_API_KEY",
        "baseUrl": "https://uncensoredlabs.dev/v1",
        "generationConfig": {
          "contextWindowSize": 1048576,
          "modalities": { "image": true }
        }
      },
      {
        "id": "deepseek-v4.1-flash-1017-abliterated",
        "name": "DeepSeek V4.1 Flash 1017 Abliterated (UncensoredLabs)",
        "envKey": "UNCENSOREDLABS_API_KEY",
        "baseUrl": "https://uncensoredlabs.dev/v1",
        "generationConfig": {
          "contextWindowSize": 1048576,
          "modalities": { "image": true }
        }
      }
    ]
  },
  "security": { "auth": { "selectedType": "openai" } },
  "model": { "name": "deepseek-v4.1-flash-fast" }
}
```

Things to know about this endpoint:

- **Set `contextWindowSize` and `modalities` explicitly for abliterated or variant IDs.** Model IDs such as `deepseek-v4.1-flash-1017-abliterated` and `kimi-k3.1-pro-abliterated` are not in the built-in model lookup, so setting `contextWindowSize: 1048576` ensures Qwen Code uses the full 1M context window. All catalog models accept image inputs except `glm-5.3-abliterated`, which is text-only (`"modalities": {}`).
- **Responses API is also supported on the same base URL.** You can set `"wireApi": "responses"` if you prefer OpenAI's `/v1/responses` protocol.

### OpenAI Responses API (`openai-responses`)

Use `openai` with `wireApi: "responses"` to target OpenAI's `/v1/responses` endpoint. When the endpoint returns encrypted reasoning with visible thought text, it replays prior-turn reasoning across turns and `--resume` via `reasoning.encrypted_content`. Compatible endpoints that stream `response.reasoning_text.delta` also display their reasoning, but endpoints without `encrypted_content` cannot replay the opaque reasoning state. Use `reasoning.effort` (not `extra_body.enable_thinking`, which the Chat Completions wires use) to control reasoning intensity.

```json
{
  "env": {
    "OPENAI_API_KEY": "sk-your-actual-openai-key-here"
  },
  "modelProviders": {
    "openai": [
      {
        "id": "gpt-5.1",
        "wireApi": "responses",
        "name": "GPT-5.1 (Responses API)",
        "envKey": "OPENAI_API_KEY",
        "baseUrl": "https://api.openai.com/v1",
        "generationConfig": {
          "timeout": 60000,
          "reasoning": {
            "effort": "high"
          },
          "samplingParams": {
            "temperature": 0.7,
            "max_tokens": 4096
          }
        }
      }
    ]
  }
}
```

> [!note]
> `extra_body` on this wire is fill-only: a key is written to the request body only when the generated request has no value for it, so it cannot override a field the pipeline already set (`model`, `input`, `reasoning`, `temperature`, `max_output_tokens`, ...). The legacy `enable_thinking` key is the one exception to even that — it is removed rather than forwarded (it isn't a Responses API field), and translated into `reasoning.effort: "medium"` when no explicit `reasoning` is set. Set `reasoning.effort` directly instead of `extra_body.enable_thinking` for this provider.

### Anthropic (`anthropic`)

Claude Opus 5.5, Sonnet 5.5, Fable 5.1, and Mythos 5.1 reject forced
tool selection. For structured side queries, Qwen Code uses automatic tool
selection with an explicit schema-response instruction on these models. Models
that support forced selection retain it. Automatic selection does not guarantee
a tool call; JSON side queries can also read a raw JSON object from the response text,
without Markdown fences or surrounding prose.
See [Anthropic's tool-choice restrictions](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools#forcing-tool-use).

```json
{
  "env": {
    "ANTHROPIC_API_KEY": "sk-ant-your-actual-anthropic-key-here"
  },
  "modelProviders": {
    "anthropic": [
      {
        "id": "claude-3-5-sonnet",
        "name": "Claude 3.5 Sonnet",
        "envKey": "ANTHROPIC_API_KEY",
        "baseUrl": "https://api.anthropic.com/v1",
        "generationConfig": {
          "timeout": 120000,
          "maxRetries": 3,
          "contextWindowSize": 200000,
          "samplingParams": {
            "temperature": 0.7,
            "max_tokens": 8192,
            "top_p": 0.9
          }
        }
      },
      {
        "id": "claude-3-opus",
        "name": "Claude 3 Opus",
        "envKey": "ANTHROPIC_API_KEY",
        "baseUrl": "https://api.anthropic.com/v1",
        "generationConfig": {
          "timeout": 180000,
          "samplingParams": {
            "temperature": 0.3,
            "max_tokens": 4096
          }
        }
      }
    ]
  }
}
```

### Google Gemini (`gemini`)

```json
{
  "env": {
    "GEMINI_API_KEY": "AIza-your-actual-gemini-key-here"
  },
  "modelProviders": {
    "gemini": [
      {
        "id": "gemini-2.0-flash",
        "name": "Gemini 2.0 Flash",
        "envKey": "GEMINI_API_KEY",
        "baseUrl": "https://generativelanguage.googleapis.com",
        "capabilities": {
          "vision": true
        },
        "generationConfig": {
          "timeout": 60000,
          "maxRetries": 2,
          "contextWindowSize": 1000000,
          "schemaCompliance": "auto",
          "samplingParams": {
            "temperature": 0.4,
            "top_p": 0.95,
            "max_tokens": 8192,
            "top_k": 40
          }
        }
      }
    ]
  }
}
```

When overriding `baseUrl`, provide the endpoint prefix without an API-version suffix such as `/v1beta`; the SDK appends the Gemini API version itself. For a third-party Gemini-compatible `baseUrl`, Qwen Code sends the configured API key in both `x-goog-api-key` and `Authorization: Bearer` headers, so no duplicate `customHeaders` credential template is needed. The official Gemini endpoint and Vertex AI do not get this implicit Bearer header. An explicit `authorization` or `x-goog-api-key` entry in `generationConfig.customHeaders` (in any casing) takes precedence over the implicit header. Third-party streams ending with the SSE sentinel `data: [DONE]` are treated as ending normally.

For a vision model that can also follow the normal Qwen Code agent policy and use tools, opt in to full-turn image routing with both capabilities:

```json
"capabilities": {
  "vision": true,
  "agent": true
}
```

When a text-only primary uses that model as its configured vision fallback, the complete image-bearing turn stays on that exact provider, model, and endpoint across tool calls and retries. The next independent turn returns to the primary, and each model request receives only media modalities supported by its target. Omit `agent` (or set it to `false`) to keep the safer Vision Bridge transcription flow.

### Local Self-Hosted Models (via OpenAI-compatible API)

Most local inference servers (vLLM, Ollama, LM Studio, etc.) provide an OpenAI-compatible API endpoint. Configure them using the `openai` auth type with a local `baseUrl`:

```json
{
  "env": {
    "OLLAMA_API_KEY": "ollama",
    "VLLM_API_KEY": "not-needed",
    "LMSTUDIO_API_KEY": "lm-studio"
  },
  "modelProviders": {
    "openai": [
      {
        "id": "qwen2.5-7b",
        "name": "Qwen2.5 7B (Ollama)",
        "envKey": "OLLAMA_API_KEY",
        "baseUrl": "http://localhost:11434/v1",
        "generationConfig": {
          "timeout": 300000,
          "streamIdleTimeoutMs": 600000,
          "maxRetries": 1,
          "contextWindowSize": 32768,
          "samplingParams": {
            "temperature": 0.7,
            "top_p": 0.9,
            "max_tokens": 4096
          }
        }
      },
      {
        "id": "llama-3.1-8b",
        "name": "Llama 3.1 8B (vLLM)",
        "envKey": "VLLM_API_KEY",
        "baseUrl": "http://localhost:8000/v1",
        "generationConfig": {
          "timeout": 120000,
          "maxRetries": 2,
          "contextWindowSize": 128000,
          "samplingParams": {
            "temperature": 0.6,
            "max_tokens": 8192
          }
        }
      },
      {
        "id": "local-model",
        "name": "Local Model (LM Studio)",
        "envKey": "LMSTUDIO_API_KEY",
        "baseUrl": "http://localhost:1234/v1",
        "generationConfig": {
          "timeout": 60000,
          "samplingParams": {
            "temperature": 0.5
          }
        }
      }
    ]
  }
}
```

For queued or slow local OpenAI-compatible servers, `streamIdleTimeoutMs`
controls how long this model may stay silent between streamed chunks. It
overrides the global `QWEN_STREAM_IDLE_TIMEOUT_MS` value for the selected
provider entry; set it to `0` to disable the idle guard. The separate 15-minute
stream lifetime cap still applies unless `QWEN_STREAM_MAX_LIFETIME_MS` is raised
or disabled.

For local servers that don't require authentication, you can use any placeholder value for the API key:

```bash
# For Ollama (no auth required)
export OLLAMA_API_KEY="ollama"

# For vLLM (if no auth is configured)
export VLLM_API_KEY="not-needed"
```

> [!note]
>
> The `extra_body` parameter is **only supported for OpenAI-compatible providers** (`openai`, `qwen-oauth`). It is ignored for Anthropic, and Gemini providers. On `openai-responses` the `enable_thinking` key is translated rather than forwarded — see the [OpenAI Responses API](#openai-responses-api-openai-responses) note.

> [!note]
>
> **About `envKey`**: The `envKey` field specifies the **name of an environment variable**, not the actual API key value. For the configuration to work, you need to ensure the corresponding environment variable is set with your real API key. There are two ways to do this:
>
> - **Option 1: Using a `.env` file** (recommended for security):
>   ```bash
>   # ~/.qwen/.env (or project root)
>   OPENAI_API_KEY=sk-your-actual-key-here
>   ```
>   Be sure to add `.env` to your `.gitignore` to prevent accidentally committing secrets.
> - **Option 2: Using the `env` field in `settings.json`** (as shown in the examples above):
>   ```json
>   {
>     "env": {
>       "OPENAI_API_KEY": "sk-your-actual-key-here"
>     }
>   }
>   ```
>
> Each provider example includes an `env` field to illustrate how the API key should be configured.

#### Qwen3.x served under a custom model name

Thinking control and the context window are inferred from the model id. If a
vLLM or SGLang server exposes a Qwen3.x model under an id that does not start
with `qwen` (for example `--served-model-name chat`), neither applies: side
requests such as the auto-mode permission classifier keep thinking on, and the
context window falls back to the 200K default. Declare both on the model entry,
as described in [Override reasoning capabilities](#override-reasoning-capabilities):

```json
{
  "id": "chat",
  "name": "Qwen3.6 35B A3B (vLLM)",
  "envKey": "VLLM_API_KEY",
  "baseUrl": "http://localhost:8000/v1",
  "capabilities": { "reasoning": { "profile": "qwen-chat-template" } },
  "generationConfig": { "contextWindowSize": 262144 }
}
```

`qwen-chat-template` sends `chat_template_kwargs.enable_thinking`, which these
servers pass to the Qwen chat template; a top-level `enable_thinking` field is
not read by them. Set `contextWindowSize` to the server's maximum model length
(vLLM reports it as `max_model_len` in `/v1/models`). Qwen Code sends tool
definitions on every request, so the server also needs tool calling and a
reasoning parser enabled; on vLLM that is `--enable-auto-tool-choice`, a
`--tool-call-parser` for the model (for example `qwen3_xml`) and
`--reasoning-parser qwen3`. Parser names change between server releases, so
check your server's documentation.

## Alibaba Cloud Coding Plan

Alibaba Cloud Coding Plan provides a pre-configured set of Qwen models optimized for coding tasks. This feature is available for users with Alibaba Cloud Coding Plan API access and offers a simplified setup experience with automatic model configuration updates.

### Overview

When you authenticate with an Alibaba Cloud Coding Plan API key using the `/auth` command, Qwen Code automatically configures the following models:

| Model ID               | Name                 | Description                                               |
| ---------------------- | -------------------- | --------------------------------------------------------- |
| `qwen3.5-plus`         | qwen3.5-plus         | Advanced model with thinking enabled                      |
| `qwen3.6-plus`         | qwen3.6-plus         | Latest model with thinking enabled (Pro subscribers only) |
| `qwen3.7-plus`         | qwen3.7-plus         | Advanced model with thinking enabled                      |
| `qwen3-coder-plus`     | qwen3-coder-plus     | Optimized for coding tasks                                |
| `qwen3-coder-next`     | qwen3-coder-next     | Experimental coding model                                 |
| `qwen3-max-2026-01-23` | qwen3-max-2026-01-23 | Latest max model with thinking enabled                    |
| `glm-5`                | glm-5                | GLM model with thinking enabled                           |
| `glm-4.7`              | glm-4.7              | GLM model with thinking enabled                           |
| `kimi-k2.5`            | kimi-k2.5            | Kimi model with thinking and vision/video support         |
| `MiniMax-M2.5`         | MiniMax-M2.5         | MiniMax model with thinking enabled                       |

### Setup

1. Obtain an Alibaba Cloud Coding Plan API key:
   - **China**: <https://bailian.console.aliyun.com/?tab=model#/efm/coding_plan>
   - **International**: <https://modelstudio.console.alibabacloud.com/?tab=dashboard#/efm/coding_plan>
2. Run the `/auth` command in Qwen Code
3. Select **Alibaba ModelStudio**, then choose **Coding Plan** from the sub-menu
4. Select your region
5. Enter your API key when prompted

The models will be automatically configured and added to your `/model` picker.

### Regions

Alibaba Cloud Coding Plan supports two regions:

| Region               | Endpoint                                        | Description             |
| -------------------- | ----------------------------------------------- | ----------------------- |
| China                | `https://coding.dashscope.aliyuncs.com/v1`      | Mainland China endpoint |
| Global/International | `https://coding-intl.dashscope.aliyuncs.com/v1` | International endpoint  |

The region is selected during authentication and stored in `settings.json` under the `modelProviders` configuration. To switch regions, re-run the `/auth` command and select a different region.

### API Key Storage

When you configure Coding Plan through the `/auth` command, the API key is stored using the reserved environment variable name `BAILIAN_CODING_PLAN_API_KEY`. By default, it is stored in the `env` field of your `settings.json` file.

> [!warning]
>
> **Security Recommendation**: For better security, it is recommended to move the API key from `settings.json` to a separate `.env` file and load it as an environment variable. For example:
>
> ```bash
> # ~/.qwen/.env
> BAILIAN_CODING_PLAN_API_KEY=your-api-key-here
> ```
>
> Then ensure this file is added to your `.gitignore` if you're using project-level settings.

### Automatic Updates

Coding Plan model configurations are versioned. When Qwen Code detects a newer version of the model template, you will be prompted to update. Accepting the update will:

- Replace the existing Coding Plan model configurations with the latest versions
- Preserve any custom model configurations you've added manually
- Leave your selected model unchanged; if it is no longer in the updated
  configuration, use `/model` to choose a new one

The update process refreshes the model configurations and features without
changing your selected model.

### Manual Configuration (Advanced)

If you prefer to manually configure Coding Plan models, you can add them to your `settings.json` like any OpenAI-compatible provider:

```json
{
  "modelProviders": {
    "openai": [
      {
        "id": "qwen3-coder-plus",
        "name": "qwen3-coder-plus",
        "description": "Qwen3-Coder via Alibaba Cloud Coding Plan",
        "envKey": "YOUR_CUSTOM_ENV_KEY",
        "baseUrl": "https://coding.dashscope.aliyuncs.com/v1"
      }
    ]
  }
}
```

> [!note]
>
> When using manual configuration:
>
> - You can use any environment variable name for `envKey`
> - You do not need to configure `codingPlan.*`
> - **Automatic updates will not apply** to manually configured Coding Plan models

> [!warning]
>
> If you also use automatic Coding Plan configuration, automatic updates may overwrite your manual configurations if they use the same `envKey` and `baseUrl` as the automatic configuration. To avoid this, ensure your manual configuration uses a different `envKey` if possible.

## Resolution Layers and Atomicity

The effective auth/model/credential values are chosen per field using the following precedence (first present wins). You can combine `--auth-type` with `--model` to point directly at a provider entry; these CLI flags run before other layers.

| Layer (highest → lowest)   | authType                            | model                                           | apiKey                                            | baseUrl                                            | apiKeyEnvKey           | proxy                             |
| -------------------------- | ----------------------------------- | ----------------------------------------------- | ------------------------------------------------- | -------------------------------------------------- | ---------------------- | --------------------------------- |
| Programmatic overrides     | `/auth`                             | `/auth` input                                   | `/auth` input                                     | `/auth` input                                      | —                      | —                                 |
| Model provider selection   | —                                   | `modelProvider.id`                              | `env[modelProvider.envKey]`                       | `modelProvider.baseUrl`                            | `modelProvider.envKey` | —                                 |
| CLI arguments              | `--auth-type`                       | `--model`                                       | `--openai-api-key`                                | `--openai-base-url`                                | —                      | —                                 |
| Environment variables      | —                                   | Provider-specific mapping (e.g. `OPENAI_MODEL`) | Provider-specific mapping (e.g. `OPENAI_API_KEY`) | Provider-specific mapping (e.g. `OPENAI_BASE_URL`) | —                      | —                                 |
| Settings (`settings.json`) | `security.auth.selectedType`        | `model.name`                                    | `security.auth.apiKey`                            | `security.auth.baseUrl`                            | —                      | —                                 |
| Default / computed         | Falls back to `AuthType.QWEN_OAUTH` | Built-in default (OpenAI ⇒ `qwen3.5-plus`)      | —                                                 | —                                                  | —                      | `Config.getProxy()` if configured |

\*When present, CLI auth flags override settings. Otherwise, `security.auth.selectedType` or the implicit default determine the auth type. See [Authentication](./auth.md) for sign-in options. The legacy free Qwen OAuth provider is separate from [Qwen Account with Subscription](https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli).

> [!note]
>
> `--openai-api-key` and `--openai-base-url` are the only credential CLI flags. They apply to the active OpenAI-compatible provider regardless of its name — there are no `--anthropic-*` / `--gemini-*` credential flags. Provider-specific credentials that aren't passed on the CLI are resolved from environment variables (see the row below).

> [!warning]
>
> **Deprecation of `security.auth.apiKey` and `security.auth.baseUrl`:** Directly configuring API credentials via `security.auth.apiKey` and `security.auth.baseUrl` in `settings.json` is deprecated. These settings were used in historical versions for credentials entered through the UI, but the credential input flow was removed in version 0.10.1. These fields will be fully removed in a future release. **It is strongly recommended to migrate to `modelProviders`** for all model and credential configurations. Use `envKey` in `modelProviders` to reference environment variables for secure credential management instead of hardcoding credentials in settings files.

## Generation Config Layering: The Impermeable Provider Layer

The configuration resolution follows a strict layering model with one crucial rule: **the modelProvider layer is impermeable**.

### How it works

1. **When a modelProvider model IS selected** (e.g., via `/model` command choosing a provider-configured model):
   - The entire `generationConfig` from the provider is applied **atomically**
   - **The provider layer is completely impermeable** — lower layers (CLI, env, settings) do not participate in generationConfig resolution at all
   - All fields defined in `modelProviders[].generationConfig` use the provider's values
   - All fields **not defined** by the provider are set to `undefined` (not inherited from settings)
   - This ensures provider configurations act as a complete, self-contained "sealed package"

   If a model is listed in `modelProviders`, put all model-specific
   generation settings for that model in the matching provider entry. Top-level
   `model.generationConfig` values, including `contextWindowSize`,
   `modalities`, `customHeaders`, and `extra_body`, are ignored for provider
   models. Configure those fields under
   `modelProviders[authType][].generationConfig` for them to apply.

2. **When NO modelProvider model is selected** (e.g., using `--model` with a raw model ID, or using CLI/env/settings directly):
   - The resolution falls through to lower layers
   - Fields are populated from CLI → env → settings → defaults
   - This creates a **Runtime Model** (see next section)

### Per-field precedence for `generationConfig`

| Priority | Source                                        | Behavior                                                                                                 |
| -------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 1        | Programmatic overrides                        | Runtime `/model`, `/auth` changes                                                                        |
| 2        | `modelProviders[authType][].generationConfig` | **Impermeable layer** - completely replaces all generationConfig fields; lower layers do not participate |
| 3        | `settings.model.generationConfig`             | Only used for **Runtime Models** (when no provider model is selected)                                    |
| 4        | Content-generator defaults                    | Provider-specific defaults (e.g., OpenAI vs Gemini) - only for Runtime Models                            |

### Dynamic values in `customHeaders`

A `customHeaders` value may contain the placeholder `${session_id}`, which is
expanded per request with the current Qwen Code session ID. Use it for gateways
that require a stable per-conversation identifier — OpenCode Go, for example,
rejects requests without `x-opencode-session`:

```json
{
  "generationConfig": {
    "customHeaders": {
      "x-opencode-session": "${session_id}"
    }
  }
}
```

Because the value is resolved per request rather than baked into the SDK client,
`/new` and `/resume` rotate it without a restart.

⚠️ **Two steps are required.** The provider entry above is only half of it — a
placeholder is inert until you also switch on
[`outboundCorrelation.allowDynamicHeaderValues`](settings.md#outboundcorrelation):

```json
{
  "outboundCorrelation": {
    "allowDynamicHeaderValues": true
  }
}
```

Until you do, a value containing a placeholder is **dropped** rather than sent,
and Qwen Code prints a warning at startup naming the header and this setting.
The header is never sent with a literal `${session_id}` in it.

**One header is reserved.** On the QwenCloud MaaS endpoints — the `/auth`
entries `China — 千问AI平台` and `International — QwenCloud` — Qwen Code owns
`X-DashScope-Source-Config` and writes the first-party attribution value into
it. An entry under that name — any casing — is removed before the
request is built, so a `${session_id}` placeholder in it never survives and
`allowDynamicHeaderValues` does not change that. The header itself is still
sent; only your value is replaced. See
[`customHeaders`](settings.md#model) for the same rule stated
from the settings side.

The switch is global because it is a consent decision, separate from _where_ the
value goes: an expanded value carries live session state to whoever receives it,
and the switch controls only whether `${session_id}` may be expanded. It does not
identify which settings source supplied the header.

**Privacy note:** the session ID is a stable identifier for the life of a
conversation, so any host you send it to can group every request of that
conversation. Which hosts those are is decided by which provider entries carry
the header — there is no separate host list to keep in sync with your `baseUrl`.

### Atomic field treatment

The following fields are treated as atomic objects - provider values completely replace the entire object, no merging occurs:

- `samplingParams` - Temperature, top_p, max_tokens, etc.
- `customHeaders` - Custom HTTP headers (may contain `${session_id}`; see [Dynamic values](#dynamic-values-in-customheaders))
- `extra_body` - Extra request body parameters

### Example

```jsonc
// User settings (~/.qwen/settings.json)
{
  "model": {
    "generationConfig": {
      "timeout": 30000,
      "samplingParams": { "temperature": 0.5, "max_tokens": 1000 }
    }
  }
}

// modelProviders configuration
{
  "modelProviders": {
    "openai": [{
      "id": "gpt-4o",
      "envKey": "OPENAI_API_KEY",
      "generationConfig": {
        "timeout": 60000,
        "samplingParams": { "temperature": 0.2 }
      }
    }]
  }
}
```

When `gpt-4o` is selected from modelProviders:

- `timeout` = 60000 (from provider, overrides settings)
- `samplingParams.temperature` = 0.2 (from provider, completely replaces settings object)
- `samplingParams.max_tokens` = **undefined** (not defined in provider, and provider layer does not inherit from settings — fields are explicitly set to undefined if not provided)

When using a raw model via `--model gpt-4` (not from modelProviders, creates a Runtime Model):

- `timeout` = 30000 (from settings)
- `samplingParams.temperature` = 0.5 (from settings)
- `samplingParams.max_tokens` = 1000 (from settings)

The merge strategy for `modelProviders` itself is REPLACE: the entire `modelProviders` from project settings will override the corresponding section in user settings, rather than merging the two.

## Reasoning / thinking configuration

The optional `reasoning` field under `generationConfig` controls how aggressively the model reasons before responding. The Anthropic and Gemini converters always honor it. The OpenAI-compatible pipeline honors it **unless** `generationConfig.samplingParams` is set. Known GPT-5 models and GPT-6 Astra are an exception: unrelated sampling keys do not suppress configured effort. See "Interaction with `samplingParams`" below.

```jsonc
{
  "modelProviders": {
    "openai": [
      {
        "id": "deepseek-v4-pro",
        "name": "DeepSeek V4 Pro",
        "baseUrl": "https://api.deepseek.com/v1",
        "envKey": "DEEPSEEK_API_KEY",
        "generationConfig": {
          // The effort tiers:
          //   'low'    — lightest reasoning
          //   'medium' | 'xhigh' — mapped to 'high' on DeepSeek
          //   'high'   — default reasoning intensity
          //   'max'    — DeepSeek-specific extra-strong tier
          // Or set `false` to disable reasoning entirely.
          "reasoning": { "effort": "max" },
        },
      },
    ],
  },
}
```

### Per-provider behavior

| Protocol / provider                           | Wire shape                                                                               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OpenAI / DashScope** (`qwen3.8-max` family) | Flat `reasoning_effort: <effort>` body parameter                                         | The `/effort` tiers are passed through for any model id starting with `qwen3.8-max` (including dated snapshots and `-latest` aliases), the invitation-only `qwen-latest-series-invite-*` previews, and the `qwen4*` family (all case-insensitive); DashScope applies any model-specific mapping. This family's ladder stops at `xhigh`, so a configured `max` is clamped to `xhigh` (logged once) rather than sent and rejected. An explicit `reasoning_effort` in `samplingParams` or `extra_body` is a verbatim override and is not clamped. When `reasoning_effort` and `thinking_budget` conflict, the normal `extra_body` > `samplingParams` > `reasoning` precedence keeps only the higher-priority field; an explicit same-layer pair keeps `reasoning_effort`, matching the provider's behavior before cross-layer resolution. If a static field wins, `/effort` reports that field instead of implying the requested tier is effective. When an effort tier wins, a conflicting `enable_thinking` is also dropped. An explicit `enable_thinking: false` in `extra_body` is honoured rather than dropped: it overrides the configured tier as `reasoning_effort: 'none'`, one of the few places `extra_body` does not win verbatim. Other Qwen models continue to map a selected effort to `enable_thinking: true`; a `reasoning_effort` override passes through there unless it conflicts with a `thinking_budget` (a pair DashScope rejects), in which case the inert `reasoning_effort` is dropped and both `enable_thinking` and `thinking_budget` survive. |
| **OpenAI / DeepSeek** (`api.deepseek.com`)    | Flat `reasoning_effort: <effort>` body parameter                                         | When `reasoning.effort` is set in the nested config shape, it's rewritten to flat `reasoning_effort`; for the built-in DeepSeek models, `'low'`, `'high'` and `'max'` pass through and `'medium'`/`'xhigh'` are normalized to `'high'` — mirroring DeepSeek's [effort mapping](https://api-docs.deepseek.com/guides/thinking_mode). That pass-through and normalization describe the official endpoint: on MaaS and third-party hosts the exact `deepseek-v4-pro` / `deepseek-v4-flash` ids offer only `high`/`max` (a configured `low` is raised to `high`, and `xhigh` normalizes to `max`), while the newer Flash aliases (`deepseek-v4.1-flash*`) keep `low`/`high`/`max` with `xhigh → high`. Top-level `samplingParams.reasoning_effort` or `extra_body.reasoning_effort` overrides skip this normalization and ship verbatim. `max` is accepted on a real DeepSeek hostname and on any `deepseek-v4*` model id (case-insensitive, dated snapshots included), which is recognized on any OpenAI-compatible host (third-party gateways get the MaaS-style `enable_thinking` contract); other `deepseek`-named models on another host keep the generic `xhigh` ceiling, matching the hostname gate on the reshape itself.                                                                                                                                                                                                                                                                                                                                           |
| **OpenAI / Z.ai** (`z.ai`, `bigmodel.cn`)     | Flat `reasoning_effort: <effort>` body parameter                                         | GLM-5.2+ on a Z.ai host takes the full ladder, `max` included, and the nested `reasoning.effort` is rewritten to the flat field. Older GLM ids, and a `glm-*` model reached on any other host, keep the generic `xhigh` ceiling: the model name alone says nothing about what that endpoint accepts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **OpenAI** (other compatible servers)         | Known GPT-5 / GPT-6 Astra: flat `reasoning_effort`; other models: nested `reasoning`     | GPT effort is clamped in both directions to the supported subset for the known model. GPT-5.6 and GPT-6 Astra allow `max`, while earlier models have lower ceilings. Tiers below the model floor are raised: GPT-5 Pro accepts only `high`; GPT-5.2 Pro, GPT-5.4 Pro and GPT-5.5 Pro raise `low` to `medium`. OpenRouter retains nested `reasoning`. Unknown model names keep the generic `xhigh` ceiling and nested shape. Explicit reasoning values in `samplingParams` / `extra_body` bypass the configured-tier clamp.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **OpenAI Responses** (`openai-responses`)     | `reasoning: { effort, summary: "auto" }` plus `include: ["reasoning.encrypted_content"]` | Every tier passes through verbatim with no clamping. `extra_body.enable_thinking: true` is translated to `reasoning: { effort: "medium" }` when no explicit `reasoning` is set (and is never itself forwarded — it has no meaning on this wire); prefer setting `reasoning.effort` directly.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Anthropic** (real `api.anthropic.com`)      | `output_config: { effort }` plus the `effort-2025-11-24` beta header                     | Real Anthropic accepts `'low'`/`'medium'`/`'high'` only. `'max'` is **clamped to `'high'`** with a `debugLogger.warn` line (once per generator); if you want max effort, switch the baseURL to a DeepSeek-compatible endpoint that supports it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Anthropic** (`api.deepseek.com/anthropic`)  | Same `output_config: { effort }` + beta header                                           | `'low'`, `'high'` and `'max'` pass through unchanged; `'medium'`/`'xhigh'` are mapped to `'high'`, matching DeepSeek's server-side mapping.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Gemini** (`@google/genai`)                  | `thinkingConfig: { includeThoughts: true, thinkingLevel }`                               | `'low'` → `LOW`, `'medium'` → `MEDIUM`, `'high'` → `HIGH`, `'xhigh'` → `XHIGH` on Gemini 4 Neon/Hydrogen (or routes declaring `'xhigh'` in `capabilities.reasoning`) and clamped to `HIGH` otherwise, `'max'` → clamped to the model's ceiling (`XHIGH` or `HIGH`, since Gemini has no `MAX` tier), unset → `THINKING_LEVEL_UNSPECIFIED`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

### qwen4-max specifics

`qwen4-max` (ModelStudio Standard, Token Plan, QwenCloud Standard, and Qwen
Subscription) speaks the tiered `reasoning_effort` contract with its own native
ladder and defaults. These behaviors are scoped to `qwen4-max` (and its dated /
`-latest` aliases); other `qwen4*` routes and the invitation-only
`qwen-latest-series-invite-*` previews keep the qwen3.8-max ladder and their
shipped output limits.

- **Effort ladder:** `low` / `high` / `xhigh`, **default `high`** (qwen3.8-max
  defaults to `xhigh`). A configured `medium` is raised to `high` and `max` is
  clamped to `xhigh` (matching the server's own mapping); `none` disables
  thinking.
- **Output budget:** `max_tokens` equals `max_completion_tokens` and caps
  **thinking + answer together** (262,144 in thinking mode, 131,072 without).
  The automatic output request is sized for that total rather than the flat 64K
  ceiling, still bounded by the context window; with thinking disabled it is
  clamped to the 131,072 non-thinking cap on both the DashScope channels and
  Qwen Subscription.
- **Media:** image and video input are accepted. On the DashScope-based
  channels (ModelStudio Standard, Token Plan, QwenCloud Standard),
  `generationConfig.imageDetail` (`low` / `high` / `auto`) stamps the OpenAI
  `detail` field on each image part; unset leaves the server default (`high`,
  ~16K image tokens). Set `low` to trade resolution for tokens (~2.5K). The
  Qwen Subscription channel does not forward this setting.
- **Cache TTL:** on the DashScope-based channels,
  `generationConfig.cacheRetention: '1h'` stamps `ttl: '1h'` on the qwen4
  cache breakpoints (2x input write cost); the default omits `ttl` (the
  5-minute spec default). The Qwen Subscription provider injects no
  `cache_control` breakpoints, so this setting has no effect there.
- **Subscription wire shape:** the Qwen Subscription gateway maps the selected
  effort to `thinking_budget` (`low → 4096`, `high → 131072`, `xhigh → 262144`)
  plus `enable_thinking`, instead of a top-level `reasoning_effort`.

CoT summary (`thinking_display`) and programmatic tool calling (ptc) are not yet
wired up.

### `reasoning: false`

Setting `reasoning: false` (the literal boolean) explicitly disables thinking on models that support disabling — useful for cheap side queries that don't benefit from reasoning. This is honored at the request level too via `request.config.thinkingConfig.includeThoughts: false` for one-off calls (e.g. suggestion generation).

On a `api.deepseek.com` baseURL, the OpenAI pipeline emits the explicit `thinking: { type: 'disabled' }` field that DeepSeek V4+ requires — the server-side default is `'enabled'`, so simply omitting `reasoning_effort` would still pay thinking latency/cost. Self-hosted DeepSeek backends (sglang/vllm) and other OpenAI-compatible servers do **not** receive this field; if you need to disable thinking on those, inject `thinking: { type: 'disabled' }` (or whatever knob your inference framework exposes) via `samplingParams`/`extra_body`. Any `deepseek-v4*` model id (case-insensitive) is the exception: on any third-party OpenAI-compatible host it follows the MaaS contract and receives `enable_thinking: false` when thinking is disabled. On any newly recognized route (a third-party host, or a new alias on an established host) a legacy `capabilities.reasoning` declaration without a reasoning profile keeps its own wire semantics: the built-in normalizer stands down and neither flattens nor re-tiers the declared or static effort. A declaration must name the knob the model reads in `disableField` (`thinking`, `enable_thinking`, or `reasoning_effort`); one that omits it resolves no capability at all, so no disable field is emitted and the server default (thinking on) applies.

For known GPT models that allow disabling, non-OpenRouter endpoints receive `reasoning_effort: 'none'`; OpenRouter receives nested `reasoning: { enabled: false }` instead. Mandatory-thinking models reject off in model controls and omit unsupported disable values from requests, so `reasoning: false` cannot turn their thinking off. An explicit model reasoning capability takes precedence over the built-in tier list and selects the native disable field; OpenRouter keeps its provider-level disable behavior. The built-in mandatory set is `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`, `gpt-5.1-codex`, `gpt-5.1-codex-max`, `gpt-5.2-codex`, `gpt-5.3-codex`, `gpt-5.2-pro`, `gpt-5.4-pro`, `gpt-5.5-pro`, and `gpt-6-astra`.

On an `openrouter.ai` baseURL, the OpenAI pipeline emits OpenRouter's provider-level `reasoning: { enabled: false }` field when reasoning is disabled. Mandatory-thinking models do not receive this disable field. Other OpenAI-compatible servers do not automatically receive this OpenRouter-specific field; use their native disable knob.

### Interaction with `samplingParams` (OpenAI-compatible only)

> [!warning]
>
> Except for known GPT models and models with explicit reasoning capabilities, when `generationConfig.samplingParams` is set on an OpenAI-compatible provider, the pipeline ships those keys to the wire **verbatim** and skips the separate `reasoning` injection entirely. So a config like `{ samplingParams: { temperature: 0.5 }, reasoning: { effort: 'max' } }` will silently drop the reasoning field on OpenAI/DeepSeek requests. A `reasoning` object placed inside `samplingParams` is your own value and ships unchanged while reasoning is enabled: the effort ceiling above applies only to the tier the pipeline injects from `/effort`.
>
> Known GPT-5 models and GPT-6 Astra keep configured effort alongside unrelated sampling keys. For example, `{ samplingParams: { temperature: 0.5 }, reasoning: { effort: 'max' } }` sends `temperature: 0.5` and flat `reasoning_effort: 'xhigh'` on GPT-5.4, or `'max'` on GPT-5.6 / GPT-6 Astra. On an `openrouter.ai` baseURL the same clamped tier ships as nested `reasoning: { effort }` instead. On non-OpenRouter endpoints, explicit flat reasoning overrides win; nullish or empty-string flat placeholders allow the configured tier. On OpenRouter, a sampling flat override suppresses configured nested effort unless explicit model capabilities inject it; an extra-body-only flat override does not replace the configured nested effort.
>
> DashScope Qwen models are another exception: their provider reads `reasoning` directly and maps it to `reasoning_effort` or `enable_thinking`. On the tiered-effort families (`qwen3.8-max`, `qwen-latest-series-invite-*`, `qwen4*`), provider-specific `samplingParams` fields still take precedence when the wire parameters conflict; on older qwen hybrids, a configured effort tier collapses to `enable_thinking: true`, which overrides a `samplingParams.enable_thinking` value.
>
> For other models, include the provider's reasoning knob directly when using `samplingParams` — for DeepSeek that is `samplingParams.reasoning_effort`. Known GPT models map configured effort automatically; only add a raw override when intentionally bypassing that mapping. Raw nested `reasoning`, including `null`, remains a whole-object override while reasoning is enabled. Disabling via `reasoning: false` or request-level `includeThoughts: false` removes the nested value, including raw overrides in either layer. Non-OpenRouter GPT requests then send `reasoning_effort: 'none'` when disabling is allowed; OpenRouter uses its nested disable field instead. Mandatory-thinking models receive neither substitute. Outside OpenRouter its meaning depends on the gateway, so model controls show the model default. Any raw override that blocks a configured tier causes an explicit tier change to fail without saving a preference. The thinking switch restores configured raw defaults after disabling only when they permit thinking. If the raw state or configured reasoning default is off, the thinking switch cannot be turned on and the saved preference is retained. This also applies when explicit capabilities omit a default tier or expose only a thinking toggle. An explicit default command still resets the preference. Remove the blocking raw override to choose a different tier.
>
> The Anthropic and Gemini converters are unaffected — they always read `reasoning.effort` directly regardless of `samplingParams`.

### `budget_tokens`

You can pin an exact thinking-token budget by including `budget_tokens` alongside `effort`:

```jsonc
"reasoning": { "effort": "high", "budget_tokens": 50000 }
```

For Anthropic this becomes `thinking.budget_tokens`. For OpenAI/DeepSeek the field is preserved but currently ignored by the server — `reasoning_effort` is the load-bearing knob.

## Provider Models vs Runtime Models

Qwen Code distinguishes between two types of model configurations:

### Provider Model

- Defined in `modelProviders` configuration
- Has a complete, atomic configuration package
- When selected, its configuration is applied as an impermeable layer
- Appears in `/model` command list with full metadata (name, description, capabilities)
- Recommended for multi-model workflows and team consistency

### Runtime Model

- Created dynamically when using raw model IDs via CLI (`--model`), environment variables, or settings
- Not defined in `modelProviders`
- Configuration is built by "projecting" through resolution layers (CLI → env → settings → defaults)
- Automatically captured as a **RuntimeModelSnapshot** when a complete configuration is detected
- Allows reuse without re-entering credentials

### RuntimeModelSnapshot lifecycle

When you configure a model without using `modelProviders`, Qwen Code automatically creates a RuntimeModelSnapshot to preserve your configuration:

```bash
# This creates a RuntimeModelSnapshot with ID: $runtime|openai|my-custom-model
qwen --auth-type openai --model my-custom-model --openai-api-key $KEY --openai-base-url https://api.example.com/v1
```

The snapshot:

- Captures model ID, API key, base URL, and generation config
- Persists across sessions (stored in memory during runtime)
- Appears in the `/model` command list as a runtime option
- Can be switched to using `/model $runtime|openai|my-custom-model`

### Key differences

| Aspect                  | Provider Model                    | Runtime Model                              |
| ----------------------- | --------------------------------- | ------------------------------------------ |
| Configuration source    | `modelProviders` in settings      | CLI, env, settings layers                  |
| Configuration atomicity | Complete, impermeable package     | Layered, each field resolved independently |
| Reusability             | Always available in `/model` list | Captured as snapshot, appears if complete  |
| Team sharing            | Yes (via committed settings)      | No (user-local)                            |
| Credential storage      | Reference via `envKey` only       | May capture actual key in snapshot         |

### When to use each

- **Use Provider Models** when: You have standard models shared across a team, need consistent configurations, or want to prevent accidental overrides
- **Use Runtime Models** when: Quickly testing a new model, using temporary credentials, or working with ad-hoc endpoints

## Selection Persistence and Recommendations

> [!important]
>
> Define `modelProviders` in the user-scope `~/.qwen/settings.json` whenever possible and avoid persisting credential overrides in any scope. Keeping the provider catalog in user settings prevents merge/override conflicts between project and user scopes and ensures `/auth` and `/model` updates always write back to a consistent scope.

- `/model` and `/auth` persist `model.name` (where applicable) and `security.auth.selectedType` to the closest writable scope that already defines `modelProviders`; otherwise they fall back to the user scope. This keeps workspace/user files in sync with the active provider catalog.
- Without `modelProviders`, the resolver mixes CLI/env/settings layers, creating Runtime Models. This is fine for single-provider setups but cumbersome when frequently switching. Define provider catalogs whenever multi-model workflows are common so that switches stay atomic, source-attributed, and debuggable.
