# Web Shell Model Vendor Icons

[English](2026-12-17-web-shell-model-vendor-icons.md) | [简体中文](2026-12-17-web-shell-model-vendor-icons.zh-CN.md)

Status: Implemented

## Problem

The Web Shell composer model picker shows a generic indicator for every model
row. Users with many configured models across vendors cannot tell at a glance
which vendor a model belongs to, and the leading indicator carries no
information beyond "not selected".

## Goals

- Show a recognizable vendor mark on each model row in the composer model
  picker when the vendor can be determined.
- Keep the existing row layout, width, and accessible name unchanged; the
  icon replaces the generic unselected indicator instead of adding a new
  column.
- Prefer model-family attribution over protocol attribution, so
  OpenAI/Anthropic-compatible gateways still show the real model vendor.
- Fall back to the existing generic `ModelIcon` when the vendor is unknown.

## Non-goals

- Changing the model picker API (`WebShellModelPickerOptions`) or host
  overlay content.
- Adding vendor icons to Settings model management, dialogs, or the composer
  toolbar chip.
- Adding structured vendor metadata to the daemon protocol.

## Current State

`DaemonModelInfo` already carries `authType`, `baseUrl`, and `envKey`, but
`App.tsx` and `ChatPane.tsx` reduced `availableModels` to `{ id, label }`.
`ToolbarDropdownRow` already owns a 16px `.modelIndicator` slot that renders
a check icon for the selected row and a generic `ModelIcon` otherwise, so no
layout change is needed.

## Proposed Design

### Data flow

- `App.tsx` and `ChatPane.tsx` forward `authType`, `baseUrl`, and `envKey` on
  each `availableModels` entry.
- `ComposerModelOption` / `ComposerModelHint` in `composerModels.ts` carry
  those optional fields; `appendUnavailableComposerModels` preserves them on
  available entries.
- `useModelShortcuts` already spreads original catalog entries into items, so
  the hints reach `DropdownItem` without extra plumbing.

### Attribution order

`resolveModelVendor` in `client/utils/modelVendor.ts` resolves in this order:

1. Model family from the normalized `id` and `label` (strip trailing
   `(authType)`, leading `[...]` relay tags, and inspect `/`-separated parts):
   Qwen, DeepSeek, Claude/Anthropic, GPT/OpenAI/o-series, Gemini/Gemma/Google,
   GLM/Z.ai, Kimi/Moonshot, MiniMax, Grok/xAI, Mistral family, Llama/Meta,
   Doubao, Hunyuan.
2. `baseUrl` hostname (DashScope, DeepSeek, Anthropic, OpenAI, Google,
   Moonshot, MiniMax, Z.ai, xAI, Mistral, Volcengine, Tencent Cloud).
3. `envKey` (for example `DASHSCOPE_API_KEY`, `DEEPSEEK_API_KEY`), only when
   no explicit `baseUrl` is configured — an endpoint override may reuse a
   shared env var name for a proxy serving opaque models.
4. Vendor-exclusive auth types only: `qwen-oauth`, `qwen-subscription`,
   `gemini`, `vertex-ai`.

Protocol-only auth types (`openai`, `anthropic`) and mixed gateways
(`openrouter`, `modelscope`) never attribute a vendor on their own.

### Rendering

`ModelVendorIcon` renders an inline `currentColor` SVG (24-unit viewBox,
16px box, `aria-hidden="true"`, `data-model-vendor="<vendor>"`). Path data is
derived from `@lobehub/icons-static-svg` (MIT). `ToolbarDropdownRow` replaces
the unselected generic `ModelIcon` with the vendor icon when one resolves;
selected rows keep the check icon and unknown vendors keep `ModelIcon`.

## Decisions and Rationale

- **Family before protocol**: a local configuration uses `authType:
anthropic` against a relay serving `DeepSeek/deepseek-v4.1-flash`; protocol
  attribution would show the wrong vendor.
- **Reuse the existing indicator slot**: avoids shrinking the label column,
  preserving the deliberate wrapping behavior for long model names.
- **Monochrome `currentColor` icons**: follows the existing theme and disabled
  states without a per-vendor color table.
- **No structured protocol field yet**: keeps the daemon and extension API
  untouched; host/env/model id are sufficient for current catalogs.

## Risks and Constraints

- Custom fine-tuned models with opaque names and custom relays fall back to
  the generic icon.
- Brand glyphs are MIT-licensed path data, but vendor marks remain vendor
  trademarks; a maintainer may later choose letter badges instead.
- Row accessible names stay equal to the model label because the icon is
  decorative and `aria-hidden`.

## Validation

- Unit tests cover family matching, relay precedence, host/env/auth fallbacks,
  and refusal to attribute protocol-only auth types.
- Component test renders every vendor icon with a decorative attribute and
  path data.
- `ChatEditor` test verifies rows carry the resolved `data-model-vendor` while
  labels remain unchanged.

## Acceptance Criteria

- Unselected model rows with a recognizable vendor show the vendor icon
  without changing row width, wrapping, or accessible name.
- Unknown vendors continue to show the generic model icon.
- Selected rows continue to show the check indicator.
