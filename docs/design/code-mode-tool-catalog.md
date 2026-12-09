# Discovering tools inside Code Mode

[English](code-mode-tool-catalog.md) | [简体中文](code-mode-tool-catalog.zh-CN.md)

## Tool discovery

Code Mode lists eager tools in the initial `exec` declaration. To inspect a deferred tool, a cell can filter `ALL_TOOLS` and emit the matching entries with `text()`. Each entry includes the registered name, callable `jsName`, description, JavaScript signature, input JSON Schema and deferred flag. The signature comes from the formatter used for eager tools. The schema preserves parameter descriptions and constraints such as enums and string lengths.

The catalog comes from the same filtered binding plan used for execution. The next cell can call the function with `tools[jsName](args)`. Fresh calls reflect registration changes. A scoped agent sees only its permitted bindings. Looking up a tool does not change the provider declarations or run the tool.

## Scope and validation

This replaces the top-level search described in [Lazy Code Mode](lazy-code-mode.md). Direct mode keeps its discovery and invocation bridge. The host transports catalog metadata separately from model context; normal argument validation and approval still apply. Verify a deferred tool is absent from the initial request, inspect its arguments inside the sandbox, then execute it in another call. Verify denied tools and both bridge names are absent from the catalog and that Direct can still use its bridge.
