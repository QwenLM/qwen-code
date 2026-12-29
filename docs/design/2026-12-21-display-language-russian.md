# Display translation: Russian target

[English](2026-12-21-display-language-russian.md) | [简体中文](2026-12-21-display-language-russian.zh-CN.md)

Status: implemented. This extends the built-in display translation in [Built-in display translation](2026-11-23-built-in-display-translation.md) so `general.displayLanguage` can show replies and opened thoughts in Russian.

## Problem and current behavior

`general.displayLanguage` currently accepts `off`, `zh-CN` and `en`. The translator names only Simplified Chinese and English in the model prompt, and the skip check treats every Cyrillic block as eligible for translation. A user who wants to read replies in Russian can set the UI language to Russian, but the displayed replies stay in the model's language unless they install a custom Mod.

## Goals and non-goals

Goals:

- Add `ru` as a third display-translation target, next to `zh-CN` and `en`.
- Translate eligible replies and opened thoughts into Russian in the Ink and OpenTUI terminals and the Web Shell.
- Leave blocks that are already Russian, and blocks that are only code, untranslated.
- Keep the stored conversation, model context and copied text in the original language.

Non-goals:

- Other new target languages.
- Accepting aliases such as `ru-RU` or `Русский`. The setting keeps exact stored values, as `zh` is not an alias for `zh-CN`.
- Changing UI language catalogs, output language, or the Web Shell translate button.

## Design decisions

### Stored value

The setting stores `ru`, matching the existing English value `en` and the Web Shell UI language `ru`. Russian has no Simplified/Traditional split, so a region tag is unnecessary. The settings dialog label is `Russian`.

### Skip rule

The existing Han/Latin check stays in place for `zh-CN` and `en`. For `ru`:

- A block with no letters, or only code, is left as it is.
- A block whose prose is mostly Cyrillic counts as Russian and is left as it is. This is the same script-level approximation the English target already uses for Latin prose: Ukrainian or Bulgarian replies are not translated into Russian.
- English, Chinese, and other non-Cyrillic prose is eligible for translation.
- Prose with letters from another script, such as Arabic or Greek, is eligible for translation.

Cyrillic letters are compared with Han characters and Latin words, the same character-versus-word comparison the Chinese check uses, because a Russian sentence often carries English identifiers.

### Model prompt

The translation prompt names the target as `Russian`. Markdown, code, path, URL and identifier preservation stay unchanged.

## Validation and acceptance

Unit tests:

- `ru` turns translation on. `off`, `fr`, `zh`, `ru-RU` and `undefined` do not.
- English and Chinese prose is sent for translation into Russian.
- Already-Russian prose and code-only blocks are skipped.
- The model prompt asks for Russian.

Acceptance: with `general.displayLanguage` set to `ru` and nothing else changed, a new session shows completed replies and opened thoughts in Russian in the terminals and the Web Shell, already-Russian blocks stay unchanged, and the stored conversation keeps the original.

## Risks

- The Cyrillic skip rule cannot tell Russian from other Cyrillic languages. Such a block keeps its original text.
- Mixed Russian and English prose can be misjudged, the same limitation the Chinese and English rules already have.
