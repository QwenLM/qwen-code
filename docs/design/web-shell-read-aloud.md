# Web Shell Read Aloud (TTS) for Assistant Responses

[English](web-shell-read-aloud.md) | [简体中文](web-shell-read-aloud.zh-CN.md)

Status: Implemented (`#17770`)

## Problem Statement

Qwen Code Desktop and Web Shell support voice input (dictation and Live Voice)
but offer no built-in voice output to read individual assistant responses aloud.
Users reading long structured answers on desktop, phone, or tablet need a
one-click "Read aloud" button on each assistant message, with a privacy-safe
local/offline engine option so sensitive responses are never uploaded to cloud
TTS services.

## Goals & Non-Goals

### Goals

- Add a one-click **Read aloud / Stop reading** button to each assistant
  message footer in Desktop and Web Shell chat UI.
- Enforce a privacy-first **Local / offline voices only** option (enabled by
  default) that restricts playback strictly to on-device voices
  (`SpeechSynthesisVoice.localService === true`) and fails closed rather than
  silently falling back to remote cloud voices.
- Provide browser-scoped settings under **Settings → UI → Read aloud**
  (`builtin:read-aloud`) for local-only mode, voice selection (with automatic
  script/language matching), and playback speed (`0.75×`–`2×`), persisted in
  `localStorage`.
- Clean Markdown formatting and chunk long responses along paragraph/sentence
  boundaries so Chromium and mobile browsers do not silently truncate long
  answers.
- Keep exported HTML transcripts unaffected (zero runtime JS or i18n growth
  in `--mode transcript`).

### Non-Goals

- Bundling a heavy client-side neural TTS runtime (e.g., ONNX/WASM Piper or
  Kokoro weights) into the Web Shell bundle.
- Adding a cloud TTS HTTP endpoint on `qwen serve`. Future cloud or external
  local TTS providers can be added behind the same read-aloud controller.
- Terminal CLI/TUI audio playback.

## Proposed Solution

### Architecture

All read-aloud logic lives in `packages/web-shell/client/read-aloud/`:

- `speech-text.ts`: Pure helpers to strip Markdown into listenable prose
  (`extractSpeechText`), split long text into bounded sentence/paragraph chunks
  (`splitSpeechChunks`), detect dominant non-Latin script for auto language
  matching (`detectSpeechLang`), and select an eligible voice honoring
  `localOnly` (`selectSpeechVoice`).
- `read-aloud-controller.ts`: Singleton external store (`useSyncExternalStore`)
  managing active playback across panes, browser `localStorage` persistence
  (`qwen-code-web-shell-read-aloud`), async `voiceschanged` discovery,
  synchronous fast-path `speechSynthesis.speak()` inside click gestures for
  Safari/iOS compatibility, and `pagehide`/`beforeunload` cleanup.
- `ReadAloudButton.tsx` (and `ReadAloudButton.transcript-stub.tsx`): Footer
  action rendered in `AssistantMessage.tsx` alongside Copy / Copy Markdown.
  Hides itself when `window.speechSynthesis` is unsupported or in document
  export mode. Keeps the message footer visible while speaking or displaying a
  playback notice. Playback is keyed by message id rather than the row's mount
  identity, so a row unmounted by the virtualized transcript keeps speaking and
  re-attaches on remount; the message being removed, its session closing or
  switching, and `pagehide`/`beforeunload` cancel it.
- `ReadAloudSettingsRow.tsx`: Browser-scoped settings row rendered under
  **Settings → UI** (`builtin:read-aloud`), searchable by `tts`, `speech`, and
  localized labels.
- `messages.ts` (and `messages.transcript-stub.ts`): Localized copy for all
  five Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`), stubbed out of
  the exported transcript build in `packages/web-shell/vite.lib.config.ts`.

### Design Decisions & Trade-offs

1. **Native Web Speech API (`window.speechSynthesis`) over bundled WASM TTS**:
   Works immediately in Desktop (Tauri WebView), desktop browsers, and mobile
   browsers with zero bundle bloat and zero new dependencies. Trade-off: voice
   quality depends on OS-installed voices.
2. **Fail-closed `localOnly: true` default**: When `localOnly` is enabled and
   the device reports no `localService === true` voices, playback refuses to
   call `speechSynthesis.speak()` and surfaces an inline status notice pointing
   to Settings. This prevents silent cloud uploads of private replies.
3. **Code-block handling**: Fenced code blocks are omitted when surrounding
   prose exists so long technical answers remain listenable without injecting
   hardcoded words into multilingual responses. Code-only replies fall back to
   speaking the unwrapped code text.

## Constraints & Risks

- **Browser `voiceschanged` timing**: Chromium returns `[]` from `getVoices()`
  until `voiceschanged` fires. The controller speaks synchronously when voices
  are already populated (preserving Safari/iOS user activation) and waits up to
  400 ms for `voiceschanged` when empty.
- **Exported transcript bundle budget**: Both `ReadAloudButton.tsx` and
  `read-aloud/messages.ts` are stubbed in `vite.lib.config.ts` so
  `packages/web-templates` export-HTML bundle size stays unchanged.

## Validation Plan & Acceptance Criteria

- Unit tests (`speech-text.test.ts`, `read-aloud.test.tsx`) verify Markdown
  cleaning, chunking, script detection, fail-closed local-only filtering,
  single-active-playback switching, session/message-removal cancellation,
  `voiceschanged`
  waiting, settings persistence, and transcript stubs.
- `i18n.test.ts` pins key parity across `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`.
- `settings.test.ts` and `SettingsMessage.dom.test.tsx` cover `builtin:read-aloud`
  visibility and exclusion.
- `build-artifact.test.ts` and `packages/web-templates` export-HTML build confirm
  zero read-aloud code or copy leaks into the document export bundle.
- Browser verification confirms visible rendering and interactive play/stop and
  settings toggle behavior in Web Shell.
