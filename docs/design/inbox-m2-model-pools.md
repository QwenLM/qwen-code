# Inbox M2: Model pool settings (#22553)

[English](inbox-m2-model-pools.md) | [简体中文](inbox-m2-model-pools.zh-CN.md)

## Problem and scope

The settings contract accepts optional `modelPools`, but Web Shell only edits the decision and new session models. Extend `InboxSchedulerSettings` and its six locales in `inbox-settings-messages.ts`. This is configuration only: no automatic switching, capability discovery, pricing, SDK or service changes. Outside `off`, the decision model remains required.

## Design

Reuse the revision-bound draft, preview and save paths. Offer `maintenance` and `development` while preserving existing custom purposes. Cost labels are `flash` and `high`. Removing the last pool omits the field; never initialize it on legacy saves.

Require unique pool IDs, nonblank IDs, names and purposes without control characters, valid `flash`/`high` cost tiers, and at least one enabled member per pool. Only offer non-`inbox-http:` session models from `view.modelServiceIds`; even disabled members must be authorized while mode is not `off`. Move entire rows to preserve order, enabled state and effort. Reject duplicate model/effort pairs within a pool. Default omits `reasoningEffort`; `low`, `medium`, `high`, `xhigh` and `max` are requests, not verified model capabilities. Block invalid previews and saves rather than replacing stale IDs; when switching `mode` to `off`, keep stale members intact so the user can save a fail-closed pause with the repair state preserved.

When `unavailableModels` reports a saved mode other than `off`, show that automation will resume when the models return and keep Pause available. Display missing decision and execution models as disabled options. Preserve them on pause and require explicit repair before enabling, including an explicit choice to inherit the session model.

## Acceptance

Synthetic component tests cover legacy round trips, validation, independent effort, reorder and deletion. Chromium with a mock daemon checks narrow and desktop layouts and the saved payload. Runtime selection is outside M2.
