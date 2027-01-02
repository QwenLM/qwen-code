# Internationalization (i18n) & Language

Qwen Code is built for multilingual workflows: it supports UI localization (i18n/l10n) in the CLI, lets you choose the assistant output language, and allows custom UI language packs.

## Overview

From a user point of view, Qwen Code’s “internationalization” spans multiple layers:

| Capability / Setting     | What it controls                                                       | Where stored                 |
| ------------------------ | ---------------------------------------------------------------------- | ---------------------------- |
| `/language ui`           | Terminal UI text (menus, system messages, prompts)                     | `~/.qwen/settings.json`      |
| `/language output`       | Language the AI responds in (an output preference, not UI translation) | `~/.qwen/output-language.md` |
| Custom UI language packs | Overrides/extends built-in UI translations                             | `~/.qwen/locales/*.js`       |

## UI Language

This is the CLI’s UI localization layer (i18n/l10n): it controls the language of menus, prompts, and system messages.

### Web Shell and Desktop

The Web Shell (including Qwen Code Desktop) reads the same `general.language` setting. Built-in UI catalogs are `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`; Arabic renders right-to-left, and keys it does not cover fall back to English. Custom packs in `~/.qwen/locales/` apply to the CLI only; they are not loaded by the Web Shell.

### Setting the UI Language

Use the `/language ui` command:

```bash
/language ui zh-CN    # Chinese
/language ui en-US    # English
/language ui ru-RU    # Russian
/language ui de-DE    # German
/language ui ja-JP    # Japanese
/language ui ko-KR    # Korean
/language ui pt-BR    # Portuguese (Brazil)
/language ui fr-FR    # French
/language ui es-ES    # Spanish
/language ui ca-ES    # Catalan
```

Aliases are also supported:

```bash
/language ui zh       # Chinese
/language ui en       # English
/language ui ru       # Russian
/language ui de       # German
/language ui ja       # Japanese
/language ui ko       # Korean
/language ui pt       # Portuguese
/language ui fr       # French
/language ui es       # Spanish
/language ui ca       # Catalan
```

### Scope flags

`/language ui <language> --global` saves the language in user settings;
`/language ui <language> --project` saves it in the trusted workspace settings.
In a trusted workspace, a language set for the workspace takes precedence while
it is set, so a `--global` change does not switch this workspace away from it.
Clear the workspace value (or run `--project`) and restart to apply the saved
user language.

### Auto-detection

On first startup, Qwen Code detects your system locale and sets the UI language automatically.

Detection priority:

1. `QWEN_CODE_LANG` environment variable
2. `LANG` environment variable
3. System locale via JavaScript Intl API
4. Default: English

## LLM Output Language

The LLM output language controls what language the AI assistant responds in, regardless of what language you type your questions in.

### How It Works

The LLM output language is controlled by a rule file at `~/.qwen/output-language.md`. This file is automatically included in the LLM's context during startup, instructing it to respond in the specified language.

### Auto-detection

On first startup, if no `output-language.md` file exists, Qwen Code automatically creates one based on your system locale. For example:

- System locale `zh` creates a rule for Chinese responses
- System locale `en` creates a rule for English responses
- System locale `ru` creates a rule for Russian responses
- System locale `de` creates a rule for German responses
- System locale `ja` creates a rule for Japanese responses
- System locale `ko` creates a rule for Korean responses
- System locale `pt` creates a rule for Portuguese responses
- System locale `fr` creates a rule for French responses
- System locale `es` creates a rule for Spanish responses
- System locale `ca` creates a rule for Catalan responses

### Manual Setting

Use `/language output <language>` to change:

```bash
/language output Chinese
/language output English
/language output Japanese
/language output German
```

Any language name works. The LLM will be instructed to respond in that language.

> [!note]
>
> After changing the output language, restart Qwen Code for the change to take effect.

### File Location

```
~/.qwen/output-language.md
```

## Display Translation

Display translation leaves the model's language alone and translates what you read. With `general.displayLanguage` set to `zh-CN` (Simplified Chinese), `en` (English), `ru` (Russian), `ja` (Japanese) or `ko` (Korean), completed replies and the thoughts you open are shown in that language. This works in the Ink and OpenTUI terminals and in the Web Shell.

```json
{
  "general": { "displayLanguage": "zh-CN" }
}
```

You can also set **Language: Display Translation** on the **User** tab in `/settings` or in the Web Shell's settings. User and system settings can enable it for new sessions, including sessions in an untrusted workspace.

- **Only the display changes.** The model still works in its own language. The stored conversation, what the model reads in later turns, `/copy` and the Web Shell's copy buttons keep the original.
- **Some blocks are left as they are.** A block that is already in the target language, or that is only code, is not translated. With English as the target, a block written mostly in Latin script counts as English, so French or German replies are not translated. With Russian as the target, a block written mostly in Cyrillic script counts as Russian, so Ukrainian or Bulgarian replies are not translated. With Japanese as the target, a block that contains Hiragana or Katakana counts as Japanese. Kanji-only prose stays eligible, because it cannot be told apart from Chinese. With Korean as the target, a block written mostly in Hangul counts as Korean.
- **Translation waits for a block to finish.** A reply block shows its original text while it streams and switches to the translation once it is complete. A thought is translated when you open it, so a thought that stays collapsed costs nothing.
- **Each translation is a model call.** Every translated block and opened thought costs one call to the [fast model](../configuration/settings.md#fastmodel), or to the session's model when none is set. A fast model without thinking keeps each translation inside the 30 seconds a row may take. A block whose call runs out of time, fails or returns an incomplete translation keeps its original text. A reload or a second Web Shell tab reuses the translations, but a resumed session translates the rows it shows again.
- **The text goes to the fast model's provider.** Each translated block is sent to the fast model's endpoint. If your fast model uses a different provider than your session model, that provider receives the text.
- **Some views stay in the original.** Tool output, collapsed thinking rows, subagent views, exported transcripts and headless output are not translated. Ink translates only with its virtualized history (`ui.useTerminalBuffer`, on by default). With history in the terminal scrollback, a printed row cannot change.
- **Some sessions turn it off.** Like installed Mods, it does not run with `disableAllHooks`, managed hooks, bare mode, safe mode, a sandbox, an execution environment or in a session run by a workspace agent.
- **The thought translate button goes away.** In the Web Shell, a translated thought no longer shows its translate button.

Display translation runs after any installed [Mods](../extension/mods.md) finish rewriting a reply or thought. A translation that changes any code, math, inline HTML, link target or image is discarded, and the whole block keeps its original text.

## Configuration

### Via Settings Dialog

1. Run `/settings`
2. Find "Language" under General
3. Select your preferred UI language

### Via Environment Variable

```bash
export QWEN_CODE_LANG=zh
```

This influences auto-detection on first startup (if you haven’t set a UI language and no `output-language.md` file exists yet).

## Custom Language Packs

For UI translations, you can create custom language packs in `~/.qwen/locales/`:

- Example: `~/.qwen/locales/it.js` for Italian
- Example: `~/.qwen/locales/fr.js` for French

User directory takes precedence over built-in translations.

> [!tip]
>
> Contributions are welcome! If you’d like to improve built-in translations or add new languages.
> For a concrete example, see [PR #1238: feat(i18n): add Russian language support](https://github.com/QwenLM/qwen-code/pull/1238).

### Maintaining `zh-TW` (Traditional Chinese for Taiwan)

`zh-TW` is **not** an automatic OpenCC s2t conversion of `zh.js` — it is a hand-maintained Taiwan-vocabulary translation. When adding or updating keys, please follow the conventions below.

The "CI enforced?" column indicates whether `npm run check-i18n` will fail the build on a violation. Rows marked **No** are style guidance enforced by review only — typically because the offending form has a legitimate non-UI meaning (`文件` can mean "document", `打開` is colloquially fine in Taiwan).

| Avoid                 | Use instead           | CI enforced? | Reason                                                                                                                                                                           |
| --------------------- | --------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 文件 (file)           | 檔案                  | No           | Taiwan term for filesystem files (but `文件` can legitimately mean "document")                                                                                                   |
| 服務器 / 服务器       | 伺服器                | Yes          | Taiwan term for "server"                                                                                                                                                         |
| 菜單 / 菜单           | 選單                  | Yes          | Taiwan term for "menu"                                                                                                                                                           |
| 鏈接 / 链接           | 連結                  | Yes          | Taiwan term for "link" (bare `鏈` is fine — e.g. 區塊鏈)                                                                                                                         |
| 打開                  | 開啟                  | No           | Taiwan-preferred verb for "open" (UI); `打開` is colloquially common                                                                                                             |
| 爲 / 啓 / 曆史 / 鏈接 | 為 / 啟 / 歷史 / 連結 | Yes          | Variant Traditional forms from raw OpenCC s2t. Note: `曆` is context-dependent and correct in calendar terms (日曆, 農曆, 西曆); CI only flags the bigram `曆史`, not bare `曆`. |

If you are not a Traditional Chinese speaker and need to bootstrap a value, **do not paste raw OpenCC `s2t` output**: the default s2t profile emits variant Traditional characters (e.g. 爲, 啓) that Taiwan does not use, and never rewrites Mainland-Chinese vocabulary (服務器, 菜單). Prefer `s2twp.json` (Simplified → Taiwan with phrase mapping) as a starting point and then ask a Taiwan-Chinese speaker to review.

The `check-i18n` script (run in CI via `npm run check-i18n`) will fail the build if any of the CI-enforced substrings above end up in a `zh-TW` value. See `scripts/check-i18n.ts → ZH_TW_FORBIDDEN_PATTERNS` for the full list. If a translation legitimately needs to contain a CI-forbidden substring, add its key to `ZH_TW_ALLOWED_EXCEPTIONS` in the same file with a brief justification.

> [!note]
>
> The check uses plain substring matching, which does not understand Chinese word boundaries. A bigram pattern can therefore false-positive across compound-word boundaries — for example, `區塊鏈接口` (= `區塊鏈` + `接口`) contains the substring `鏈接` even though neither word is incorrect. If you hit a surprising CI failure of this kind, add the translation key to `ZH_TW_ALLOWED_EXCEPTIONS` rather than removing the pattern.

### Language Pack Format

```javascript
// ~/.qwen/locales/it.js
export default {
  Hello: 'Ciao',
  Settings: 'Impostazioni',
  // ... more translations
};
```

## Related Commands

- `/language` - Show current language settings
- `/language ui [lang]` - Set UI language
- `/language output <language>` - Set LLM output language
- `/settings` - Open settings dialog
