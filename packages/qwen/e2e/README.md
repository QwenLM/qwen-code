# Headless compatibility tests

These tests check that the 0.28 headless usages we promise to keep still work on this CLI, and that the usages we drop fail loudly. They run only the new CLI and assert the contract directly; they do not compare output with 0.28.

```bash
npm run build                          # from the repository root
cd packages/qwen && npm run test:e2e
```

Each run gets its own temporary HOME, project and git config, an OpenAI-compatible fake model that replays a script in request order, and a black-hole proxy. Nothing from the developer's environment reaches the CLI except `PATH` and locale. The sandbox sets `QWEN_TELEMETRY_DISABLED=1`, because telemetry does not go through the proxy; only `telemetry.e2e.test.ts` removes it, and it sends to a local receiver.

To test a [single-file executable](../README.md#single-file-executable) instead of `dist/main.js`, name it in `QWEN_E2E_EXECUTABLE`. This skips the cases that need V8 coverage or `NODE_OPTIONS` and adds `executable.e2e.test.ts`:

```bash
QWEN_E2E_EXECUTABLE=/path/to/qwen npm run test:e2e
```

## Conventions

- A test name starts with the ledger ids it covers, for example `[H-OUT-json]`.
- A compatibility item that is not implemented yet is written with `pending(name, today, contract)`. It passes only while `contract` fails the way listed in `today`: patterns matched against the assertion message and the last run's stderr and stdout. If the failure changes, or the item lands, the case goes red; for the latter, change it to `it`.
- A compatibility item we decided not to do is written with `it.skip`, with the reason in a comment above it. The skipped case keeps the full contract so it can come back if the decision changes.
- A missing `dist/main.js` stops the whole run, so a broken build cannot make pending cases look as expected.
- 0.28 tool names (`run_shell_command`, `read_file`, ...) are not supported; naming one must be rejected at startup, and those cases live in `rejected.e2e.test.ts`.
- `fixtures/sessions/` holds sessions recorded with Qwen Code 0.29.2 (text, a tool call, two turns, a compressed history); `sandbox.seedLegacySession` places one where 0.x keeps sessions for the sandbox's project. Regenerate them with `npx tsx e2e/fixtures/generate.ts` rather than editing them by hand.
- Accepted differences (exit code numbers, extra stream-json frames, hook payload fields, and so on) belong in the release note, not here.
