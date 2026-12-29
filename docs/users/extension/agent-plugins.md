# Agent Plugins v1

Qwen Code natively loads portable [Agent Plugins v1](https://agent-plugins.org/)
packages. The package keeps its standard `plugin.json`, `mcp.json`, and
`SKILL.md` files: installation does not generate `qwen-extension.json` or
rewrite portable files.

Use the existing extension commands with a local directory, link, archive,
Git repository, archive URL, or npm package:

```bash
qwen extensions install ./my-agent-plugin
qwen extensions link ./my-agent-plugin
qwen extensions install owner/my-agent-plugin
```

The root manifest selects the format with `$schema`. The package's own
`version` is independent. This example targets the published 1.0.0 format.

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "my-agent-plugin",
  "version": "1.0.0"
}
```

## Supported capabilities

| Capability                                 | Support                                  |
| ------------------------------------------ | ---------------------------------------- |
| Direct-child `skills/*/SKILL.md`           | Yes                                      |
| stdio MCP servers                          | Yes                                      |
| Streamable HTTP MCP servers                | Yes                                      |
| Legacy HTTP+SSE MCP servers                | No; the entry is skipped                 |
| Root `hooks.json`                          | 1.1.0 working draft only                 |
| Commands, agents, and hook directories     | Ignored                                  |
| Workflows                                  | No; the directory is ignored             |
| Qwen context, settings, channels, and apps | No                                       |
| `extensions.*` client namespaces           | No; unimplemented namespaces are ignored |

Skills follow the [Agent Skills specification](https://agentskills.io/specification).
An invalid skill is skipped without disabling valid sibling skills. The
experimental `allowed-tools` field is recognized as a string but does not grant
pre-approved Qwen tools.

For stdio MCP servers, Qwen Code expands `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`
once in `args`, environment values, and `cwd`. `PLUGIN_DATA` is a writable
per-installation directory whose contents persist across updates and reinstall.
Remote MCP endpoints must use HTTPS, except for loopback HTTP endpoints.

## Portable hooks in the 1.1.0 draft

To opt in to the [working draft](https://github.com/agentplugins/agent-plugins-spec/blob/01193ad39587f071ecb811f0b472c8a22c0fb840/spec/1.1.0.md#73-hooks),
set the root `plugin.json` schema to
`https://agent-plugins.org/schemas/1.1.0/plugin.schema.json`. If the package
includes `mcp.json`, use `https://agent-plugins.org/schemas/1.1.0/mcp.schema.json`
there too. Place `hooks.json` beside `plugin.json`. A 1.0.0 package ignores
this file. Client-specific files such as `hooks/hooks.json` stay inactive in
both versions.

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json",
  "hooks": {
    "UserPromptSubmit": [{ "command": "node", "args": ["check.mjs"] }]
  }
}
```

For example, save this as `check.mjs` in the plugin root.

```js
import { readFileSync } from 'node:fs';

const { prompt } = JSON.parse(readFileSync(0, 'utf8'));
if (prompt.startsWith('private:')) {
  console.log(JSON.stringify({ decision: 'deny', reason: 'Private prompt' }));
}
```

Only install hooks you trust. Each handler runs as a new local process in
the plugin root with direct arguments and no implicit shell. It receives
`PLUGIN_ROOT` and `PLUGIN_DATA` in its environment. Qwen Code expands
`${PLUGIN_ROOT}` and `${PLUGIN_DATA}` once in arguments.

Each process reads one JSON event from stdin. Exit successfully with empty
stdout for no opinion, or write one of the following JSON results.

| Event              | Example result                                                        |
| ------------------ | --------------------------------------------------------------------- |
| `SessionStart`     | `{"additional_context":"Read the project guide."}`                    |
| `UserPromptSubmit` | `{"decision":"deny","reason":"Private prompt"}` or additional context |
| `PreToolUse`       | `{"decision":"allow"}` or `{"decision":"deny","reason":"Read only"}`  |
| `PostToolUse`      | `{"additional_context":"Check the result."}`                          |
| `Stop`             | `{"decision":"continue","reason":"Verify the change."}`               |

A denial wins over an approval. An approval covers only the current tool
input and cannot override explicit policy or required user interaction.
Tool events carry Qwen Code's native data and omit the optional `tool_profile`.
Invalid output, timeouts and nonzero exit codes contribute no decision.
The headless CLI reports a blocked prompt's reason on stderr.
