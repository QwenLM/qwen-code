# Structured tool results in Code Mode

[English](code-mode-shell-output.md) | [简体中文](code-mode-shell-output.zh-CN.md)

## Contract

A nested shell call returns combined process output in `output` and its numeric exit status in `exit_code` when available. JavaScript can parse complete JSON output directly. Empty output stays empty. The shell runner keeps its existing text decoding and terminal formatting rules. A process that exits normally can return a nonzero code. Launch errors, timeouts, cancellation and denied tools continue to reject. A background launch provides a task ID and output file for subsequent inspection.

A cell can check the exit code and truncation flag before parsing JSON.

```js
const result = await tools.run_shell_command({
  command: 'node -p "JSON.stringify({count: 2})"',
});
if (result.exit_code === 0 && !result.truncated) {
  text(JSON.parse(result.output).count);
}
```

## Search and MCP tools

`glob` returns sorted absolute `paths` from the displayed slice and a boolean `truncated`. An empty search returns `[]`. Both implementations of `grep_search` return complete matching rows in `matches`. Each row contains an absolute `path`, a one-based `line` and its `text`. Limits or incomplete scans set `truncated`. A cell can use the returned path directly.

```js
const files = await tools.glob({ pattern: '**/report.json' });
if (files.paths.length) {
  const file = await tools.read_file({ file_path: files.paths[0] });
  text(file.output);
}
```

Public MCP tool results expose the server's `structuredContent` alongside the existing `output` and images. Its type comes from the server's output schema when available. The same per-tool signature is available in eager declarations and deferred tool search. A replaced or shortened receipt cannot expose hidden data. Search arrays can be shortened to whole entries to fit the remaining host budget. An oversized MCP value is omitted as a whole and marked truncated.

## Tool coverage

| Registered tool                                           | JavaScript result                                                                                                                               |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Shell, Glob, Grep                                         | Dedicated fields above, plus the existing text.                                                                                                 |
| `list_directory`, when enabled                            | `entries: Array<{ name: string; isDirectory: boolean }>` from the returned slice, plus `truncated`. Names are relative to the listed directory. |
| Public MCP tool                                           | Optional `structuredContent`, text and available images. A server may supply only text or images.                                               |
| Other eligible built-ins and dynamically registered tools | The common successful result has `callId`, `name`, `status`, `output` and optional image `content`. Errors reject the promise.                  |

Several producers already format useful data as text. Examples include LSP locations, web-search sources, file-read ranges, team-task IDs and statuses, scheduled-task IDs, and generated image paths. Some agent-list, goal and memory results are already JSON text. These producers retain their common return type. UI diffs, unabridged records and private MCP App metadata have separate visibility rules.

Each session derives signatures from the active tool registry and its allowlist. `exec` is the entry point. The controls that stay at the top level when registered are `tool_search`, `agent`, `ask_user_question`, `structured_output`, `enter_plan_mode`, `exit_plan_mode`, `send_message`, `enter_worktree`, `exit_worktree`, `create_sub_session`, `autofix_pr`, `speak_to_user`, `wait_threads`. The hidden `tool_call` router is unavailable in JavaScript. Optional tools such as directory listing are advertised only when enabled.

## Delivery

The shell supplies process data and model notices separately. Both the core scheduler and the ACP dispatcher apply the result after permissions, hooks and output limits. A shortened result signals truncation and retains available recovery information. Direct shell clients keep their formatted receipts. The existing artifact reminder decision runs for each command.

## Verification

Parse JSON directly, inspect empty and combined output, check a completed nonzero command and a denied or timed-out call, and inspect background task metadata. Verify the same contract across fresh and persistent JavaScript calls.
