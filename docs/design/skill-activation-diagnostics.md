# Skill activation diagnostics

[English](skill-activation-diagnostics.md) | [简体中文](skill-activation-diagnostics.zh-CN.md)

## Problem and scope

Successful skill results mix instructions with notices. Clients should not parse those bodies or copy their paths, arguments or errors. This change ends at Core `ToolResult`; client bridges and presentation are separate work. No prompt, request or permission policy changes.

## Contract and decisions

`tools.ts` adds optional `skillActivation`. In `skill.ts`, both query outcomes use `kind: query`, delegated commands use `command`, and file loads use `loaded` or `reused`. Only file loads include a known `source` (`bundled`, `project`, `user`, `extension`). Failures omit the object.

`skill-utils.ts` records fixed summaries at the existing gates when declared grants or hooks are skipped. This reports registration attempts, not future authorization. Deduplication is not failure. Reuse the existing MCP result and recoverable activation warnings without copying dynamic text. Omit empty `warnings` and recompute on reuse. Never include skill names, instructions, paths, arguments, server names, rules, hook commands or exception text in the metadata.

## Verification and acceptance

Check exact objects for queries, commands, first and repeat loads, trust changes, unavailable managers, missing MCP dependencies and recoverable activation errors. Warnings must not set failure status. Compare isolated CLI model bodies and query behavior before and after. The main risk is stale or overly detailed metadata; do not infer effective grants from frontmatter. No open questions for Core.
