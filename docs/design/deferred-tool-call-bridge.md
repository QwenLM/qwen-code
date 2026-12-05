# Deferred Tool Call Bridge

[English](deferred-tool-call-bridge.md) | [简体中文](deferred-tool-call-bridge.zh-CN.md)

## Problem

`tool_search` previously revealed each matched deferred tool and refreshed the
active model tool list. The refreshed list lets the model call the tool
directly on the next turn, but it also changes the request prefix after every
reveal. Providers can no longer reuse the prompt cache built for the earlier
prefix.

## Design

Keep the model-facing tool list stable by adding an always-visible
`tool_call` bridge. Deferred tool use becomes a two-step flow:

1. `tool_search` returns the matching tool's name, description, and parameter
   schema as informational output. It does not reveal the tool or refresh the
   active declaration list.
2. The model calls `tool_call` with the exact deferred tool name and arguments.

Both halves resolve a requested name the same way, so the schema `tool_search`
returns is the tool `tool_call` invokes: a legacy alias is canonicalized first
(`search_file_content` → `grep_search`, `replace` → `edit`, `task` → `agent`),
then an exact registered match wins, then a single case-insensitive match
resolves. A name that matches several registered tools only by case resolves to
none of them — registration order decides nothing — and both halves refuse it:
`tool_search` reports it as ambiguous and lists the spellings that do resolve,
`tool_call` refuses and asks for the exact name. Name resolution alone does not
permit invocation: the caller must retain a `tool_search` schema block and a review established from its complete schema.

When `tool_search` returns a tool, it records a fingerprint of that tool's
invocation contract — its MCP server (empty for a built-in), the name in its
schema, and its `parametersJsonSchema`. `tool_call` recomputes the fingerprint
and refuses a hidden tool whose live value differs, telling the model to re-run
`tool_search` with `select:<name>`. A re-review overwrites the record, so that
loop closes in one round trip. Recording is not gated on whether the tool is
hidden at review time: a revealed tool can be hidden again later, and gating
the record on reveal state would make the comparison's coverage depend on state
the model neither controls nor observes. The free-text `description` is not part
of the fingerprint: shipped deferred tools rebuild it from mutable state on
every `schema` access (`web_search` interpolates the current month, `read_file`
the effective input modalities), so hashing that prose would refuse calls whose
parameters still match the reviewed schema.

At invocation, review evidence is reconstructed from the active agent chat, or
the initialized primary chat outside an agent run. This uses the existing agent
execution frame rather than treating a registry instance as a conversation owner.
An inherited history can establish a review in a new registry; independent chats
sharing a registry cannot lend or erase each other's resident schema evidence.
A truncated block may retain only the fingerprint already reviewed by that same chat; a fresh or independent chat cannot establish a review from the fragment. Removing the entire block from the caller's history makes the bridge refuse again.
Query and missing-name echoes escape tag delimiters so they cannot establish
schema evidence by containing a forged `<function>` block.

Schema results bypass generic character, line, and batch output truncation:
neither a partial JSON block nor a persisted-output preview establishes a review.
The existing `max_results` limit bounds a search to 20 schemas. A single large
schema is returned in full and still consumes the model's context budget; the
normal request context limits remain applicable.

The existing deferred-tools startup reminder carries the compact live catalog
(names and short descriptions). Do not embed that catalog in either bridge
schema: `tool_search` and `tool_call` remain byte-stable even when MCP tools are
added, removed, or changed. Later catalog changes continue to arrive as tail
reminders rather than mutations to the model-facing tool declarations.

The core scheduler unwraps `tool_call` before permissions, approvals, hooks,
invocation guards, concurrency, telemetry, and execution. The ACP session
executor unwraps it before the corresponding per-call policies and execution;
its outer batcher remains conservatively sequential for bridge calls. The
headless CLI uses the resolved target for concurrency, progress, completion
tracking, and output finalization. Those consumers therefore receive the
underlying tool name and arguments. The function response sent back to the
model retains the bridge name and original call id so it still matches the
model-emitted function call.

The bridge accepts hidden deferred tools only. Eager, preloaded, and explicitly
visible tools must still be called directly. Unknown tools, bridge recursion,
and tools unavailable in the current subagent context are rejected before
execution.

A `tool_call` that is not a `{name, arguments}` envelope, and whose object
validates as exactly one tool on the model-facing declaration list, runs that
tool. The response the model sees stays `tool_call`. The target keeps its own
permission, hook, and approval checks. A hidden tool is not eligible, and
neither is a tool withheld from that list. Under the legacy recall protocol
that includes `manage_memory` and `search_memory`. Code Mode does not use
this recovery, so `tool_call` stays refused there. A tool the current
subagent context denies does not count as an allowed match. One allowed
match still runs when other matches are denied. Two allowed matches are
refused, and only those names are listed. When every match is denied and
there is exactly one, the call returns that denial. An envelope that
includes a `name` property, even when the value is not a string, is left
unchanged. A value that is not an object keeps the schema error.

The AUTO classifier projects that same unique match through the target's
`toAutoClassifierInput`. No match, and more than one allowed match, stay
fail-closed and do not copy the raw object. Post-compaction file restore,
completed-tool resume, the bridged agent reminder, and microcompaction use
the same match when they have the tool registry. Loop detection and the
read-only exploration budget are not readers: both were removed.

## Compatibility

Existing reveal state remains in the registry for startup preloading,
explicitly visible tools, plan lifecycle setup, and replay of older histories
that contain direct calls to deferred tools. Only `tool_search` stops creating
new reveal state.

Startup preloading becomes opt-in: `tools.toolSearch.threshold` now defaults to
`0`. The gate shipped on by default because a reveal then rewrote the
declaration list and busted the prompt-cache prefix; a bridge reveal does not,
so always-defer is affordable and the extra `tool_search` round trip is the
only remaining cost. See
[ToolSearch preload threshold](toolsearch-preload-threshold.md).

In direct tool mode, disabling `tools.toolSearch` also disables `tool_call`;
the existing fallback declares ordinary deferred schemas eagerly. Tools demoted
by `tools.eager` stay hidden unless separately revealed, and a per-session
warning explains that the bridge is unavailable; a direct call by name still
undergoes normal validation and permission checks. In direct mode, permission
allowlists keep both bridge tools registered unless an explicit deny rule
removes them. Code Mode discovers deferred schemas in the scoped `ALL_TOOLS`
catalog inside `exec`. It skips deferred reminders and this warning.

In direct tool mode, an explicit subagent `tools` list does not implicitly add
the bridge tools.
Naming an ordinary deferred target declares it directly, but `tools.eager`
demotion still applies. Using discovery and bridge invocation together needs the target and both bridge
tools in the allowed surface; existing subagent exclusions and deny rules still win.
A resumed fork reconstructs the launching main session's live surface and
reapplies its persisted fork policy, independent of the wake-up caller's
ambient allowlist. Post-compaction file restoration unwraps successful bridge
calls only after matching their outer response IDs. ACP parameter-error loop
accounting uses a validated bridge target name; malformed envelopes retain
the wrapper bucket, and so does any refusal that resolves to no target — an
ambiguous name has no validated target to account against, so its strike lands
in the same `tool_call` bucket as a malformed envelope.

## Known limitations

Review evidence is a schema-availability check, not a permission grant. A hidden
tool without its own retained schema review is refused even when the startup
catalog lists its name. Existing permission checks still decide whether
the reviewed tool may execute.

A change limited to a tool's `description` is not detected, deliberately: those
getters must keep recomputing so a long-lived process is not stale across a
month boundary or a mid-session model switch.

The fingerprint's only server component is the server's name label, so a
replacement server republishing identical tool names and schemas is accepted
with arguments written against the previous connection. Telling a connection
identity apart from a name label needs a channel the registry does not have
today; it is tracked in the #11321 discussion rather than approximated here.

Review fingerprints are cached per chat, but the caller's current history is authoritative at invocation. `/clear` clears all reviews; compaction and history replacement remove reviews whose blocks are no longer present. A surviving truncated block retains only that chat's prior fingerprint, so another chat's re-review cannot authorize a changed parameter contract or MCP server. Those changes still require the caller to obtain a fresh `tool_search` result.

## Verification

- `tool_search` returns schemas without calling `setTools()` or changing the
  declaration list.
- `tool_call` rejects malformed, unknown, visible, recursive, and
  context-forbidden targets.
- A `tool_call` whose arguments are one declared tool's own parameters, with
  no `name` property, runs that tool. The same object does not run a hidden
  tool, an undeclared tool, a legacy memory tool, or any tool under Code
  Mode. A `name` property of any type keeps the schema error. Two allowed
  matches are refused and named. One allowed match still runs when a denied
  tool would also accept the object. A single denied match returns that
  denial.
- The AUTO classifier projects that unique match through the target tool.
  No match and several allowed matches do not copy the raw arguments.
- A valid bridge call runs the underlying invocation and applies its
  permission and hook identity while returning a `tool_call` function response.
- Direct calls and startup preloading continue to work unchanged.
- A legacy alias resolves to the same registered tool on both halves, and
  `select:` listing an alias plus its registered name reviews that tool once.
- A name matching several registered tools only by case is refused by
  `tool_call`, reported as ambiguous by `tool_search` with the resolvable
  spellings listed, projected name-only into the AUTO classifier transcript,
  and reviewed as two tools when both spellings are named explicitly.
- A hidden tool whose recorded fingerprint no longer matches the live one is
  refused until `tool_search` returns it again.
- A chat retaining a truncated schema still refuses a changed parameter contract or MCP server after another chat reviews the replacement.
- Inherited and shared-registry chats use their own resident schema evidence;
  a task-only chat cannot borrow a parent's review.
- A schema larger than the generic output budgets remains complete and callable
  after per-tool truncation and batch finalization.
