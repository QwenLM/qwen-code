# Web Shell E2E Smoke Speedup (`vite preview` + `@smoke` Curation)

[English](2026-12-25-webshell-e2e-speedup.md) | [简体中文](2026-12-25-webshell-e2e-speedup.zh-CN.md)

Status: Implemented locally on `perf/webshell-e2e-speedup` (CI workflow opt-in deferred to follow-up once PR #22402 lands to avoid `.github/workflows/ci.yml` merge conflicts).

## Problem Statement

The `web-shell E2E Smoke` CI lane currently runs 4 shards of `npm run test:e2e:smoke --workspace=packages/web-shell` at 30–55 minutes per shard (~160 runner-minutes per PR). Two independent bottlenecks compound each other:

1. **Unbundled dev-server tax (`vite dev`)**: `packages/web-shell/playwright.config.ts` launches `npm run dev` on every shard, even though `test_build` has already built `packages/web-shell/dist/`. Every browser navigation downloads hundreds of unbundled ESM modules and triggers on-demand Vite TypeScript/CSS transforms, plus up to 45 s of `global-setup.ts` static module warmup.
2. **`@smoke` tag bloat**: 209 of 267 non-visual Playwright spec files (855 syntactic `@smoke` `test()` calls; 1,054 project-weighted executions across `chromium`, `webkit`, `mobile-chromium`, and `mobile-webkit`) carry `@smoke`. Exhaustive 10–42 test edge-case suites and mobile suites (which execute twice: once on `mobile-chromium` and once on `mobile-webkit`) run on every PR instead of the nightly full regression lane (`npm run test:e2e`).

## Goals and Scope Boundaries

### Goals

- Enable an opt-in `WEB_SHELL_E2E_USE_PREVIEW=1` preview mode in `packages/web-shell` that serves the pre-built `dist/` bundle via `vite preview` with full daemon/Managed Agent/WebSocket proxy parity and clean fallback for `/e2e/*` HTML test harnesses.
- Make `bootRetryScenarios.ts` and dynamic-chunk route interceptions compatible with both `vite dev` (`/main.tsx`, `*.tsx`) and `vite preview` (`/assets/index-*.js`, `*-<hash>.js`).
- Curate `@smoke` into a defensible P0 tier (~75% volume reduction) while keeping every major user surface covered by at least 1–2 P0 smoke checks, keeping `web-shell.smoke.spec.ts` and `managed-tool-content.shadow.spec.ts` (`webkit` project) 100% intact, and deleting zero tests from the full E2E suite.

### Non-Goals and Scope Boundaries

- Do not modify `.github/workflows/ci.yml`, `packages/web-shell/scripts/build-steps.mjs`, or Vitest unit tests (`packages/web-shell/client/**/*.test.{ts,tsx}`), which are owned by parallel tracks.
- Do not include `client/e2e/**/*.html` harnesses in the production `dist/` bundle or published npm tarball.
- Do not remove or disable any test in the full `npm run test:e2e` suite (`e2e.yml` nightly `web-shell-browser-regression`).

## Proposed Solution

### 1. Preview-Mode Contract (`WEB_SHELL_E2E_USE_PREVIEW=1`)

#### `packages/web-shell/vite.config.ts`

- Extract `sharedProxy` from `server.proxy` and apply it identically to `preview`:
  ```ts
  preview: {
    cors: false,
    headers: {
      'Referrer-Policy': 'no-referrer',
    },
    proxy: sharedProxy,
  }
  ```
  All daemon routes (`/health`, `/session`, `/events`, `/workspace`, `/daemon/status`, `/daemon/inbox`, `/brand`, `/file`, `/goals`, `/autofix-pr`, `/usage`, `/standalone`, `/live`, `/scheduled-tasks`, etc.), Managed Agent Java routes (`/api/agent/web-shell/v1`, `/v1/agents`), and WebSocket upgrades (`/voice/stream`, `/terminal`, `^/acp/?$`, qualified voice/ACP WS routes) behave identically under `vite preview` and `vite dev`.
- Keep existing `configureDevelopmentMiddleware` (CSP headers, `/settings` SPA rewrite, and one-shot `probeDaemonTarget()`) active on `configurePreviewServer`.
- Add a gated, lazy `/e2e/*` harness fallback middleware (`createE2eHarnessPreviewMiddleware`) inside `configurePreviewServer`, active **only** when `process.env['WEB_SHELL_E2E_USE_PREVIEW'] === '1'`:
  - Production `dist/` only bundles `client/index.html` and `client/sw.js`; it intentionally excludes the 29 `client/e2e/**/*.html` test harnesses (used by `managed-tool-content.shadow.spec.ts`, two cases in `web-shell.smoke.spec.ts`, and several component harness specs).
  - Main-app navigations (`/`, `/session/:id`, `/settings`) and built assets (`/assets/*`, `/sw.js`, `/manifest.webmanifest`) always flow straight to `vite preview`'s static `dist/` handler (`sirv`), never touching Vite dev transforms.
  - Only if a request hits `/e2e/*` does the middleware lazily create one cached in-process Vite middleware-mode server (`middlewareMode: true`, `hmr: { server: previewServer.httpServer }`, `watch: null`, `appType: 'mpa'`) to transform `/e2e/*`, Vite virtual/dep paths (`/@vite/*`, `/@react-refresh`, `/@fs/*`, `/@id/*`, `/node_modules/*`), and existing source files under `client/` (verified with path-traversal guards and `statSync(...).isFile()` so directories like `client/live/` never shadow daemon proxy routes).
  - The lazy dev server closes cleanly on `previewServer.httpServer.once('close', ...)`.
  - When `WEB_SHELL_E2E_USE_PREVIEW` is unset, `configurePreviewServer` registers no harness fallback at all, preserving normal `vite preview` behavior and `vite-config.test.ts`.

#### `packages/web-shell/playwright.config.ts` and `packages/web-shell/package.json`

- Add `"preview": "vite preview"` and `"test:e2e:smoke:p0": "cross-env WEB_SHELL_E2E_USE_PREVIEW=1 playwright test --config playwright.config.ts --grep @smoke"` to `packages/web-shell/package.json`.
- In `playwright.config.ts`, resolve `dist/index.html` via `fileURLToPath(new URL('./dist/index.html', import.meta.url))` (CWD-independent so `scripts/tests/qwen-triage-workflow.test.js` can import the config from the repository root).
- When `process.env['WEB_SHELL_E2E_USE_PREVIEW'] === '1'` and `dist/index.html` exists:
  - Set `webServer.command` to `npm run preview -- --host 127.0.0.1 --port ${port} --strictPort` (invoking `packages/web-shell`'s local Vite 5 binary rather than root-hoisted Vite 7 or network-bound `npx`).
  - Set `use.serviceWorkers: 'block'` because production builds (`import.meta.env.PROD === true`) register `client/sw.js`, whose cache-first `/assets/*-<hash>.*` handler could otherwise bypass Playwright `page.route` hooks across reloads.
  - `client/e2e/utils/global-setup.ts` already exits immediately against `vite preview` because `/main.tsx` and `/App.tsx` return `text/html` rather than `javascript`.
- When `WEB_SHELL_E2E_USE_PREVIEW !== '1'` or `dist/index.html` is absent, `playwright.config.ts` falls back cleanly to `npm run dev -- --host 127.0.0.1 --port ${port}`.
- All 4 Playwright projects (`chromium`, `webkit`, `mobile-webkit`, `mobile-chromium`) and their `testMatch`/`grep`/`devices` contracts remain unchanged.

#### Preview-Safe E2E Interceptions

- `packages/web-shell/client/e2e/utils/bootRetryScenarios.ts`:
  - Replace hardcoded `**/main.tsx` / `pathname === '/main.tsx'` interceptors with `resolveEntryModulePath(baseURL)`, which fetches `/` over loopback `node:http`/`node:https` once per origin and extracts the non-`/@*` `<script type="module" src="...">` pathname (`/main.tsx` in dev, `/assets/index-<hash>.js` in preview).
  - In scenario 4 (`a completed boot keeps the reload budget for later navigations`), fulfill succeeding entry-module fetches with `cache-control: no-store` so HTTP caching across sequential navigations in preview mode cannot bypass the route counter.
- `packages/web-shell/client/e2e/web-shell.files.spec.ts`:
  - Update dynamic-import chunk interceptors (`WorkspaceFileBrowser`, `PierreFilePreview`) to match both `*.tsx` (dev) and `*-<hash>.js` (preview).
- `packages/web-shell/client/e2e/generated-ui.retention.spec.ts`:
  - Move the dev-only `**/main.tsx` source-patching test (`shadowPortals`) off `@smoke` and guard it with `test.skip(process.env['WEB_SHELL_E2E_USE_PREVIEW'] === '1', ...)` so full E2E under preview mode stays green.

### 2. `@smoke` Tier Curation

We define a three-tier boundary between PR-blocking `@smoke` and full regression (`npm run test:e2e`):

1. **Tier 0 (Always Intact)**:
   - `web-shell.smoke.spec.ts`: all 36 core tests kept verbatim.
   - `managed-tool-content.shadow.spec.ts`: all 2 `test()` calls (3 runtime tests including the `expanded` loop) kept verbatim because the `webkit` project runs exclusively against this file with `grep: /@smoke/`.
2. **Tier 1 (Core Surface P0 — 1–3 happy-path/critical tests per surface)**:
   - High-bloat desktop specs trimmed to 1–2 non-loop happy-path P0 checks each (e.g., `web-shell.trajectory.spec.ts` 42→2, `web-shell.files.spec.ts` 40→2, `web-shell.message-deletion.spec.ts` 23→2, `web-shell.session-overview.spec.ts` 16→2, `web-shell.dictation-collapsed-review.spec.ts` 14→1, `web-shell.goals-multi-workspace.spec.ts` 13→2, `generated-ui.retention.spec.ts` 12→2, `web-shell.approval-mode-allowlist.spec.ts` 12→2, `web-shell.composer-task-chips.spec.ts` 12→2, `web-shell.managed-progress.spec.ts` 10→2, `web-shell.scheduled-task-delivery.spec.ts` 10→1, `web-shell.standalone.spec.ts` 10→2, `web-shell.table-fullscreen.spec.ts` 10→2).
   - High-bloat mobile specs (each running 2x across `mobile-chromium` and `mobile-webkit`) trimmed to 1–3 core touch/layout P0 checks each (e.g., `web-shell.composer.mobile.spec.ts` 39→3, `web-shell.followup.mobile.spec.ts` 29→2, `web-shell.touch-caret-issue-17918.mobile.spec.ts` 13→1, `web-shell.composer-host.mobile.spec.ts` 9→1, `web-shell.session-overview.mobile.spec.ts` 9→1, `web-shell.composer-default-collapsed.mobile.spec.ts` 7→1, `web-shell.table-landscape.mobile.spec.ts` 7→1).
   - `bootRetryScenarios.ts` trimmed from 9→3 core P0 contract checks (single-abort reload, abort-storm backoff ladder, reload budget cap), keeping desktop `web-shell.boot-retry.spec.ts` at 4 (3 shared + standalone) and mobile `web-shell.boot-retry.mobile.spec.ts` at 3.
3. **Tier 2 (Full E2E Only — narrow polish, redundant sub-specs, real-daemon mobile spawn, and multi-axis matrix loops)**:
   - Moved off `@smoke` while their parent surface remains gated by Tier 0/1 `@smoke` tests (e.g., `web-shell.parent-message-marker.spec.ts`, `web-shell.dictation-collapsed-boundary.spec.ts`, `web-shell.dictation-draft-boundary.spec.ts`, `web-shell.token-usage.spec.ts`, `web-shell.touch-input-font.mobile.spec.ts`, `hooks-management.real-daemon.mobile.spec.ts`, `web-shell.sidebar-goal-markers.spec.ts`, `web-shell.plan-chip.spec.ts`, `web-shell.event-inbox-{batch,pr,recovery,s5}.spec.ts`, `web-shell.session-supervisor.{model,presentation}.spec.ts`).
   - Every removed `@smoke` test remains active in full `npm run test:e2e` (`e2e.yml` nightly `web-shell-browser-regression`).

## Exact Before / After `@smoke` Counts

Counts are measured statically across all 267 non-visual `packages/web-shell/client/e2e/**/*.spec.ts` files (including the 9→3 shared `bootRetryScenarios` per importing spec and the 2 ternary titles in `web-shell.dictation-draft-boundary.spec.ts`):

| Metric                                                   |       Before (`origin/main`) | After (`perf/webshell-e2e-speedup`) |           Change |
| -------------------------------------------------------- | ---------------------------: | ----------------------------------: | ---------------: |
| Total non-visual E2E spec files                          |                          267 |                                 267 | 0 (none deleted) |
| Total E2E `test()` calls                                 |                        1,290 |                               1,290 | 0 (none deleted) |
| Spec files with `@smoke`                                 | 209 (162 desktop, 47 mobile) |        148 (116 desktop, 32 mobile) |           -29.2% |
| Syntactic `@smoke` `test()` calls (unweighted)           |                          855 |                                 204 |           -76.1% |
| `chromium` project `@smoke` calls                        |                          658 |                                 167 |           -74.6% |
| `webkit` project (`managed-tool-content.shadow.spec.ts`) |                2 (3 runtime) |                       2 (3 runtime) |      Intact (0%) |
| `mobile-chromium` project `@smoke` calls                 |                          197 |                                  37 |           -81.2% |
| `mobile-webkit` project `@smoke` calls                   |                          197 |                                  37 |           -81.2% |
| Project-weighted `@smoke` runs (`chr + wk + mchr + mwk`) |                        1,054 |                                 243 |           -76.9% |
| Core `web-shell.smoke.spec.ts` `@smoke` calls            |                           36 |                                  36 |      Intact (0%) |
| `bootRetryScenarios.ts` `@smoke` scenarios               |                            9 |                                   3 |           -66.7% |

## Design Decisions and Rationale

- **Lazy in-process dev middleware for `/e2e/*` under preview mode** rather than bundling harnesses into `dist/`: keeps production `dist/` and npm publish artifacts completely free of test code, avoids a second Rollup build step during `test_build`, and incurs zero dev-server overhead for shards or tests that only hit the production app.
- **`npm run preview` instead of `npx vite preview`**: `packages/web-shell` pins Vite 5 while the workspace root hoists Vite 7. Using the package script guarantees Vite 5 is resolved locally without network lookups inside isolated CI `netns`.
- **`serviceWorkers: 'block'` in preview mode**: `client/pwa-registration.ts` registers `sw.js` whenever `import.meta.env.PROD` is true. Blocking service workers in preview E2E prevents cached `/assets/index-*.js` responses from hiding network-abort tests (`bootRetryScenarios.ts`) or interfering with `page.route`.
- **Per-surface curation rather than deleting tests**: every removed `@smoke` tag retains full coverage in `npm run test:e2e` (`e2e.yml`), and every major desktop and mobile user surface keeps at least 1–2 P0 smoke tests on PRs.

## Constraints, Risks, and Mitigations

- **Risk**: A future spec added under `@smoke` could intercept unbundled `*.tsx` paths (like `**/main.tsx`) and fail under `WEB_SHELL_E2E_USE_PREVIEW=1`.
  - **Mitigation**: All existing `.route()` interceptors were audited; `bootRetryScenarios.ts` dynamically reads the entry script from `index.html`, `web-shell.files.spec.ts` matches both `.tsx` and `-<hash>.js`, and `generated-ui.retention.spec.ts`'s `main.tsx` patcher is off `@smoke` and skipped in preview mode.
- **Risk**: `scripts/tests/qwen-triage-workflow.test.js` imports `packages/web-shell/playwright.config.ts` from the repository root and asserts `mobile-webkit` uses `testMatch: '**/*.mobile.spec.ts'` and `grep: /@smoke/`.
  - **Mitigation**: `previewDistEntry` uses `import.meta.url` (not `process.cwd()`), and all 4 project definitions remain untouched.
- **Risk**: Preview `client/live/` or `client/extensions/` directories could be mistaken for source files in the lazy harness middleware.
  - **Mitigation**: `isExistingClientSourceFile` uses `statSync(candidate).isFile()` plus path-traversal checks and static exclusions (`/`, `/index.html`, `/sw.js`, `/main.tsx`, `/manifest.webmanifest`, `/api/*`, `/v1/agents*`). Hashed production chunks (`dist/assets/index-<hash>.js`) and `client/public/assets/*` do not exist under `client/assets/`, so they still fall through to `sirv(dist/)`, while unhashed source assets imported by `/e2e/*` harnesses (such as `client/assets/icons/*.svg` and `client/assets/artifacts/*.svg`) are served and transformed by `devServer.middlewares` once `harnessActive` is true.

## Validation Plan and Acceptance Criteria

- Static syntax and TypeScript parse verification across all modified `.ts` files (`vite.config.ts`, `playwright.config.ts`, `bootRetryScenarios.ts`, `web-shell.files.spec.ts`, `generated-ui.retention.spec.ts`, and all curated specs).
- Prettier formatting verification (`prettier --check`) on every touched file.
- Pure-Node verification of `parseEntryModulePath` (dev `/main.tsx` with `/@vite/client` vs preview `/assets/index-<hash>.js`), `playwright.config.ts` preview fallback behavior, `vite.config.ts` `preview.proxy === server.proxy`, and non-empty `@smoke` membership across all 4 Playwright projects (`chromium`, `webkit`, `mobile-chromium`, `mobile-webkit`).
- Follow-up CI validation (once wired into `.github/workflows/ci.yml` after PR #22402 merges): run `WEB_SHELL_E2E_USE_PREVIEW=1 npm run test:e2e:smoke --workspace=packages/web-shell` across shards and confirm all 4 projects pass with expected wall-clock reduction.
