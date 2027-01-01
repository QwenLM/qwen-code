# Configurable sub-session depth

[English](sub-session-depth.md) | [简体中文](sub-session-depth.zh-CN.md)

## Problem and scope

The daemon rejects every delegation from a child. Allow a coordinator to split work locally without changing the default or the separate Agent tool. Only new sessions in the same project workspace qualify. Live and standalone conversations require a top-level parent for restoration and retain their one-level limit. Scheduled launches are unchanged. Follow-ups could target an ancestor, and remote parents cannot be verified locally, so those routes retain the one-level limit. Human sends are unchanged.

## Decision

Register `serve.maxSubSessionDepth` in the settings schema, restricted to operator scopes. At startup `run-qwen-serve.ts` accepts integers 1–100 (default 1, warn and fall back on invalid input). In `create-sub-session.ts`, count parent edges from the authenticated caller, not a tool argument. The root is 0. Use bounded launcher state and bridge lineage; refuse unverifiable ancestry rather than treating it as a root. Keep existing per-caller and workspace concurrency limits: greater depth can still increase total work.

## Acceptance

With 2, allow a grandchild but refuse its next launch before spawning. Check default and invalid settings, restored chains, cycles, missing parents, and unchanged remote and follow-up guards. Compare the installed and built daemons with an isolated model endpoint.
