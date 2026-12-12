# Web Shell welcome suggestions

[English](web-shell-welcome-suggestions.md) | [简体中文](web-shell-welcome-suggestions.zh-CN.md)

## Goal

Let Web Shell hosts offer tasks for the workspace selected in the new-chat
composer. The host decides when to refresh and can supply facts about its
business context or render its own list. Web Shell handles generation, caching
and insertion into the draft. The host integration is demonstrated in a Qwen
browser test harness. DataAgent integration and its business data sources are
follow-up work.

## Host API

The optional `welcomeSuggestions` prop accepts these fields.

| Field                                          | Behavior                                                                                                                                                                                                                                                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contextKey`                                   | A nonempty, opaque cache key supplied by the host. Include the account and business context that can read the suggestions. Use a different key when that context changes.                                                                                                               |
| `getContext(workspace, signal)`                | Optional synchronous or asynchronous text provider. Receives the registered workspace's `id`, `cwd` and optional `displayName`.                                                                                                                                                         |
| `onScopeChange(scope)`                         | Reports the eligible welcome scope with its `workspace` and `refreshIfStale(): Promise<void>`. A mounted shell reports `null` when the welcome scope disappears. The host can refresh the previous scope when leaving the welcome page, or the current one when the window loses focus. |
| `render({ workspace, suggestions, onSelect })` | Optional renderer given the cached suggestions. Invoke `onSelect(index)` with the displayed suggestion's original zero-based index.                                                                                                                                                     |

Opening the welcome page reads the cache. Generation starts only when the host
calls `refreshIfStale()`. A refresh can finish after a workspace switch or
unmount. A host can start a refresh before unmounting the shell.

## Generation and cache

Resolve the composer workspace against the daemon's registered, trusted
ordinary workspaces. Require `workspace_generation_options` before fetching
suggestion inputs. Read active top-level task summaries from that workspace's
session catalog in last user prompt order. Send at most eight titles with their
last user prompt times. Use the host facts with a five-second deadline and
continue with the summaries if those facts fail or time out. Bound the input
to fit the [workspace generation protocol](workspace-generation.md).

Use the existing SDK and `POST /workspace/generate` with the workspace ID and
`modelPolicy: "fast-only"`. The reasoning behavior is the endpoint default.
After SSE `done`, parse a JSON array of zero to three suggestions. Each has a
nonblank title and prompt, and may have a description. Generation errors,
including a missing fast model, and invalid output preserve the previous cache.

Key the cache by daemon base URL, workspace ID and `contextKey`. Cache valid
empty results, coalesce refreshes per key and consider a result fresh for one
hour. Store results in same-tab session storage with an in-memory fallback.
An in-flight refresh owns its original cache key.

## Draft interaction

The default list sits above the input on the new-chat page. Selection through
either renderer checks the current composer scope, saves existing draft text
with `saveCurrentDraftToHistory()` and inserts the suggestion prompt.
The user can edit the text and submit it manually. The previous text remains
available in input history. In shell mode, selection leaves the command draft
available and asks the user to switch back to the prompt editor.

## Verification

Use two registered workspaces on one daemon with distinct fast models. Compare
their model inputs and session lists before and after generation. Exercise a
first open, host-triggered refresh, cached results, expiry, rapid workspace
switching, a late response, remounting, an older daemon and a missing fast
model. Verify default and host rendering, the editable prompt, draft history
and manual submission in a browser.
