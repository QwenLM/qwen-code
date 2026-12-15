# Deferred tool catalog

[English](deferred-tool-catalog.md) | [简体中文](deferred-tool-catalog.zh-CN.md)

## Problem

Direct mode currently includes the first line of every deferred tool description in the messages sent to the model. Most names already identify the capability. A few tools need guidance before search so the model can choose between them and an available alternative.

## Design

Render the name of each deferred tool, and show a usage hint only for tools that set `alwaysListsWhenToUse`. Reuse the first line of the opted-in tool's description and the existing 160-character limit. Set the flag on `agent`, `lsp`, `monitor`, `propose_goal`, `send_message`, and `workflow` to retain their tool-selection guidance.

The tool registry carries the flag to the common formatter. That formatter covers the startup catalog, resumed background agents, and MCP additions. MCP tools use the name-only format and retain their server grouping. The same declaration and search logic applies, including keyword ranking, schema results, and invocation through `tool_call`. Code Mode has its own discovery surface.

## Validation

Verify the catalog on a captured first CLI request and cover MCP additions and escaping in the existing catalog tests. Check that `tool_search` still finds a name-only tool by exact name and description keywords, and returns its full declaration. Keep the existing tests for each retained selection rule.
