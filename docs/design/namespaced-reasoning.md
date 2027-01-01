# Reasoning tiers for namespaced model IDs

[English](namespaced-reasoning.md) | [简体中文](namespaced-reasoning.zh-CN.md)

## Problem

For [#22019](https://github.com/QwenLM/qwen-code/issues/22019), a gateway needs
the complete ID such as `qwen-token-plan/qwen3.8-flash`. Matching the complete
string against bare model names loses the tiers. A provider named
`qwen4-proxy` can also give an unrelated model Qwen tiers.

## Decision

Keep the original request ID for provider configuration, preferences, and
dispatch. Apply the existing explicit reasoning declaration first. For built-in
reasoning lookup only, accept a single provider segment made of ASCII letters,
digits, underscores, or hyphens. Keep the model spelling and suffixes intact.
Multiple path segments and runtime selectors do not qualify for this fallback.

Apply the fallback to the stable tiered Qwen 3.8 IDs, existing Qwen prefix
families, and DeepSeek V4. Leave the toggle-only manifest entries exact.
Preserve the distinction between Qwen 4 native tiers and the legacy ladder.
DeepSeek still uses the endpoint to choose its protocol. A new route does
not become an established model/host pair for overriding declarations.

## Verification

Compare bare and routed IDs in welcome previews, live ACP sessions, and
`/effort`. Check the outgoing model, effort, and disable fields. Exercise
explicit declarations, OpenRouter, a misleading provider name, multiple
slashes, and unrelated models. A valid route must retain its original ID
and expose the same supported tiers as the corresponding bare model.
