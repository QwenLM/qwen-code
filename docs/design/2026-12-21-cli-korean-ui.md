# CLI Korean UI language

[English](2026-12-21-cli-korean-ui.md) | [简体中文](2026-12-21-cli-korean-ui.zh-CN.md)

Status: implemented (2026-12-21)

## Problem

The CLI ships built-in UI catalogs for English, Simplified Chinese, Traditional Chinese, Russian, German, Japanese, Portuguese, French, Catalan, and Arabic. Korean is already used as a documentation language and as a free-form model output language, but `/language ui ko-KR` is rejected and a Korean system locale falls back to English.

## Goals

- Register Korean as a built-in CLI UI language with code `ko` and settings id `ko-KR`.
- Ship a Korean CLI catalog that covers every English key.
- Make `/language ui ko-KR`, `/language ui ko`, auto-detection, and settings options accept Korean.
- Keep Goal verifier output-language designations in sync with the shared language table.

## Non-goals

- Web Shell and Desktop Korean catalogs. Those surfaces currently ship `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`. A `general.language=ko` setting continues to render the Web Shell in English, matching other CLI-only languages such as Japanese and German.
- Display translation targets. `general.displayLanguage` remains `zh-CN` or `en`.
- Strict key-parity CI for Korean. Coverage is complete in this change, but Korean follows the Japanese/German maintenance model rather than the `zh` / `zh-TW` / `ar` strict-parity set.

## Current state

Built-in languages come from `OUTPUT_LANGUAGE_TABLE` in core. The CLI loads `packages/serve/src/support/i18n/locales/{code}.js`. `/language ui` subcommands, settings options, auto-detection, and `check-i18n` all read that table. Japanese is the closest precedent: it is a CLI catalog without a Web Shell catalog.

## Proposed solution

1. Add `{ code: 'ko', id: 'ko-KR', fullName: 'Korean', nativeName: '한국어' }` to the shared output-language table.
2. Add `'ko'` to the settings `SupportedLanguage` union.
3. Add `packages/serve/src/support/i18n/locales/ko.js` with a Korean translation of every English key, preserving `{{placeholders}}` and command names.
4. Regenerate the VS Code settings schema so `general.language` includes `ko`.
5. Update user docs and focused tests for locale resolution, `/language ui ko-KR`, and Goal verifier designations.

## Design decisions

- Use `ko` / `ko-KR`, matching the existing `ja` / `ja-JP` pattern.
- Keep Korean CLI-only, matching Japanese, German, French, Portuguese, and Catalan.
- Translate the full English catalog so Korean users do not see mixed English fallback for ordinary CLI copy.
- Do not add Korean to `STRICT_PARITY_CODES` in this change. `check-i18n` still requires the must-translate keys.

## Validation

- `npm run check-i18n` loads `ko.js` and reports no missing required keys.
- Unit tests resolve `ko`, `ko-KR`, and `ko_KR.UTF-8` to Korean and load a Korean UI string.
- `/language ui ko-KR` sets the CLI language to `ko`.

## Acceptance criteria

- Korean appears in CLI language settings and `/language ui` help.
- Built-in Korean UI strings render for required keys and command descriptions.
- Web Shell language support is unchanged.

## Open questions

None.
