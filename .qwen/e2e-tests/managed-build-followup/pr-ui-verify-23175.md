# pr-ui-verify: Managed local dev launcher CLI copy — PR #23175

## Verification target

- PR: https://github.com/QwenLM/qwen-code/pull/23175
- Code head verified: `0604ca8b5270e278f34c42f0a121a28c64056823`
- Date: 2026-12-30 (UTC+8)
- Host: macOS arm64, Node.js `v22.23.3`, pnpm `v11.24.0`, OpenJDK `21.0.13`, Maven real reactor build

This report is committed as a report-only change after the verified code head. Production/code files are unchanged between the verified code head and the report commit (`git diff 0604ca8b52..HEAD -- . ':!.qwen'` is empty).

## Method

Real-process CLI observations, not unit-test fixtures or mocks:

- Run the actual launcher entrypoint `node scripts/managed-local-dev.mjs --help` and capture stdout.
- Temporarily move `dist/cli.js` away, run the real launcher with `--skip-java-build --skip-js-build --dry-run`, capture the exact error message and exit code, then restore `dist/cli.js`.
- Run a real `npm run build:managed` (real Maven `clean install` + `clean package` reactor) followed by `node scripts/managed-local-dev.mjs --dry-run`.
- Start the live local Managed server via `node scripts/managed-local-dev.mjs --skip-java-build --skip-js-build --port 0 --token <redacted> --managed-data-dir <tmp>`, query `/` and `/health` with the bearer token, send `SIGTERM`, and verify process teardown.

## Per-claim verdicts

| Visible claim | Command | Observed evidence | Verdict |
| --- | --- | --- | --- |
| `--help` documents the delegated Managed JS/Web Shell build for `--skip-js-build` | `node scripts/managed-local-dev.mjs --help` | stdout line: `  --skip-js-build      Skip delegated Managed JS/Web Shell build (reuse existing dist/cli.js)` | PASS |
| Missing `dist/cli.js` with `--skip-js-build` gives the updated `npm run build:managed` guidance | move `dist/cli.js` aside; `node scripts/managed-local-dev.mjs --skip-java-build --skip-js-build --dry-run` | exit code `1`; stderr: `[dev:managed-local] Error: --skip-js-build was passed, but <repo>/dist/cli.js does not exist. Re-run without --skip-js-build or run \`npm run build:managed\` (or \`npm run build -- --managed --no-java\`).`; `dist/cli.js` restored | PASS |
| Real launcher dry-run resolves the real server JAR and stages/reuses the managed runtime | `npm run build:managed`; `node scripts/managed-local-dev.mjs --dry-run` | real Maven reactor `BUILD SUCCESS` (28.007s); dry-run logs `Reusing up-to-date CLI bundle: .../dist/cli.js` and `Managed runtime staged at .../0.34.0/darwin-arm64 (cli=0.34.0, sha256=087332054db7...)`; plan JSON contains real `serverJar`, `runtimeDir`, `cliEntry`, and `command` | PASS |
| Live local Managed server serves the Web Shell and health endpoint, then exits cleanly | `node scripts/managed-local-dev.mjs --skip-java-build --skip-js-build --port 0 --token <redacted> --managed-data-dir <tmp>` | `GET /` → HTTP `200`, `29,354` bytes with `<html>`; `GET /health` → HTTP `200` `{"status":"ok"}`; `SIGTERM` → exit code `0`; `0` lingering processes | PASS |

## Additional checks at this head

- Affected suites: 9 relevant test suites `114 passed`; after final formatting, 5 edited/related suites `67 passed`.
- Adversarial mutation probes: 8/8 caught (`0` escaped), including new `needsJsBuild` `sourceMtimeMs` return and caller reuse probes, plus prior schema-order, watch-closure, POM-hardening, and docs-deletion guards.
- Prettier, ESLint, `oxlint --deny-warnings` (112 rules), `@qwen-code/serve` typecheck, `@qwen-code/qwen-code` typecheck, and test-file-size gate: clean.

## Result

4/4 visible claims PASS on code head `0604ca8b5270e278f34c42f0a121a28c64056823`.
