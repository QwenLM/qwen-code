# Mod tool prefilter

[English](2026-12-29-mod-tool-prefilter.md) | [简体中文](2026-12-29-mod-tool-prefilter.zh-CN.md)

Status: implemented for headless runs and for the Ink and OpenTUI terminals. ACP sessions do not run Mod tool hooks. Part of the Mod work tracked in #13749.

## Problem and current behavior

One hook on `tool.call` or `tool.check` changes how every tool of the session runs, whatever its matcher says. The host knows only that some tool hook exists, so it:

- sends every model-initiated call through the Mod worker, where the matcher then rejects most of them;
- runs the calls of a batch one at a time, because a hook may rewrite arguments.

A Mod that guards only `write_file` therefore slows down a batch of reads that it never sees.

## Goals and non-goals

Goals:

- A call that no hook can hear does not go through the Mods, and a batch of such calls runs as it does without Mods.
- A hook hears every call that it heard before.
- No pattern written by a Mod runs on the host's main thread.

Non-goals:

- Running calls in parallel when a hook hears them.
- The early start of reads and searches while the model still streams, which people opt into with `experimental.streamingToolDispatch`. It stays off while any Mod has a tool hook.
- Filtering on matcher keys other than `tool`.
- Hooks in child agents and in calls made by a code-mode script, which do not reach Mods today.

## Design

**What a hook hears is computed once, in the sandbox.** Registration ends with loading, and matchers are copied and frozen, so the answer cannot change later. For each hook whose event pattern covers `tool.call` or `tool.check`, the guest reads the matcher's `tool` key:

| `tool` key          | Built-in tools it may hear | Tools that are not built in |
| ------------------- | -------------------------- | --------------------------- |
| Absent              | All                        | Heard                       |
| Built-in tool names | Those                      | Not heard                   |
| Another name        | None                       | Heard                       |
| An expression       | Those it matches           | Heard                       |

An expression is tried only on the built-in names, because MCP tools can appear after the Mod has loaded. All tools that are not built in share one answer, and the matcher in the worker still decides.

**The report has a fixed upper size.** It holds built-in names and one flag. A list of every name the matchers hold would grow with the Mod and could exceed the size limit of a reply, so a Mod that loads today would stop loading.

**The host keeps the union.** The worker joins the answers of all hooks of all loaded Mods. A Mod that uses the Claude tool dialect is translated to native names first; it can hear only the shell, edit and write tools, since the dialect shows its hooks nothing else.

**One name decides.** The tool name of a call is pinned through the chain, so a hook cannot turn one tool's call into another's. The name also is the same for `tool.call` and `tool.check`, so one check before the call covers both.

**Batches.** If no call of a batch can be heard, the whole batch goes to the native scheduler in one piece. Otherwise the calls run one at a time, in order, as before; those that no hook can hear still run without the Mods. A mixed batch is not split into parallel groups, so a hook that rewrites a write cannot race with a later read.

**Bridged calls.** A deferred tool is called through `tool_call`, and its target is known only when the call is resolved. Such a call counts as heard when the batch is judged, and the resolved name decides whether it goes through the Mods.

## Failure behavior

If the Mod worker has stopped, calls that a hook may hear are still refused. Calls that no hook can hear now run, because the stopped Mods had no say in them.

A Mod that did not load reports no hooks, so it does not affect any call.

## Alternatives considered

- **Send the matchers to the host.** The host would have to run expressions from a Mod on its main thread, where a slow expression blocks the terminal.
- **Ask the worker for each call.** This keeps matching in one place, but every call would still wait for the worker, which also serves other hooks.
- **Run a mixed batch in parallel groups.** A hook may rewrite the arguments of a call it hears, so the host cannot tell which neighbours are safe to run beside it.

## Validation

- Real-worker tests cover each matcher form, both events, wildcard patterns, several Mods together and the Claude dialect.
- Scheduler tests check that an unheard batch reaches the native scheduler in one piece, and that a mixed batch shows the Mods only the calls they may hear.
- An end-to-end test runs the built CLI with a Mod that guards `write_file`. Two shell commands each wait until the other has started, so they finish only if they run in parallel, and the guarded write must still be refused.
