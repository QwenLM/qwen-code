# Mod reads of the session's identity and messages

Design: [docs/design/2026-12-02-mod-session-identity-messages.md](../../docs/design/2026-12-02-mod-session-identity-messages.md).

## Setup

- Build and bundle: `npm run build && npm run bundle`.
- Isolated `HOME` with `experimental.mods: true` and folder trust off.
- A loopback OpenAI-compatible fixture: the first request answers with text and a `read_file` call on `notes.txt`; the next answers `The notes say alpha.`
- Probe plugin `p-session`, installed with `qwen extensions install <dir> --consent`:
  - its `/probe` command returns `$.session.identity()`, `$.session.messages()` and `$.session.messages({ last: 2 })`;
  - its `turn.complete` hook logs the rows, a `last` read, an `after` read, an unknown `after` and an `agentId` read.

## Test groups

### Headless (`qwen -p … --output-format json`)

1. `/probe` in a fresh session: identity is `{kind: "api-key", isVerified: false}`; both message reads answer `[]` or the probe's own rows; no error.
2. A prompt whose turn calls `read_file`: the `turn.complete` log holds the user row, the assistant row with the `read_file` use paired with its result text, the tool-result user row, and the final assistant row; `last` rows carry `uuid`; the `after` read returns the newest row; the unknown `after` and `agentId` answer `{deny}`.

### Interactive (tmux, Ink)

3. After one prompt with a tool call, `/probe` shows the same rows as group 2, and identity as in group 1.

## Baseline (Qwen Code 0.28.7, global CLI)

- 1: `identity ! Error: Mod API not supported: $.session.identity`, `messages ! Error: Mod API not supported: $.session.messages` (both forms).

## Results (2026-12-02, bundled CLI from this branch)

- 1 (headless, fresh): first run answered `all`/`last` with `Unable to load active transcript for session …` — no record is written before the first turn. Fixed: the host answers `[]` while the transcript cursor holds no record. Rerun: `{"identity":{"kind":"api-key","isVerified":false},"all":[],"last":[]}`. With `--chat-recording=false`: same.
- 2 (headless, tool turn): `integration-tests/cli/mods-session-messages.test.ts` passes — four rows, `read_file` use paired with `alpha notes`, `last` rows with `uuid`, `after` gives the newest row, unknown `after` and `agentId` deny, identity `api-key`.
- 3 (Ink, tmux): fresh `/probe` answers `[]` rows; after "What do the notes say?" (one `read_file` call), `/probe` shows the same four rows, the `read_file` use with `text: "alpha notes\n"`, and the two `last` rows with `uuid`.
- `tool.call` hook (headless, p-tool plugin): reading before and after `next(e)` does not stall (run took 4 s); both reads show the assistant row with the `read_file` call unanswered — the result is recorded after the hook returns.
- ACP: `mods-acp` now logs each answered turn's user prompts from `$.session.messages()`; with two sessions in one process, each reads only its own (`Hello one | Hello two` vs `Hello three`), in both the legacy and shared agent-loop variants.
- Size: a row too large on its own (40 parallel calls with 8000-character Chinese inputs) is answered cut to 1024 characters in every kind of read; a read at the host's 252 KiB budget reaches the Mod through a hook on the real worker, and the same test fails at a budget of `MOD_MAX_BYTES - 10`.
