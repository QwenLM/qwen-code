---
name: cursor-api-proxy
description: Setup and use cursor-api-proxy to expose Cursor Agent CLI as OpenAI-compatible API
source: auto-skill
extracted_at: '2026-06-12T02:39:36.545Z'
---

## Purpose

Expose Cursor Agent CLI (`agent`) as an OpenAI-compatible `/v1/chat/completions` endpoint, enabling any OpenAI-compatible client (Qwen Code, etc.) to use Cursor models.

## Prerequisites

- Node.js 18+
- Cursor Agent CLI installed (`agent` command available)

## Setup Procedure

### 1. Install & Build

```bash
cd /home/mike/github/cursor-api-proxy
npm install
npm run build   # compiles TypeScript to dist/
```

### 2. Configure API Key

Create `.env` file in the project root:

```bash
cat > /home/mike/github/cursor-api-proxy/.env << 'EOF'
# Cursor API Key
CURSOR_API_KEY=crsr_<your-api-key>

# Proxy settings
CURSOR_BRIDGE_HOST=127.0.0.1
CURSOR_BRIDGE_PORT=8765
EOF
```

### 3. Install Cursor Agent CLI (if not installed)

```bash
curl https://cursor.com/install -fsS | bash
```

### 4. Start Proxy

```bash
cd /home/mike/github/cursor-api-proxy
CURSOR_API_KEY=<your-key> node ./dist/cli.js
```

Or source `.env` first:
```bash
set -a && source .env && set +a && node ./dist/cli.js
```

### 5. Verify

```bash
# Health check
curl http://127.0.0.1:8765/healthz
# Expected: "ok"

# List models
curl http://127.0.0.1:8765/v1/models
# Expected: JSON with data array of models

# Test chat completion
curl -s http://127.0.0.1:8765/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hi"}],"max_tokens":20}'
```

## Integration with Qwen Code

Add Cursor models to `~/.qwen/settings.json` under `modelProviders.openai`:

```jsonc
{
  "modelProviders": {
    "openai": [
      // ... existing models ...
      {
        "id": "claude-opus-4-8-high",
        "name": "Opus 4.8 (High)",
        "baseUrl": "http://127.0.0.1:8765/v1",
        "envKey": "CURSOR_PROXY_KEY",
        "generationConfig": {
          "contextWindowSize": 1048576
        }
      }
    ]
  }
}
```

**注意：** Qwen Code 強制要求 `envKey`，但 proxy 不需要驗證。可設 dummy value：
```json
{ "env": { "CURSOR_PROXY_KEY": "dummy" } }
```

## Agent Mode with ACP (Recommended for Tool Execution)

For Agent mode (can execute commands, edit files), use ACP protocol:

### 1. Update `.env`

```bash
cat > /home/mike/github/cursor-api-proxy/.env << 'EOF'
CURSOR_API_KEY=crsr_<your-api-key>
CURSOR_BRIDGE_HOST=127.0.0.1
CURSOR_BRIDGE_PORT=8765
CURSOR_BRIDGE_MODE=agent
CURSOR_BRIDGE_USE_ACP=true
EOF
```

### 2. Ensure Tool Permissions are Approved

The proxy auto-approves tool permissions by default (commit `9eee3ec`):
- `src/lib/acp-client.ts` line 162: `approve-always`

If you need to revert to manual approval:
```bash
cd /home/mike/github/cursor-api-proxy
git checkout HEAD~1 -- src/lib/acp-client.ts
npm run build
```

### 3. Start Proxy

```bash
cd /home/mike/github/cursor-api-proxy
CURSOR_API_KEY=<key> CURSOR_BRIDGE_MODE=agent CURSOR_BRIDGE_USE_ACP=true node ./dist/cli.js
```

### 4. Verify Agent Mode

```bash
curl http://127.0.0.1:8765/health | python3 -c "import json,sys; d=json.load(sys.stdin); print(f'Mode: {d.get(\"mode\")}')"
# Expected: Mode: agent
```

## Mode Comparison

| Mode | Use Case | Tool Execution | Streaming |
|------|----------|----------------|-----------|
| **Ask** (default) | Chat, code explanation | ❌ No | ✅ Works |
| **Agent + ACP** | Execute commands, edit files | ✅ Auto-approve | ✅ Works |
| **Agent + CLI** | Not recommended | ❌ Fails (team policy) | ❌ Broken |

**Recommendation:** Use **Agent + ACP** for tool execution. Use **Ask** for simple chat.

## Common Issues

- **"No models available"**: Proxy didn't load `.env`. Start with explicit `CURSOR_API_KEY=<key> node ./dist/cli.js`
- **Port conflict**: Change `CURSOR_BRIDGE_PORT` in `.env`
- **Agent not found**: Install Cursor CLI via `curl https://cursor.com/install -fsS | bash`
- **"Model stream ended without finish reason"**: Agent mode with CLI protocol (not ACP). Switch to ACP.
- **Tool calls rejected**: Check `src/lib/acp-client.ts` line 162 — should be `approve-always`
- **Team policy blocks `--force`**: Cannot bypass. Use ACP mode instead, or contact Cursor admin to enable "Run Everything"

## Updating

```bash
cd /home/mike/github/cursor-api-proxy
git pull
npm install && npm run build
# Restart proxy process
```
