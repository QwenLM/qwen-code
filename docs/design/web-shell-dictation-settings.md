# Web Shell dictation settings

[English](web-shell-dictation-settings.md) | [简体中文](web-shell-dictation-settings.zh-CN.md)

## Problem and scope

Choosing a transcription model only sets `voiceModel`. A new installation still has no microphone button. Put manual dictation controls next to that picker in Settings → Model. Keep the defaults (off, hold, automatic language). This is text input, not Qwen Live. Settings must never request microphone access or change the recording protocol.

## Design

- `/workspace/voice` infers the write layer; `/workspaces/:workspace/voice` fixes it to Workspace. Neither can remove one override. Use the existing settings SDK and allowlist only `general.voice.enabled`, `general.voice.mode` and `general.voice.language`. Keep the existing picker, annotate its options with the daemon's transport and explain HTTPS or localhost and browser permission. Without a model, guide the user to the picker; never block turning off.
- Only offer the new rows for supported, trusted local targets with descriptors. The primary settings endpoint handles explicit User or Workspace writes. Qualified settings are Workspace-only and use the selected runtime, not the primary. Show the user-layer value independently of workspace overrides. An empty language explicitly requests automatic recognition; Reset removes just that layer. Validate explicit enablement against the corresponding model configuration before committing. Do not require a working model to disable or remove overrides.
- Keep the three descriptors in an optional `dictationSettings` field outside `settings`. Older clients would otherwise render generic controls for the primary workspace even when another workspace owns the composer. When the workspace is the home directory, offer only User on the primary route. Reject workspace writes and resets under the settings lock. Return the voice endpoint's sign-in error if the subscription session has expired.
- Reuse per-field saving, error and reload handling. Successful saves and resets advance the existing user-wide or target-specific voice revision. The composer re-reads voice status even without an event echo. Do not synthesize rows on old daemons or fall back on a failed qualified request.

## Acceptance

With isolated settings and simulated capabilities, verify first use, selection without activation, real-time versus post-recording labels, manual activation and shutdown, mode and language changes, inheritance and reset, rejected writes, missing capabilities and workspace switches. Check that only the intended composer refreshes on a workspace write. No microphone, ASR service or shared daemon is needed.
