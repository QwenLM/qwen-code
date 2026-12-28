# Reduce runtime dependency cycles in Core

[English](2026-12-28-core-runtime-imports.md) | [简体中文](2026-12-28-core-runtime-imports.zh-CN.md)

## Problem

The CI selector follows value imports and falls back to the dependent workspaces when a change reaches a Core strongly connected component of at least 20 modules. On the base of this change its scanner groups 255 modules together. The 214-file count in #22876 came from a separate analysis. The CI scanner also follows dynamic import expressions in type queries.

## Design

- Use explicit type imports for model configuration and infer the media reader from the existing configuration method. This lets the selector distinguish type references from module loading.
- Import authentication, approval and MCP values from their existing definitions. Loading a preset or inspecting a tool policy should only require its data dependencies.
- Give model name normalization, compaction thresholds and the session title limit independent modules. Keep the original exports for callers. The catalog, context snapshot and title readers can then use these values without initializing the services that consume them.
- Keep message kinds and extension update states in small shared modules. Re-export them from the client and extension manager so event and download handlers can avoid importing their callers. Import the forked agent's runtime primitives from their definitions.

## Verification

The same selector on both revisions reports a drop from 255 modules to 28 in the largest component. The script test caps the total membership of all components that trigger the selector's fallback at 28. Confirm the catalog and token limits share normalization, the context snapshot agrees with the compression thresholds and all session title consumers still use 200 characters. The remaining component links configuration, memory and agent execution. Isolating these dependencies is follow-up work under #22876. Wall-clock savings require CI measurements.
