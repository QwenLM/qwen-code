# Routine operations in Auto mode

[English](auto-routine-operations.md) | [简体中文](auto-routine-operations.zh-CN.md)

## Problem and scope

A lookup can stop for confirmation when a file is outside the workspace. Even without a dialog, a formatter Skill or an explicitly authorized metadata lookup can require a model round trip. Extend the shared Auto policy for routine actions. Preserve explicit asks and denials, tool guards, tenant and host boundaries, and the other approval modes.

## Decisions

- Let built-in file reads, image crops, content search, globbing and directory listings use the existing local fast path across workspace boundaries. Keep separate handling for network paths and known credential stores. A read grants no permission to change a file.
- Resolve home-relative search paths as the tools do. Check external search roots and their symlink destinations, including the working directory each Shell command uses after a static `cd` or `pushd`, even when the command has no path argument. Route unresolved directory changes to review. Inspect explicit credential directory names in search filters after expanding alternatives. Generic hidden-file patterns and workspace fixture names alone do not trigger review. Protect environment files at the home and Qwen roots, process data, Qwen settings and session records. These checks apply to known targets and cannot isolate arbitrary programs.
- Allow ordinary edits in the workspace, temporary directories and the project's runtime scratch directory. Check actual write destinations, including symlinks. Keep existing session grants. Route other ordinary local writes to the classifier and keep manual confirmation for protected external writes.
- Apply the existing read-only Shell analysis to commands that specify another local working directory. In trusted folders, allow simple build, test and local processing commands with full execution sandbox enforcement and networking disabled. Honor narrowly authorized lookup, help and polling commands under the existing command rules. A flag or an extension directory alone cannot authorize a program. Keep command guards, forced review and the classifier for ambiguous scripts.
- Pin the checked contents of an enabled, trusted text Skill. Exclude project Skills, hooks, grants, commands and workflow activation. A later tool call gets its own permission decision.
- For MCP, require a trusted server and folder, a named tool in the host configuration and consistent read-only metadata. Recheck after reconnect. Server-wide trust or a tool's own hint alone is insufficient.
- Reuse current session authorization within its original scope. Never turn a single approval or a model verdict into a new permission rule.

## Implementation and risks

Keep decisions in the shared Auto filter, Skill and MCP invocations. Core scheduling, ACP and hosted execution consume the same decisions. Local reads can expose additional data to the active conversation. Use explicit deny rules and host filesystem isolation to restrict access. A trusted program or server can change behavior, so skip review only within the authorized operation. Actions sent to the classifier still use the existing timeouts, denial tracking and manual fallback.

## Validation

In a trusted folder, an unconfigured `qwen -p` run must still use Auto. Check that ordinary sibling reads and searches return data and that sensitive external targets requiring confirmation return none. Explicit `--approval-mode default` must still decline the ordinary external read without a grant.

Compare the same isolated ACP workloads before and after. Count permission RPCs, classifier calls and completed operations independently. Assert zero prompts and zero classifier calls for ordinary reads, check successful results, and keep previously allowed cases working. Cover explicit ask and deny, symlinks, protected writes, script composition, effectful Skills, MCP trust changes and other modes. Replay estimates from selected cases cannot establish production rates.
