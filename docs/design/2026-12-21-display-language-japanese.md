# Display translation: Japanese target

[English](2026-12-21-display-language-japanese.md) | [简体中文](2026-12-21-display-language-japanese.zh-CN.md)

Status: implemented. This extends the built-in display translation in [Built-in display translation](2026-11-23-built-in-display-translation.md) so `general.displayLanguage` can show replies and opened thoughts in Japanese.

## Problem and current behavior

`general.displayLanguage` currently accepts `off`, `zh-CN`, `en` and `ru`. The translator names only Simplified Chinese, English and Russian in the model prompt, and the skip check treats every kana block as eligible for translation. A user who wants to read replies in Japanese can set the CLI UI language to Japanese, but the displayed replies stay in the model's language unless they install a custom Mod.

## Goals and non-goals

Goals:

- Add `ja` as a fourth display-translation target, next to `zh-CN`, `en` and `ru`.
- Translate eligible replies and opened thoughts into Japanese in the Ink and OpenTUI terminals and the Web Shell.
- Leave blocks that are already Japanese, and blocks that are only code, untranslated.
- Keep the stored conversation, model context and copied text in the original language.

Non-goals:

- Other new target languages.
- Accepting aliases such as `ja-JP` or `日本語`. The setting keeps exact stored values, as `zh` is not an alias for `zh-CN`.
- Changing UI language catalogs, output language, or the Web Shell translate button.

## Design decisions

### Stored value

The setting stores `ja`, matching the existing English value `en`, the Russian value `ru`, and the CLI UI language `ja`. Japanese has no Simplified/Traditional split, so a region tag is unnecessary. The settings dialog label is `Japanese`.

### Skip rule

The existing Han/Latin and Cyrillic checks stay in place for `zh-CN`, `en` and `ru`. For `ja`:

- A block with no letters, or only code, is left as it is.
- A block whose prose contains Hiragana or Katakana counts as Japanese and is left as it is. Kana is the distinctive Japanese signal; Chinese prose does not use it.
- Kanji-only prose cannot be told apart from Chinese, so it stays eligible for translation. Translating such a Japanese block into Japanese is usually a no-op.
- English, Chinese, Russian, and other prose without kana is eligible for translation.

### Model prompt

The translation prompt names the target as `Japanese`. Markdown, code, path, URL and identifier preservation stay unchanged.

## Validation and acceptance

Unit tests:

- `ja` turns translation on. `off`, `fr`, `zh`, `ja-JP` and `undefined` do not.
- English and Chinese prose is sent for translation into Japanese.
- Already-Japanese prose and code-only blocks are skipped.
- The model prompt asks for Japanese.

Acceptance: with `general.displayLanguage` set to `ja` and nothing else changed, a new session shows completed replies and opened thoughts in Japanese in the terminals and the Web Shell, already-Japanese blocks stay unchanged, and the stored conversation keeps the original.

## Risks

- Kanji-only Japanese prose is treated as eligible for translation, because it cannot be distinguished from Chinese.
- Mixed Japanese and English prose can be misjudged, the same limitation the Chinese, English and Russian rules already have.
- A Chinese reply that happens to include kana, such as a Japanese product name, is left untranslated.
