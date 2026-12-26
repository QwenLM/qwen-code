# ACP child on the Harness kernel: E2E test plan

Design: [docs/design/2026-12-24-qwen-acp-server.md](../../docs/design/2026-12-24-qwen-acp-server.md)

## Baseline

Before the change, with a local build from 2026-12-03, `qwen serve` with `QWEN_CLI_ENTRY` set to `packages/qwen/dist/main.js`:

- `POST /session` returned 500: "ACP child did not acknowledge the required external tool guard".
- With a stdio shim that only added the acknowledgment, a requested session id returned 500 `session_id_not_honored`. Without a requested id, a turn completed and `DELETE /session/:id` returned 500 with `-32601`.

## Automated: `qwen --acp` with a fake model

`packages/qwen/e2e/acp.e2e.test.ts` starts the built CLI in a sandbox.

Started as the daemon does:

1. The handshake echoes only channel liveness and the tool guard.
2. The requested id is used in lower case; a duplicate, including one whose session is closed, and an invalid id are refused.
3. A turn completes, ping and resource answer, close succeeds, and an unimplemented method answers `-32601`.
4. A missing parent capability fails the handshake.
5. A shell command runs when the daemon allows it and does not see the private variables. It does not run when the daemon denies it or fails, even with `disableAllHooks`.
6. The daemon judges the command a user hook rewrote, and learns where an earlier `cd` left the shell.

Started as an editor does: the response has no `_meta`, ids are random, and a turn and the standard `session/close` work.

```bash
npm run build
cd packages/qwen && npx vitest run --config e2e/vitest.config.ts acp.e2e
```

## Manual: the current `qwen serve` with the new child

Start `packages/cli/dist/index.js serve` in a temporary HOME with `QWEN_CLI_ENTRY` set to the new entry, a fake model and `permissions.allow: ["Bash"]`, then call REST and SSE.

Result on macOS, 2026-12-24:

| Step | Result |
| --- | --- |
| Create a session with a requested id | 200, same id |
| Create it again / with an invalid id | 409 / 400 |
| Send a prompt | `turn_complete`, reply streamed over SSE |
| Model runs `touch inside.txt` | Runs |
| Model runs `git -C <outside repo> config …` | Denied by the daemon's shell guard; the other repository is unchanged |
| After `cd sub`: `git -C .. config …` / the same on the outside repo by relative path | Runs / denied |
| Close the session | 204 |
| Reuse the closed id | Refused, as HTTP 500 (known limit) |

## Not run

- Web Shell in a browser.
- Windows and Linux.
- A real sub-agent in its own worktree; a unit test covers the directory it reports.
