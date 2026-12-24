# Reasoning effort display for configured endpoints

[English](2026-12-23-reasoning-display.md) | [简体中文](2026-12-23-reasoning-display.zh-CN.md)

## Problem and scope

A gateway can receive a nested `low` override while the model preview and live controls show the declared `high` default. The command also conflates an unset tier, an unsupported preference and disabled thinking. This change covers display and configuration diagnostics. It preserves the settings schema, existing provider protocols and saved preferences.

## Decisions

- Resolve the model against its selected endpoint. A routed selector can expose tiers from its own resolved declaration. Never borrow a declaration from another endpoint by model ID.
- Share the generic Chat Completions tier mapping with the request builder. Show a supported nested override when it replaces the implicit default. If a stale preference produces no tier, use the provider default indicator. Keep provider-specific handling in place.
- On a generic endpoint that allows disabling thinking, preserve `extra_body.reasoning.enabled: false` and show thinking as off. Suppress only the inferred default tier. Explicit tiers and mandatory thinking keep their existing behavior.
- Share status hints between both terminal pickers and the read-only command. Empty lists must allow cancellation without selecting a tier. Report malformed legacy capabilities when capturing configuration while preserving the existing fallback.
- On generic routes with declared tiers and no profile, read fixed tiers and nested off switches in `extra_body` and `samplingParams`. Label unlisted or conflicting values as custom overrides. A supported ACP selection can replace a flat tier. A nested override must be removed before selecting a different tier. Saving its current tier persists that tier, even when the outgoing request only needs the nested field. Restore is available after a temporary disable, unless the configured default is itself off. Reject unavailable actions before changing the session or preferences. A new session policy must not replace a fixed tier.
- Preserve explicitly configured fields, including conflicts. A temporary session tier must not be copied onto a fixed route. Restore that tier when switching back. Hosted can replace flat overrides but must reject a selection if a nested override would survive cleanup.
- Validate each route on reload. Keep its previous valid declaration only for the same endpoint. Apply changes to other valid routes and avoid repeating warnings on every prompt.
- The display describes client behavior. Arbitrary conflicting raw fields and remote enforcement cannot be resolved from local settings.

## Verification

Compare fresh ACP sessions, route previews and CLI output to captured requests for nested overrides, model defaults, explicit off, unsupported tiers and endpoint switches. Check that reads do not persist changes and that saving a tier never clears the setting. Exercise both pickers, provider-specific mappings, round-trip switches, Hosted selection, new-session policy and partial reloads.
