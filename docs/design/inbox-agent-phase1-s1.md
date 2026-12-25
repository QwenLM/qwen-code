# Inbox Agent phase one: operator settings (S1)

[English](inbox-agent-phase1-s1.md) | [简体中文](inbox-agent-phase1-s1.zh-CN.md)

## Scope

The archive-only Autopilot cannot authorize model calls. Implement the [S0 contract](inbox-agent-phase1.md) independently, defaulting to off. No server wiring, scheduler, SDK or knowledge file reads in this slice.

## Design

`packages/settings` registers a workspace-restricted `serve.inboxAgent`. A strict schema validates the complete replacement, policy vocabulary, workspace subsets and relative paths. Read only user JSONC, without merging repositories or expanding instructions. Serialize cooperating writers with a file lock, edit only this subtree and publish by atomic rename. Preserve other settings, including `serve.inboxAutopilot`. Editors ignoring the lock can still race publication.

`serve/inbox` reloads on demand, not via a watcher. A single service per daemon assigns a random initial revision to invalidate pre-restart decisions, then increments on observed configuration changes and every successful PATCH, including identical saves. Compare revisions for equality only. Invalid storage blocks use. Inject fresh authorized workspace and model IDs; reject stale references rather than exposing hidden settings. A current revision can still replace invalidated references with a safe configuration.

`routes/inbox-agent-settings.ts` registers process-global GET and PATCH behind no-store, strict gate and primary credentials. Reject malformed input (400), denied scope (403), revision conflicts (409) and unavailable dependencies (503). Do not return raw errors.

## Acceptance and handoff

Exercise isolated HTTP and JSONC fixtures: default off, repository ignored, both gates, concurrent edits, revocation, external reload, failed writes, restart and legacy archive preservation. S6/V1 must register once, supply live authorized IDs and re-read before admission. S5 checks real paths and symlinks at knowledge access; `maintain_pr` remains unavailable until registered.
