# MCP tool discovery for general-purpose workers

[English](general-purpose-mcp-deferral.md) | [简体中文](general-purpose-mcp-deferral.zh-CN.md)

## Problem

In #15660 a fresh worker could send a larger first request than its parent. In direct mode, a wildcard worker declares the full schemas of deferred MCP tools. The parent can often send only their names.

## Proposed change

Use the existing discovery and invocation tools for hidden MCP tools on fresh launches of the built-in `general-purpose` worker. List those names in the startup reminder. Keep built-in declarations unchanged. A first use may require an extra model turn to inspect a schema.

Keep directly visible tools and fall back to full declarations when either `tool_search` or `tool_call` is missing. Preserve custom definitions, explicit tool overrides, forks, restored histories and JavaScript tool modes. Do not change execution permissions or the parent registry.

## Verification

Compare first requests with the same MCP server. The worker should receive the hidden names without their schemas, discover one schema and invoke that tool. Check the fallback with each bridge tool missing and verify a custom wildcard worker still gets full declarations. Growth across separate launches and compression within long tasks remain open questions.
