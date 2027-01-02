# Inbox M1: model pool settings

[English](inbox-m1-model-pools.md) | [简体中文](inbox-m1-model-pools.zh-CN.md)

## Problem and scope

A pool can contain a model the settings view does not authorize. The SDK accepted that inconsistent response, and the generated settings schema omitted pools. M1 aligns the configuration and response contracts, not UI, execution or fallback selection.

## Contract

- Settings (`serve-inbox-agent-schema.ts`) accepts omitted `modelPools` without migration. Every mode except `off` still requires `modelServiceId`. A supplied list is nonempty with unique pool IDs. Each strict pool keeps `id`, `name`, `purpose`, `costTier` (`flash` or `high`) and ordered `members`.
- A member requires a non-`inbox-http:` `modelServiceId` and boolean `enabled` (Inbox-only HTTP decision routes are not pool execution members). At least one member is enabled. Within a pool, reject duplicate pairs even across enabled states. Omitted `reasoningEffort` is distinct from each explicit Core tier (`low`, `medium`, `high`, `xhigh`, `max`). Preserve the pair and array order rather than sorting or deduplicating on write. Generated JSON Schema describes shape; runtime validation enforces relationships.
- Serve (`agent-settings.ts`) checks primary, execution and all member IDs, even disabled ones, against the current scope without trimming or case folding on writes where `mode !== 'off'` (400 before persistence). Writing `mode: 'off'` (Pause) is always allowed so operators can stop automation even when saved pools reference revoked models; enabling again re-validates every configured model. On read, keep saved `modelPools` intact (200) so the settings editor remains usable and can highlight unavailable members for repair, matching #22576's non-locking read contract. If the primary decision or execution model is no longer authorized, shared normalization clears it and yields `mode: 'off'` for the settings view, restricted runtime admission, learning mode capture, learning replay baseline and PATCH responses so all consumers see the same fail-closed effective state. Pending policy proposals, policy mining and management/configuration validation use the saved configuration, so a temporary stop neither invalidates proposals nor lowers their mode ceiling. Disabling a member does not grant access.
- The standalone SDK (`inbox-scheduler.ts`) mirrors the tiers and `inbox-http:` exclusion without importing Core, checks GET responses' `modelServiceId`/`executionModelServiceId` against `modelServiceIds`, and lets GET return temporarily unavailable pool members so the UI can flag them for replacement. PATCH responses re-check pool members against `modelServiceIds` when `mode !== 'off'`, while an `off` Pause response keeps unavailable members. This detects inconsistent responses, not a substitute for server authorization.

- If a decision or execution model is missing, GET and PATCH include `unavailableModels` alongside effective `settings`. It contains the saved mode and only the missing IDs for that revision. These IDs grant no access. A temporary stop ends when the routes return. Pause saves `off` while retaining those IDs. Management and policy changes apply only confirmed fields to the saved configuration, and temporary stops do not discard pending proposals or lower their mode ceiling. Policy replays always score against the effective baseline while building candidates from the saved configuration, so live preview and confirmation compare the same digest. They cannot silently drop a model or enable an unavailable route.

Upgrade the daemon and SDK together. Older daemons reject settings files containing `modelPools` (503). Older SDK validators reject views containing `modelPools` or `unavailableModels`. Reading revoked models never rewrites `settings.json`.

## Acceptance

Round-trip legacy settings and ordered pairs through GET/PATCH. Reject empty lists, duplicate IDs or pairs, invalid tiers, `inbox-http:` pool members, missing flags, all-disabled pools and missing primary models outside `off`. Verify case and whitespace mismatches, revocation (GET stays readable for repair, PATCH rejected 400) and unchanged storage after rejection. No open contract decisions.
