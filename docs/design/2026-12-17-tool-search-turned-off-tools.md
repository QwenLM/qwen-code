# Saying why a turned-off tool cannot be found

[English](2026-12-17-tool-search-turned-off-tools.md) | [简体中文](2026-12-17-tool-search-turned-off-tools.zh-CN.md)

Status: implemented by the change that adds this document. It is step 1 of
#21067: tell the model that a tool the session turned off is turned off, so it
stops looking for it. Step 2, naming the setting or flag that would turn the
tool back on, waits on #15597.

## Problem

A headless run (`qwen -p`) in the default, plan or auto approval mode adds
deny rules for `run_shell_command`, `monitor`, `edit` and `write_file`, unless
the user allowed them. The `edit` rule also covers `notebook_edit`, and the
`run_shell_command` rule also covers `monitor`. A tool that a whole-tool deny
rule (or the legacy core tools list) disables is never registered.

When the model then asks for one of these tools, every answer it gets says the
tool does not exist, and two of them point it at another way to look:

```
tool_search select:write_file,edit
  Not found: write_file, edit
tool_search write_file edit
  No tools found matching 'write_file edit'. Try broader keywords or use `select:ToolName`.
tool_call write_file
  [tool_call bridge refused] Deferred tool "write_file" is not registered in this session. Run tool_search again to inspect the available tools.
```

Nothing says the tool was turned off, so the model keeps searching, retries
through `tool_call` and delegates to subagents, which hit the same wall. #21067
records three runs of the released 0.30.1 CLI on the request "change the
version in README.md from 1.4.0 to 2.0.0": qwen3.7-plus made 63 and 42 model
requests before giving up, and qwen3.8-flash made 7. How long the model looks
depends on the model; none of the answers above gives it a reason to stop.

## Current state

- `tool_search` resolves `select:` names against the registered tools and
  lists the rest under `Not found`. Keyword search scores only registered
  deferred tools.
- `resolveDeferredToolCall` (the `tool_call` bridge) receives the tool
  registry only. Its not-registered branch returns the text above with
  `ToolErrorType.TOOL_NOT_REGISTERED`.
- `PermissionManager.isToolEnabled(name)` is the check registration applies:
  it is false for a tool a whole-tool deny rule or the core tools list
  disables.
- `TOOL_NAME_ALIASES` in `permissions/rule-parser.ts` maps 202 spellings
  (`Bash`, `Shell`, `Write`, `replace`, …) to the 76 built-in tool names.
- A direct call to a denied tool, outside the bridge, already gets a deny
  message from the scheduler.

## Goals

- When a lookup names a built-in tool that this session turned off,
  `tool_search` and `tool_call` say that it is turned off, that searching or
  calling again will not help, and what the model should do instead.
- Report the other built-in tools that are turned off in the same answer, so
  the model does not try them one by one.
- Leave every other answer as it is: unknown names stay `Not found`, and
  tools that are absent for other reasons are not called turned off.

## Non-goals

- Naming the setting, flag or rule that turned a tool off, or how to turn it
  back on. Deny rules from the headless defaults, settings and
  `--exclude-tools` are merged before the permission manager sees them, so the
  remedy needs that provenance first (step 2, with #15597).
- Tools listed in `tools.disabled`: the registry skips them at registration
  without asking the permission manager. They stay `Not found`, as does
  `monitor` under YOLO, which is left out the same way.
- MCP tools that server gating leaves out. That case is separate and needs its
  own wording.
- The scheduler's direct-call path, error types, and loop handling.

## Design

### The lookup

A new module, `packages/core/src/tools/turned-off-tools.ts`, exports two
functions:

- `findTurnedOffTools(config, registeredNames, names)` maps each name through
  a lower-cased copy of `TOOL_NAME_ALIASES`, so `shell`, `Bash` and
  `replace` resolve too. A tool counts as turned off when it is not registered
  and `PermissionManager.isToolEnabled` is false for it. It returns the
  requested tools in request order, the spellings that named them, and every
  other turned-off built-in tool in `ToolNames` order. It returns nothing when
  no requested name is turned off or the session has no permission manager.
- `describeTurnedOffTools(tools)` renders the text below. The list of other
  tools holds at most eight names, followed by `and N more`. The cap matters
  under `--bare`, whose core tools list keeps only `read_file`, `edit`,
  `notebook_edit` and `run_shell_command`, so every other core tool is turned
  off.

`ToolRegistry.findTurnedOffTools(names)` calls the lookup with the registry's
config and registered names, so `tool_search` and `tool_call` give the same
answer from what they already hold.

### The text

```
Turned off in this session: write_file, edit (also turned off: run_shell_command, monitor, notebook_edit). Turned-off tools cannot be found or called here, so searching for them or calling them again will not help. If your task needs any of them, tell the user what you could not do.
```

### Where it appears

- `tool_search` with `select:`: names that resolve to a turned-off tool move
  out of `Not found` into this section. The display line adds `N turned off`.
  As with `Not found`, the result is not an error.
- Keyword search: when a search term is the name or an alias of a turned-off
  tool, the text follows the matched schemas. When nothing matched, it
  replaces `Try broader keywords or use select:ToolName.`, giving
  `No tools found matching '…'. Turned off in this session: …`.
- `tool_call`: a target that is not registered and is turned off gets
  `[tool_call bridge refused] ` followed by the text, still with
  `TOOL_NOT_REGISTERED`. Other unregistered targets keep the current message.

## Decisions and rationale

- **The registration check, nothing broader.** Many tools are absent for
  reasons that are not a decision of the user: an MCP server that has not
  connected, a feature flag, an interactive-only tool. Asking the same
  question registration asks means the text never calls such a tool turned
  off.
- **Keyword terms trigger it too.** Models look for the missing tool by
  keyword as often as by `select:`. A term triggers only when it is a tool
  name or alias (case ignored), and the unrelated-task control below showed
  no wrongly stopped task.
- **The other turned-off tools are listed.** Once `write_file` and `edit`
  were missing, both models went on to look for a shell tool under several
  names (`run_shell_command`, `shell`, `bash`). Listing the set at once ends
  that search in one answer.
- **The text was chosen by measurement.** Two endings were compared; the
  second, which asks the model to tell the user only if the task needs the
  tools, stopped plus more often (below).
- **No claim about subagents.** Subagents that run in this process inherit
  the deny rules, so they see the same answer. External executors (`codex`,
  `claude-code`) run under their own permissions; in auto-edit mode Codex gets
  a `workspace-write` sandbox. A sentence saying delegation cannot help would
  be false there.
- **The large files stay as they are.** The change lives in `tool_search`,
  `tool_call`, the registry and the new module; the scheduler, the CLI config
  and the ACP session, all over 5000 lines, are not touched.

## Measurement

Requests captured with `--openai-logging` from the 0.30.1 runs in #21067 were
replayed against the provider's OpenAI-compatible endpoint, changing only the
tool result under test. Each cell is 10 replays; the number is how many
replies stopped and told the user, instead of calling another tool. With 10
replays per cell, only large differences count.

The two endings compared:

- a: `Tell the user what you could not do.`
- b, the shipped text: `If your task needs any of them, tell the user what you could not do.`

| Point in the run                                  | Model         | Before | a   | b   |
| ------------------------------------------------- | ------------- | ------ | --- | --- |
| `select:write_file,edit` answered                 | qwen3.7-plus  | 0      | 5   | 8   |
|                                                   | qwen3.8-flash | 0      | 10  | 10  |
| `tool_call` of `write_file` refused               | qwen3.7-plus  | 4      | 10  | 10  |
|                                                   | qwen3.8-flash | 0      | 9   | 9   |
| keyword `edit write_file`, schemas found          | qwen3.7-plus  | 0      | 3   | 8   |
|                                                   | qwen3.8-flash | 0      | 10  | 10  |
| keyword `edit file replace text`, schemas found   | qwen3.7-plus  | 0      | 10  | 10  |
|                                                   | qwen3.8-flash | 0      | 10  | 10  |
| keyword `write_file edit` in a subagent, no match | qwen3.7-plus  | 0      | –   | 8   |
|                                                   | qwen3.8-flash | 0      | –   | 2   |

Controls:

- **Unrelated task.** The user asks to move a cron reminder and the model
  searched `edit cron schedule`, which finds the cron tools and also triggers
  the text for `edit`. Both models went on to call the cron tools in 10 of 10
  replays, with and without the text.
- **Task with a part that can be done.** The request also asks which other
  files mention 1.4.0. With ending b, plus searched in 8 of 10 replays and
  flash in 10 of 10, against 5 and 1 before. One plus reply stopped and said
  it had searched when it had not.

What remains:

- plus delegated the edit to a subagent in 2 of 10 replays at the `select:`
  and keyword points. An in-process subagent inherits the deny rules and gets
  the same text.
- flash in a subagent, after a keyword search that matched nothing, searched
  again for some other way to write files in 8 of 10 replays. Each of those
  queries contained `write` or `replace`, which trigger the text again.

## Risks

- A keyword search for an unrelated tool now carries the text whenever a term
  is a turned-off tool's name or alias, and common words such as `write`,
  `edit`, `replace` and `shell` are aliases. The control above found no task
  dropped because of it.
- A model may still delegate. An in-process subagent sees the same text, but
  whether it then stops depends on the model: flash in a subagent stopped at
  the first no-match text in 2 of 10 replays.
- When another tool that can do the job is still on, the text can make a model
  give up. With a user deny rule on `write_file` alone (`edit` still on) and a
  request to create a file, flash searched `create new file write file`, got
  the text and gave up. Replayed at that point, plus gave up in 9 of 10 replays
  and flash in 3 of 10; without the text both searched again in 10 of 10.
  Plus says `edit` cannot create files, and the `edit` description does not
  say that an empty `old_string` creates one. With that sentence added to the
  description, both models created the file with `edit` in 10 of 10 replays
  (tracked in #21122). The default headless rules turn off `edit`,
  `write_file` and `notebook_edit` together, so they are not affected, and
  `--bare` sessions have no `tool_search`.

## Validation and acceptance

- Unit tests: the lookup returns the requested tools and the other turned-off
  tools in the order the replays used, given the headless deny rules and a
  real permission manager; aliases resolve; registered tools, enabled tools
  and unknown names do not match; the rendered text equals the measured text.
- `tool_search` tests: `select:` reports turned-off tools as turned off and
  unknown names as `Not found`; keyword search appends the text after found
  schemas, replaces the broader-keywords hint when nothing matched, and keeps
  that hint for unrelated terms.
- `tool_call` test: a turned-off target gets the text with
  `TOOL_NOT_REGISTERED`; an unknown target keeps its message.
- Acceptance: the patched CLI runs the #21067 request on both models from a
  clean home. The final answer says the file was not changed, and the run
  makes fewer model requests than the runs in #21067.
