# Display translation: Korean target

[English](2026-12-21-display-language-korean.md) | [简体中文](2026-12-21-display-language-korean.zh-CN.md)

Status: implemented. This extends the built-in display translation in [Built-in display translation](2026-11-23-built-in-display-translation.md) so `general.displayLanguage` can show replies and opened thoughts in Korean.

## Problem and current behavior

`general.displayLanguage` currently accepts `off`, `zh-CN`, `en`, `ru` and `ja`. The translator names Simplified Chinese, English, Russian and Japanese in the model prompt, and the skip check treats every Hangul block as eligible for translation. A user who wants to read replies in Korean can set the CLI UI language to Korean, but the displayed replies stay in the model's language unless they install a custom Mod.

## Goals and non-goals

Goals:

- Add `ko` as a fifth display-translation target, next to `zh-CN`, `en`, `ru` and `ja`.
- Translate eligible replies and opened thoughts into Korean in the Ink and OpenTUI terminals and the Web Shell.
- Leave blocks that are already Korean, and blocks that are only code, untranslated.
- Keep the stored conversation, model context and copied text in the original language.

Non-goals:

- Other new target languages.
- Accepting aliases such as `ko-KR` or `한국어`. The setting keeps exact stored values, as `zh` is not an alias for `zh-CN`.
- Changing UI language catalogs, output language, or the Web Shell translate button.

## Design decisions

### Stored value

The setting stores `ko`, matching the existing English value `en`, the Russian value `ru`, the Japanese value `ja`, and the CLI UI language `ko`. Korean has no Simplified/Traditional split, so a region tag is unnecessary. The settings dialog label is `Korean`.

### Skip rule

The existing Han/Latin, Cyrillic and Japanese checks stay in place for `zh-CN`, `en`, `ru` and `ja`. For `ko`:

- A block with no letters, or only code, is left as it is.
- A block whose prose is mostly Hangul counts as Korean and is left as it is. Hangul is the distinctive Korean signal; Chinese and Japanese prose do not use it.
- English, Chinese, Japanese, Russian, and other non-Hangul prose is eligible for translation.
- Prose with letters from another script, such as kana, Cyrillic, Arabic or Greek, is eligible for translation.

Hangul letters are compared with Han characters and Latin words, the same character-versus-word comparison the Chinese check uses, because a Korean sentence often carries English identifiers.

### Model prompt

The translation prompt names the target as `Korean`. Markdown, code, path, URL and identifier preservation stay unchanged.

## Validation and acceptance

Unit tests:

- `ko` turns translation on. `off`, `fr`, `zh`, `ko-KR` and `undefined` do not.
- English and Chinese prose is sent for translation into Korean.
- Already-Korean prose and code-only blocks are skipped.
- The model prompt asks for Korean.

Acceptance: with `general.displayLanguage` set to `ko` and nothing else changed, a new session shows completed replies and opened thoughts in Korean in the terminals and the Web Shell, already-Korean blocks stay unchanged, and the stored conversation keeps the original.

## Risks

- Mixed Korean and English prose can be misjudged, the same limitation the Chinese, English and Russian rules already have.
- A Korean sentence that is mostly Hanja can be treated as eligible for translation, because the skip rule looks for Hangul.
