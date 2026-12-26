# Reasoning effort in Web Shell conversations

[English](web-shell-effort-parity.md) | [简体中文](web-shell-effort-parity.zh-CN.md)

## Problem

The chat picker can replace a shared reasoning default, while `/effort` follows a separate write path. The command can change the next model request while the composer still shows the previous tier.

## Behavior

The picker and `/effort <tier>` use the active session's configuration update. Both validate against the current model, update the next request, and show the confirmed tier in the composer. A new task starts with its effective default. The first supported tier selected in a workspace task can supply an initial default through the existing settings scope when the effective preferences contain no explicit reasoning default.

An existing user or workspace effort, a shared reasoning configuration, or a reasoning preference for the same model route takes precedence for default initialization. Turning thinking off or selecting the provider default applies only to the current task. To remove a shared default saved by the chat, remove `model.reasoningEffort` from the settings scope that holds it. Standalone and SSH sessions apply changes in memory. Busy or unavailable settings storage leaves the live choice usable.

## Compatibility

The session endpoint accepts `persistIfUnset: true` for workspace chat clients and reports `persisted: true` when it actually writes the initial setting. Callers omit `persist` when sending this flag. Explicit writes with `persist: true` can still create, replace, or clear the shared setting. A client using `persistIfUnset` with an older daemon still updates the live session because that daemon ignores the field. Deploy matching Web Shell and daemon versions to enable parity in embedded clients. The terminal CLI retains its per-model preference behavior.

Workspace daemon sessions store an explicit tier or `none` in the latest `session_model` record as `reasoningEffort`. Changing only the tier updates that record. Resetting to `default` removes the override. Cold load and resume reconcile the selection against the restored model before publishing its controls. Older records without a selection follow existing defaults. As with model recording, unavailable recording leaves changes live only. This does not change shared settings or new-session policy.

## Validation

With a saved default of Low, use the picker or `/effort high` and check that the composer and the next model request both use High. A new task uses Low and both settings files retain the same bytes. Repeat with no default, using each entry first. The first tier becomes the default, and the next selection stays in its own task. Try an unsupported tier and verify the active selection and settings files stay intact.
