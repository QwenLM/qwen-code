# Web Shell Japanese

[English](2026-12-21-web-shell-japanese.md) | [简体中文](2026-12-21-web-shell-japanese.zh-CN.md)

## Problem

The CLI already accepts `ja` / `ja-JP` as a UI language. Web Shell currently
ships English, Simplified Chinese, Traditional Chinese, Russian, and Arabic.
A Japanese setting or browser locale (`ja`, `ja-JP`) still opens the shell in
English, and `/language ui ja` is rejected.

## Goals

- Selecting Japanese, or opening the shell with a Japanese locale, shows
  Japanese.
- The language picker lists `日本語 [ja]`.
- Saving the choice writes `general.language` as `ja`, which the daemon
  already accepts.
- Missing Japanese keys still fall back to English.

## Non-goals

- Changing model output language. That remains a separate setting.
- Shipping Japanese inside exported HTML. The transcript build stubs the
  Japanese catalog, matching Traditional Chinese and Russian.
- Adding other CLI locales (`de`, `pt`, `fr`, `ca`).
- Right-to-left layout. Japanese stays left-to-right.

## Proposal

Web Shell gains a `ja` catalog with the same key coverage as the other full
locales. The catalog lives in its own lazy module, so an English page does
not download it. `ja`, `ja-JP`, `japanese`, and `日本語` resolve to this
catalog. Prefix neighbors such as unrelated tags stay on English.

Standalone copy tables, slash-command trees, and feature message modules
that already enumerate every shipped language gain a Japanese entry.
Existing five-locale parity tests become six-locale tests.

## Decisions

- Use `ja`, not `ja-JP`, as the Web Shell language code. That matches the
  CLI and daemon language codes, and matches `ru` / `ar`.
- Do not alias Japanese to English. A Japanese browser or `general.language`
  of `ja` currently falling through to English is the bug.
- Load the catalog on demand, like the other non-English catalogs.
- Keep Japanese left-to-right. Do not reuse the Arabic RTL path.
- Stub the Japanese assembler in transcript builds so exported HTML falls
  back to English instead of embedding another full dictionary.

## Constraints

- `zh` / `zh-CN` stay Simplified Chinese. `zh-TW` stays Traditional Chinese.
- Persist `zh-CN` as `zh`; persist `ja` as `ja`.
- Product names, command names, and interpolation placeholders stay intact.
- Japanese has no plural inflection for these counters; counted strings use
  one form.

## Risks

Machine-assisted translation can produce awkward wording. The catalog is
the source of truth after generation, so later copy fixes land in the
Japanese files. Leaving Japanese on English is worse than shipping a
reviewable first catalog.

Catalogs can drift when a new English string is added without a Japanese
entry. Missing keys fall back to English, and locale-parity tests cover the
feature modules that already pin every shipped language.

## Validation

- `normalizeLanguage('ja' | 'ja-JP' | 'ja_jp' | '日本語')` is `ja`.
- `normalizeLanguage('fr-FR')` stays `en`.
- `getTranslator('ja')('welcome.prompt')` is Japanese and differs from
  English.
- The language picker and `/language` usage copy include `ja`.
- The transcript stub exports an empty table.

## Acceptance criteria

- The Web Shell language list includes `ja`.
- A `general.language` value of `ja` renders Japanese in the interactive
  shell.
- `/language ui ja` is accepted and persisted as `ja`.
- The HTML export bundle does not embed the Japanese catalog.

## Follow-up

Copy review by a Japanese speaker can tighten wording after the first
catalog lands. Other CLI locales remain separate work.
