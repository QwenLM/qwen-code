# CLI Spanish UI language

[English](2026-12-21-cli-spanish-ui.md) | [简体中文](2026-12-21-cli-spanish-ui.zh-CN.md)

Status: implemented (2026-12-21)

## Problem

The CLI ships built-in UI catalogs for English, Simplified Chinese, Traditional Chinese, Russian, German, Japanese, Korean, Portuguese, French, Catalan, and Arabic. Spanish is already used as the custom-pack example in user docs, but `/language ui es-ES` is rejected and a Spanish system locale falls back to English. Catalan (`ca-ES`) is already a built-in UI language, so shipping Catalan without Spanish leaves the CLI without Spain's official language.

## Goals

- Register Spanish as a built-in CLI UI language with code `es` and settings id `es-ES`.
- Ship a Spanish CLI catalog that covers every English key.
- Make `/language ui es-ES`, `/language ui es`, auto-detection, and settings options accept Spanish.
- Keep Goal verifier output-language designations in sync with the shared language table.

## Non-goals

- Web Shell and Desktop Spanish catalogs. Those surfaces currently ship `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`. A `general.language=es` setting continues to render the Web Shell in English, matching other CLI-only languages such as Japanese, Korean, and Catalan.
- Display translation targets. `general.displayLanguage` remains `zh-CN` or `en`.
- Other Iberian languages such as Basque or Galician.
- Strict key-parity CI for Spanish. Coverage is complete in this change, but Spanish follows the Japanese/German/Korean maintenance model rather than the `zh` / `zh-TW` / `ar` strict-parity set.

## Current state

Built-in languages come from `OUTPUT_LANGUAGE_TABLE` in core. The CLI loads `packages/serve/src/support/i18n/locales/{code}.js`. `/language ui` subcommands, settings options, auto-detection, and `check-i18n` all read that table. Korean is the closest precedent: it is a CLI catalog without a Web Shell catalog. User docs currently cite `~/.qwen/locales/es.js` as a custom-pack example because Spanish is not built in.

## Proposed solution

1. Add `{ code: 'es', id: 'es-ES', fullName: 'Spanish', nativeName: 'Español' }` to the shared output-language table.
2. Add `'es'` to the settings `SupportedLanguage` union.
3. Add `packages/serve/src/support/i18n/locales/es.js` with a Spanish translation of every English key, preserving `{{placeholders}}` and command names.
4. Regenerate the VS Code settings schema so `general.language` includes `es`.
5. Update user docs and focused tests for locale resolution, `/language ui es-ES`, and Goal verifier designations. Point the custom-pack example at a language that is still custom.

## Design decisions

- Use `es` / `es-ES`, matching the existing `ca` / `ca-ES` and `fr` / `fr-FR` pattern. Regional Spanish tags such as `es-MX` resolve to `es` through the existing prefix matcher.
- Keep Spanish CLI-only, matching Japanese, German, French, Portuguese, Korean, and Catalan.
- Translate the full English catalog so Spanish users do not see mixed English fallback for ordinary CLI copy.
- Do not add Spanish to `STRICT_PARITY_CODES` in this change. `check-i18n` still requires the must-translate keys.

## Validation

- `npm run check-i18n` loads `es.js` and reports no missing required keys.
- Unit tests resolve `es`, `es-ES`, and `es_ES.UTF-8` to Spanish and load a Spanish UI string.
- `/language ui es-ES` sets the CLI language to `es`.

## Acceptance criteria

- Spanish appears in CLI language settings and `/language ui` help.
- Built-in Spanish UI strings render for required keys and command descriptions.
- Web Shell language support is unchanged.

## Open questions

None.
