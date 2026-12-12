---
name: cursor-api-proxy-setup
description: Set up cursor-api-proxy to bridge Cursor Agent CLI to OpenAI-compatible API for Qwen Code
source: auto-skill
extracted_at: '2026-06-12T05:23:44.927Z'
---

# Cursor API Proxy Setup

Bridge Cursor Agent CLI to OpenAI-compatible `/v1/chat/completions` API so Qwen Code can use Cursor models.

## Prerequisites

1. **Cursor CLI installed**: `agent` command available
2. **Cursor API key**: Set in `~/.cursor-api-proxy/.env` or via `CURSOR_API_KEY` env var
3. **Node.js 18+**: For building the proxy

## Installation

```bash
cd /home/mike/github/cursor-api-proxy
npm install
npm run build
```

## Configuration

Create/edit `~/.cursor-api-proxy/.env`:

```env
# Cursor API Key
CURSOR_API_KEY=crsr_<your-key>

# Proxy settings
CURSOR_BRIDGE_HOST=127.0.0.1
CURSOR_BRIDGE_PORT=8765
CURSOR_BRIDGE_MODE=ask        # or 'agent' for tool execution
CURSOR_BRIDGE_USE_ACP=true    # Enable ACP protocol (recommended)
CURSOR_BRIDGE_WORKSPACE=/path/to/workspace  # Optional: project directory
```

### Mode Selection

| Mode | Use Case | Tool Execution |
|------|----------|----------------|
| `ask` | Read-only Q&A | ❌ No |
| `agent` | Execute commands/tools | ✅ Yes (needs Run Everything) |

### ACP Protocol

Always use `CURSOR_BRIDGE_USE_ACP=true` for:
- Better streaming support
- Proper `finish_reason` in SSE
- Tool call handling (future)

## Start Proxy

```bash
cd /home/mike/github/cursor-api-proxy
CURSOR_API_KEY=crsr_<key> CURSOR_BRIDGE_MODE=ask CURSOR_BRIDGE_USE_ACP=true node ./dist/cli.js
```

Verify:
```bash
curl http://127.0.0.1:8765/healthz  # Should return "ok"
```

## Qwen Code Integration

Add Cursor models to `~/.qwen/settings.json`:

```jsonc
{
  "modelProviders": {
    "openai": [
      // ... existing models ...
      {
        "id": "claude-opus-4-8-high",
        "name": "Opus 4.8 (High)",
        "baseUrl": "http://127.0.0.1:8765/v1",
        "generationConfig": {
          "contextWindowSize": 1048576
        }
      }
    ]
  },
  "env": {
    "CURSOR_PROXY_KEY": "dummy"  // Required by Qwen Code, not actually used
  }
}
```

**Important**: Qwen Code requires `envKey` for all models. Use a dummy value since the proxy handles auth internally.

## Cursor CLI Setup

Ensure Cursor CLI has **Run Everything** enabled:
- Check `~/.cursor/cli-config.json`
- Set `approvalMode` to `Run Everything` (not `Allowlist`)

## Troubleshooting

### Tool calls rejected
- Check Cursor CLI approval mode is `Run Everything`
- ACP mode auto-approves permissions (`approve-always` in `acp-client.ts`)

### Streaming issues
- Ensure `CURSOR_BRIDGE_USE_ACP=true`
- Check proxy is running: `curl http://127.0.0.1:8765/healthz`

### Model not found
- Verify model ID matches Cursor's model list: `agent --list-models`
- Common IDs: `claude-opus-4-8-high`, `claude-sonnet-4-6-high`, `gpt-5.5-high`

## Update

```bash
cd /home/mike/github/cursor-api-proxy
git pull
npm install && npm run build
# Restart proxy
```

## Architecture

```
Qwen Code → localhost:8765/v1/chat/completions → cursor-api-proxy → agent CLI
```

- Proxy converts Cursor CLI output to OpenAI SSE format
- ACP protocol provides richer event handling
- Fast model can be configured separately in Qwen Code settings
