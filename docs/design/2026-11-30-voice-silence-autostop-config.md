# Configurable voice silence auto-stop

[English](2026-11-30-voice-silence-autostop-config.md) | [简体中文](2026-11-30-voice-silence-autostop-config.zh-CN.md)

Status: implemented in this PR.

## Problem

Tap-mode voice dictation stops and submits the prompt after sustained
silence. The silence judgement is hard-coded: the native capture addon stops
counting speech below an amplitude of `0.03` of int16 full scale and fires
after `2.0` seconds of it (`packages/audio-capture/native/audio_capture.cc`),
and the SoX fallback mirrors the same values in its `silence` effect
arguments. Both values are constants; users cannot tune or disable them.

Real recordings show the threshold is mis-calibrated for ordinary microphones:
speech whose playback sounds perfectly fine can measure below `0.03` mean
amplitude per frame, so continuous speech is classified as silence and the
recording stops mid-sentence and submits a truncated prompt
([#18330](https://github.com/QwenLM/qwen-code/issues/18330)). Raising the
duration alone does not fix that variant — speech below the threshold is
silence at any duration — so the threshold itself must be tunable.

## Current state

- `packages/audio-capture/native/audio_capture.cc`: `kSilenceThreshold` and
  `kSilenceDurationSecs` constants, read-only from JS.
- `packages/cli/src/ui/voice/native-audio-recorder.ts`: polls
  `backend.silenceDetected()` every 200 ms.
- `packages/cli/src/ui/voice/sox-recorder.ts`: fixed
  `silence 1 0.1 3% 1 2.0 3%` effect arguments.
- `packages/cli/src/ui/hooks/use-voice-input.ts`: tap mode arms
  `silenceDetection` with a fixed `onAutoStop`; hold mode never arms it.
- Settings expose `general.voice.{enabled,mode,language,keytermsFile,refineTranscript}`.

## Goals

1. Make the silence auto-stop duration configurable, with `0` as a kill
   switch that disables auto-stop entirely.
2. Make the silence amplitude threshold configurable so users whose normal
   speech measures below the default are not cut off mid-sentence.
3. Preserve today's behavior exactly when the new settings are absent:
   defaults `2` seconds and `0.03` amplitude, same defaults for both the
   native and SoX backends.

## Scope boundaries

- Tap mode only. Hold mode never auto-stops and is unchanged.
- The Web Shell / daemon voice surface is untouched: it does not use the
  terminal silence-detection path.
- No changes to the waveform, keybindings, status text, or the `/voice`
  command.

## Proposed solution

Two settings under the existing `general.voice` object, following the
established schema convention (`type`/`label`/`category`/`requiresRestart`/
`default`/`minimum`/`maximum`/`description`/`showInDialog: false`):

- `general.voice.silenceStopSeconds` (number, default `2`, range 0–60):
  seconds of sustained silence before tap-mode recording stops and submits.
  `0` disables the auto-stop (tap twice to finish).
- `general.voice.silenceThreshold` (number, default `0.03`, range
  0.001–1): amplitude fraction of full scale below which input counts as
  silence, mirroring the SoX `silence` percent convention.

Plumbing:

1. `packages/cli/src/services/voice-settings.ts`: `readVoiceSilenceStopSeconds`
   and `readVoiceSilenceThreshold` validate user input at this boundary and
   return `undefined` for anything out of range or non-numeric, meaning
   "use the recorder default".
2. `packages/cli/src/ui/hooks/use-prompt-voice-input.ts` reads both and
   passes them to `useVoiceInput`.
3. `packages/cli/src/ui/hooks/use-voice-input.ts` forwards them in
   `VoiceRecorderStartOptions` (`silenceStopSeconds`, `silenceThreshold`).
   In tap mode, `silenceStopSeconds === 0` arms the recorder with
   `silenceDetection: false` instead of `true`.
4. `packages/cli/src/ui/voice/native-audio-recorder.ts` forwards both to
   `backend.startRecording`.
5. `packages/audio-capture/src/index.ts` extends `AudioCaptureOptions`.
6. `packages/audio-capture/native/audio_capture.cc` reads
   `silenceThreshold`/`silenceStopSeconds` doubles from the start options
   (new `GetDoubleProperty` helper), stores them on the recorder state, and
   uses them in the data callback instead of the constants. The constants
   remain as the defaults; out-of-range values fall back to them.
7. `packages/cli/src/ui/voice/sox-recorder.ts` builds its `silence` effect
   arguments from the options (threshold as a percent string, e.g. `0.02`
   → `"2%"`; `silenceStopSeconds: 0` omits the effect).

## Design decisions and rationale

- **One tunable setting per quantity, no separate boolean enable switch.**
  `silenceStopSeconds: 0` already expresses "off"; a second
  `enabled: false` flag could contradict the duration value and doubles the
  settings surface for no capability gain.
- **Threshold is a fraction of full scale, not dBFS.** It matches the SoX
  percent convention the codebase already documents (`3%`), keeps the two
  backends on one scale, and avoids introducing a unit conversion for users
  to get wrong.
- **Defaults unchanged.** Existing users keep identical behavior; the fix
  for mis-calibrated microphones is opt-in per user.
- **Validation lives in the reader, invalid values mean "default", and the
  native addon re-clamps.** Settings can be hand-edited JSON; every layer
  between the file and the addon treats nonsense as absent rather than
  throwing mid-recording.
- **JS-level disable needs no addon change; JS-level tuning does.** The
  silence flag is computed inside the native addon, so a tunable duration or
  threshold must be passed into `startRecording`. Older addons ignore the
  new keys via their existing fallback readers.

## Constraints

- `packages/cli/src/config/settingsSchema.ts` is core infrastructure;
  changes there follow the repo's core-infrastructure gate and stay
  additive.
- The generated `packages/vscode-ide-companion/schemas/settings.schema.json`
  is regenerated by the build, never hand-edited.
- `showInDialog: false` matches every sibling voice setting; the settings
  dialog look-and-feel is unchanged.

## Risks

- A user-set threshold of exactly the speech floor can still truncate;
  the docs describe lowering it further.
- Very long durations let recordings grow toward the 10 MiB PCM cap, at
  which point the native addon flags silence and finalizes; that is the
  existing overflow behavior, unchanged.
- `maximum: 60` bounds pathological durations without new UI.

## Validation plan

- Unit tests: native recorder forwards tuning to the backend; SoX builds
  default, custom, and disabled effect argument sets; hook forwards tuning
  and disarms detection at `silenceStopSeconds: 0`; schema test unchanged
  shape.
- Native addon compiles via `npm run build:native` in
  `packages/audio-capture`.
- Full repo build regenerates the settings JSON schema with both new keys.
- Manual: record with `general.voice.silenceThreshold` lowered below the
  speaker's measured level and confirm continuous speech no longer
  auto-stops; set `silenceStopSeconds: 0` and confirm tap-twice is the only
  way to finish.

## Acceptance criteria

- With no new settings present, behavior is byte-identical to before
  (defaults `2` s / `3%`, both backends).
- `silenceStopSeconds: 0` disables auto-stop on both backends.
- A threshold lower than the user's speech level prevents mid-sentence
  auto-stop.
- Both settings validate out-of-range input as "use default".

## Open questions

- Whether the settings dialog should eventually surface these knobs
  (`showInDialog`) — left out to match the existing voice settings and keep
  this change additive.
