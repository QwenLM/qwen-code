# Web Shell Weak-Network Static Asset Delivery and Boot Watchdog (Slice S1)

[English](web-shell-weak-network-static-delivery.md) | [简体中文](web-shell-weak-network-static-delivery.zh-CN.md)

## Status

- **Date**: 2026-12-21
- **Status**: Merged into `main` via PR [#21605](https://github.com/QwenLM/qwen-code/pull/21605) (`8e968fed7d5a`).
- **Implemented**: Build-time Brotli/Gzip precompression plugin (`packages/web-shell/static-compression-build.ts` wired into `packages/web-shell/vite.config.ts`), bundle-copy inclusion of root `.br`/`.gz` companions in `scripts/copy_bundle_assets.js`, host-runtime `.br` pruning in `scripts/prepare-package.js` (`--host-runtime` keeps `.gz` + raw assets under the 180 MiB host-runtime cap), RFC 9110 static content negotiation in `packages/serve/src/web-shell-static.ts`, and two-stage slow-network/offline boot watchdog in `packages/web-shell/client/index.html`.
- **Verified**: Unit tests (`packages/web-shell`: 8 suites / 217 tests; `packages/cli`: 5 suites / 331 tests; `scripts/tests/package-assets.test.js`), package builds, `node scripts/copy_bundle_assets.js` byte-level companion parity in `dist/web-shell/`, TypeScript typechecks, `oxlint`/`eslint`/`prettier`, `verify-publish-artifacts.mjs`, real-daemon `curl` wire byte & conditional-request checks, and real-Chromium CDP-throttled before/after A/B verification against isolated built daemons.

## Problem statement

On constrained, high-latency, or mobile networks (e.g., 100–250 KiB/s, 300–400 ms RTT), opening the Web Shell frequently fails before React ever mounts:

1. **Uncompressed first-screen payload (9.28 MiB plain text)**: The production entry bundle (`assets/index-*.js` at `8,662,144 B` + `assets/index-*.css` at `1,071,762 B`, total `9,733,906 B`) is transferred uncompressed. At `200 KiB/s`, the main bundle alone takes ~48.5 s to finish downloading; moreover, the render-blocking `1.02 MiB` stylesheet delays HTML parsing and inline `<script>` execution for ~11.3 s before the boot watchdog even starts.
2. **15-second terminal boot watchdog false positives**: `packages/web-shell/client/index.html` previously treated any failure to mount within `15000 ms` as a terminal boot failure (`[data-boot-fallback]`), even when zero network or runtime errors had occurred and the main bundle was still downloading. Users saw "Web Shell 加载失败 / failed to load" with a "重新加载 / Reload" button; clicking Reload aborted the in-flight transfer and restarted the same 48-second download, trapping weak-network users in a "failed to load -> reload -> fail again" loop.

## Current state

Before this slice (baseline `a4cd82606bdb`):

- In `packages/cli/src/serve/server.ts`, `mountWebShellAssets(...)` (line 2688) is mounted **before** `app.use(gzipJsonResponses())` (line 2916). Even if mounted after it, `gzipJsonResponses()` in `packages/cli/src/serve/gzip-response.ts` only compresses `application/json` responses.
- `mountWebShellAssets` served `/assets/*` via plain `express.static(...)` and served `/`, `/index.html`, `WEB_SHELL_PAGE_PATHS`, `/session/:id`, `/sw.js`, and `/manifest.webmanifest` via plain `res.sendFile(...)` (or `readFile` + string replacement for `managedApp`). None of these routes negotiated `Accept-Encoding`, emitted `Content-Encoding`, or sent `Vary: Accept-Encoding`.
- `packages/web-shell/vite.config.ts` produced only raw `.js`, `.css`, `.html`, `.svg`, `.json`, `.webmanifest`, and `.wasm` files in `packages/web-shell/dist/`.
- The inline ES5 watchdog in `packages/web-shell/client/index.html` rendered `[data-boot-fallback]` unconditionally at `GRACE_MS = 15000`, uninstalled itself immediately, and detected mount via `r.firstElementChild && !r.firstElementChild.hasAttribute('data-boot-fallback')`.

## Goals and non-goals

### Goals

- Reduce first-screen static transfer size by ~70–76% using build-time Brotli (`.br`) and Gzip (`.gz`) precompression without adding runtime compression CPU overhead to `qwen serve`.
- Serve precompressed static assets from `mountWebShellAssets` and `mountWebShellSpaFallback` with strict RFC 9110 §12.5.3 `Accept-Encoding` negotiation, per-encoding weak `ETag` validators, correct `Content-Type` / `Vary` / `Cache-Control` / security headers, `304` and `HEAD` support, `Range` identity bypass, and path/symlink hardening.
- Preserve dynamic `<meta name="qwen-managed-app" content="true">` injection on `managedApp` HTML while still delivering cached Brotli/Gzip responses.
- Replace the 15-second terminal false positive on error-free slow networks with a non-terminal slow-network or offline notice while keeping the watchdog armed until real React mount or a 60-second hard timeout.

### Non-goals

- Transport-level SSE/WebSocket reconnect, heartbeat watchdog, or client daemon connection banners (tracked separately in Slice S2 under `packages/sdk-typescript/**` and `packages/web-shell/client/daemon/**`).
- Code-splitting or reducing the uncompressed JS/CSS bundle size itself.

## Proposed solution

### 1. Build-time static asset precompression

- Add `packages/web-shell/static-compression-build.ts` exporting `staticCompression()`, `compressStaticAssets()`, `isCompressibleAssetPath()`, `COMPRESSIBLE_EXTENSIONS`, `COMPANION_SUFFIXES` (`{ br: '.br', gzip: '.gz' }`), `MIN_COMPRESS_BYTES = 1024`, and `DEFAULT_BROTLI_QUALITY = 6`.
- Wire `staticCompression()` into `packages/web-shell/vite.config.ts` only when `command === 'build'` (with plugin `apply: 'build'` and a `config.build.write !== false` guard), so Vite dev server, preview, and `vite.lib.config.ts` library builds are completely unaffected.
- In `closeBundle()`, recursively walk `dist/` using `readdir(..., { withFileTypes: true })` (skipping symlinks and non-regular files) and compress eligible extensions (`.js`, `.mjs`, `.css`, `.html`, `.svg`, `.json`, `.webmanifest`, `.wasm`) that are `>= 1024` bytes using Node built-in `node:zlib`:
  - Brotli: `BROTLI_PARAM_QUALITY = 6`, `BROTLI_PARAM_SIZE_HINT = raw.byteLength`, `BROTLI_MODE_TEXT` (or `BROTLI_MODE_GENERIC` for `.wasm`).
  - Gzip: `Z_BEST_COMPRESSION` (level 9).
  - Bounded worker pool concurrency (`min(8, max(2, availableParallelism()))`).
  - Write `.br` / `.gz` companion files only when the compressed output is strictly smaller than the raw input.
- Update `scripts/copy_bundle_assets.js` so copying Web Shell root assets (`index.html`, `manifest.webmanifest`, `sw.js`) into `dist/web-shell/` also copies any present `.br`/`.gz` companions alongside the recursive `dist/web-shell/assets/` copy (skipping orphan companions when the primary file is absent).

### 2. Server-side precompressed content negotiation

- Update `packages/serve/src/web-shell-static.ts` with:
  - `negotiateStaticEncoding(headerValue)` / `preferredStaticEncodings(headerValue)`: RFC 9110 §12.5.3 parser handling case-insensitive codings, quality weights (`0`–`1`, including §12.4.2 trailing-dot values like `q=0.` and `q=1.`), explicit rejections (`q=0`, `q=0.0`, `q=0.`, `q="0"`), duplicate `q` rejection, wildcard `*` fallback without overriding explicit `q=0`, explicit `identity` preference and `identityAllowed` tracking, and server preference `br` > `gzip` on ties. `preferredStaticEncodings(headerValue)` is a convenience wrapper returning only `.encodings` for callers and tests; serving paths call `negotiateStaticEncoding` directly.
  - Safe static asset resolver (`resolveAssetRelativePath` + `isPathInside` + `lstat`/`realpath`):
    - Preserves `express.static`'s `301` redirect on bare `/assets` -> `/assets/` while `/assets/` falls through to `404`.
    - Blocks direct requests to `.br` or `.gz` (case-insensitive), dotfiles, null bytes, backslashes, `..` traversal, and malformed percent-encoding with `404`.
    - Verifies the original static file exists as a regular file inside `realpath(rootDir)` **before** probing companion files; orphan `.br`/`.gz` files without an existing original never resolve.
    - Rejects symlinked companion files (`lstat.isSymbolicLink()`) and verifies `realpath(companion)` stays inside `realpath(rootDir)`.
  - Response header & conditional request handling across `/assets/*`, `/sw.js`, `/manifest.webmanifest`, `/`, `/index.html`, `WEB_SHELL_PAGE_PATHS`, `/session/:id`, and SPA fallback:
    - Sets `Vary: Accept-Encoding` on all negotiable resources regardless of whether the response is `br`, `gzip`, `identity`, or `406`.
    - Returns `406 Not Acceptable` (with `Vary: Accept-Encoding`) whenever `identity` is explicitly rejected (`identity;q=0` or `*;q=0`) and no acceptable compressed representation exists.
    - Preserves original `Content-Type` (via `res.type(path.extname(filePath))` or route-declared PWA `Content-Type`), `Cache-Control`, and all security headers.
    - Emits distinct weak ETags per representation (`W/"<size-hex>-<mtime-hex>-br"`, `W/"<size-hex>-<mtime-hex>-gzip"`, identity without suffix) so an identity validator cannot falsely satisfy a `br`/`gzip` `If-None-Match` check.
    - Delegates streaming, `304`, and `HEAD` to `res.sendFile(...)`, bypassing precompression only when `req.headers.range` is present **and** `req.headers['if-range']` is absent so plain byte ranges remain identity; any present `If-Range` (matching or mismatching, weak or strong, HTTP-date, empty, or malformed) fails closed in parity with managed HTML (`acceptRanges: false`), returning the full negotiated representation (`200` with `Content-Encoding` when acceptable).
    - Clears `Content-Encoding`, `ETag`, and `Cache-Control` if companion sending fails before headers are sent, with automatic identity fallback on companion `ENOENT` races (or `406` when `identity` is disallowed).
  - `managedApp === true` HTML path: caches the `<meta name="qwen-managed-app" content="true">`-injected HTML buffer along with its Brotli/Gzip buffers keyed by exact source `index.html` content, with per-encoding weak ETags (`W/"<sha256-16>-br|gzip"`), `Vary: Accept-Encoding`, `304`, `HEAD`, `406` when `identity` is disallowed without an acceptable compressed buffer, and `Range` identity bypass (checking `req.fresh` -> `304` first, ignoring `Range` on `If-Range` per RFC 9110 §13.1.5 since only a weak ETag is available, serving `206` for valid single byte ranges, and returning `416` for unsatisfiable ranges — whereas static `index.html` retains the baseline `sendFile` error callback which maps unsatisfiable ranges to `500`), never serving static `index.html.br`.

### 3. Slow-network-friendly boot watchdog

- Keep `packages/web-shell/client/index.html`'s inline watchdog strictly ES5, zero-dependency, with `#root` empty in the shipped HTML and existing theme CSS variable styling (`--web-shell-canvas`, `--web-shell-boot-text`, `--web-shell-text`, `--web-shell-boot-border`, `--web-shell-boot-button`).
- Preserve immediate terminal failure (`[data-boot-fallback]`) for genuine resource load errors (`<script src>` / non-icon `<link href>`) and unsupported browsers, as well as 15-second terminal failure when runtime errors or `unhandledrejection` events were already captured (`errors.length > 0`).
- When `GRACE_MS = 15000` elapses with `errors.length === 0`:
  - Mark `graceElapsed = true`. If a runtime error or `unhandledrejection` arrives after the 15-second slow-load notice while still unmounted, surface `[data-boot-fallback]` immediately instead of masking the crash until the 60-second hard timeout (preserving error collection during the initial 15-second grace window).
  - If `navigator.onLine === false`, render a non-terminal bilingual offline notice (`[data-boot-slow="offline"]`) with a Reload button.
  - Otherwise, render a non-terminal bilingual slow-network notice (`[data-boot-slow="slow"]`) with a Reload button.
  - Attach `window` `online`/`offline` listeners so offline notices transition to `[data-boot-slow="online-recovered"]` upon reconnection (only from `offline` state) and back to `offline` if connectivity drops again.
  - Keep the watchdog installed and schedule a `HARD_TIMEOUT_MS = 60000` escalation timer (`45000 ms` remaining).
- Update `appMounted()` to scan all `#root` element children and return `true` only when a child is neither `[data-boot-fallback]` nor `[data-boot-slow]`. As soon as React mounts, `removeSlowNotice()` clears `[data-boot-slow]` and `uninstall()` removes all timers, `MutationObserver`, error listeners, and `online`/`offline` listeners. If still unmounted at 60 s, escalate to `[data-boot-fallback]` (with offline-specific guidance when offline).

## Design decisions and rationale

1. **Build-time precompression over runtime compression**: Static assets in `packages/web-shell/dist/` are immutable build outputs. Compressing an `8.26 MiB` JS bundle with Brotli at request time would add tens to hundreds of milliseconds of event-loop/threadpool CPU per request and complicate streaming/ETag stability. Precompressing once at quality 6 during `vite build` yields zero runtime CPU cost, deterministic `Content-Length`, and immediate `sendFile` streaming.
2. **Per-encoding weak `ETag` suffixes (`-br` / `-gzip`)**: RFC 9110 §8.8.3.3 requires distinct entity-tags for distinct representations of a resource. Appending `-br` / `-gzip` to the companion file's `W/"<size>-<mtime>"` tag guarantees that a cached identity ETag can never produce a false `304` when a client upgrades to `Accept-Encoding: br` (and vice versa between `br` and `gzip`).
3. **15 s soft notice + 60 s hard timeout**: Removing the watchdog entirely would re-introduce silent blank screens when a proxy hangs forever, while raising the terminal threshold to 60 s without feedback leaves users staring at a blank canvas for a minute. Surfacing a non-terminal bilingual notice at 15 s reassures users that assets are still downloading, avoids the destructive "Reload" loop, and still fails cleanly with diagnostics at 60 s if boot genuinely stalls.
4. **Excluding `[data-boot-slow]` from `appMounted()`**: Inserting `[data-boot-slow]` into `#root` triggers the watchdog's own `MutationObserver`. If `appMounted()` only excluded `[data-boot-fallback]`, rendering the slow notice would immediately mark the app as mounted and uninstall the watchdog, disabling both the 60 s hard timeout and late resource error capture. Checking all `#root` children against both watchdog attributes prevents false mount detection and ensures `removeSlowNotice()` cleans up even if a host appends into `#root` rather than clearing it.

## Constraints and risks

- **Build time**: Precompressing 399 eligible files in `packages/web-shell/dist/` with Brotli q6 + Gzip level 9 runs concurrently in a bounded worker pool (up to 8 workers) and adds a few seconds to the ~2.7 min `web-shell` build; dev server startup is untouched (`command === 'build'` only).
- **Disk and package footprint**: `.br` (`7.38 MiB`) + `.gz` (`8.34 MiB`) companions under `packages/web-shell/dist/assets/` add `~15.7 MiB` of static assets to the npm CLI distribution bundle (where native vendor binaries are staged into optional packages). For desktop `--host-runtime` builds (`npmDistribution: false` in `scripts/prepare-package.js`, which retain cross-platform vendor binaries in `dist/vendor`), `prepare-package.js` prunes `dist/web-shell/**/*.br` and retains `.gz` + raw assets, freeing `~7.4 MiB` under the 180 MiB host-runtime unpacked budget while preserving precompressed delivery for both localhost and plain-HTTP LAN clients. The published `@qwen-code/web-shell` library npm package is unaffected because its `package.json` `files` list only includes `NOTICES.txt`, `dist/*.js`, and `dist/types`, and `vite.lib.config.ts` does not load `staticCompression()`.
- **`Vary`, caching, and `Range`**: Every negotiable resource emits `Vary: Accept-Encoding` even for `identity` responses so shared caches never serve an uncompressed entry to a `br` client or vice versa. Plain `Range` requests (without `If-Range`) bypass precompression so `206 Partial Content` byte offsets apply to the raw identity file; any present `If-Range` (matching or mismatching, weak or strong, HTTP-date, empty, or malformed) fails closed in parity with managed HTML (`acceptRanges: false`), returning the full negotiated representation rather than slicing or answering `406` when identity is rejected.
- **Security hardening**: Direct `.br`/`.gz` URLs return `404`; dotfile segments, `..`, null bytes, and backslashes return `404`; companion symlinks are rejected via `lstat`; both original and companion `realpath` results must stay strictly inside `realpath(rootDir)`. Error callbacks clear `Content-Encoding`, `ETag`, and `Cache-Control` before sending error bodies so a `500` plain-text body is never mislabeled as `br` or cached as `immutable`.
- **`managedApp` dynamic HTML**: `managedApp` injects `<meta name="qwen-managed-app" content="true">` dynamically; serving static `index.html.br` would strip that meta tag. Caching the compressed post-injection buffers keyed on exact `index.html` source text guarantees correctness and instant invalidation on file updates.

## Validation plan and acceptance criteria

### Acceptance criteria

1. `npm run build --workspace=@qwen-code/web-shell` generates `.br` and `.gz` companions for eligible files `>= 1024 B` only when strictly smaller, skips `< 1024 B`, images/fonts, symlinks, and library bundles, and passes `node packages/web-shell/scripts/verify-publish-artifacts.mjs`.
2. `mountWebShellAssets` negotiates `br` > `gzip` > `identity` per RFC 9110, preserves original `Content-Type` / `Cache-Control` / security headers, sets `Vary: Accept-Encoding`, distinguishes per-encoding `ETag` validators across `200`/`304`/`HEAD`, bypasses compression only on plain `Range` without `If-Range` (any present `If-Range` fails closed to the full negotiated representation in parity with managed HTML), rejects direct `.br`/`.gz` requests and path/symlink escapes with `404`, and preserves `managedApp` meta injection under compression.
3. Under real slow networks, the before baseline triggers a terminal `[data-boot-fallback]` failure panel at 15 s, whereas the after build either mounts cleanly before 15 s (same bandwidth) or displays `[data-boot-slow="slow"]` at 15 s and transitions automatically to the mounted React app once the bundle arrives; offline connections display `[data-boot-slow="offline"]`, update to `online-recovered` on `online`, and mount cleanly upon recovery.

### Verified results (real built daemons & Chromium A/B)

**1. Real-daemon `curl` wire comparison (before `a4cd82606bdb` vs after `add82a16955c`)**

| Route                           |          Before (`AE: br`) | After (`AE: identity`) |           After (`AE: gzip`) |             After (`AE: br`) |         Savings (`br` vs raw) |
| ------------------------------- | -------------------------: | ---------------------: | ---------------------------: | ---------------------------: | ----------------------------: |
| `/` (`index.html`)              |    `23,424 B` (`identity`) |             `28,988 B` |                    `9,655 B` |                    `9,054 B` | `-68.8%` (`-61.3%` vs before) |
| `/assets/index-B0lMfNIt.js`     | `8,662,144 B` (`identity`) |          `8,662,144 B` |                `2,517,575 B` |                `2,197,792 B` |                      `-74.6%` |
| `/assets/index-BAs2JHhF.css`    | `1,071,762 B` (`identity`) |          `1,071,762 B` |                  `168,862 B` |                  `147,963 B` |                      `-86.2%` |
| **First-screen JS + CSS total** |          **`9,733,906 B`** |      **`9,733,906 B`** | **`2,686,437 B` (`-72.4%`)** | **`2,345,755 B` (`-75.9%`)** |    **`-75.9%` (`-7.05 MiB`)** |
| `/sw.js`                        |     `2,261 B` (`identity`) |              `2,261 B` |                    `1,314 B` |                    `1,136 B` |                      `-49.8%` |

- All `br` and `gzip` wire bodies decompressed to the exact SHA-256 of their `identity` body.
- After arm conditional & security checks on `/assets/index-B0lMfNIt.js`: `If-None-Match` with identity ETag + `Accept-Encoding: br` -> `200`; same-encoding `br` ETag + `Accept-Encoding: br` -> `304` (`0 B` body); direct `/assets/index-B0lMfNIt.js.br` -> `404`.

**2. Real-Chromium CDP-throttled A/B verification (isolated built daemons)**

- **Before (`a4cd82606bdb`, `200 KiB/s`, `350 ms` RTT)**: Uncompressed `1.02 MiB` CSS blocked HTML parsing until `11,256 ms`; 15 s watchdog fired at `26,305 ms` showing terminal `[data-boot-fallback]` ("Web Shell 加载失败 / failed to load") while the `8.26 MiB` JS bundle was still downloading (~48.5 s total).
- **After (`add82a16955c`, same `200 KiB/s`, `350 ms` RTT)**: Served Brotli JS (`2,197,792 B`) and CSS (`147,963 B`); full React Web Shell mounted in **`13,261 ms`** with zero watchdog trigger.
- **After (slower `110 KiB/s`, `350 ms` RTT)**: `[data-boot-slow="slow"]` appeared at `18,763 ms` (`[data-boot-fallback]` count `0`); continuing without reload, real React mounted at `22,599 ms` and automatically removed `[data-boot-slow]`.
- **After (offline -> online recovery)**: With CDP `offline: true` while main JS was held in flight, `[data-boot-slow="offline"]` appeared at `15,429 ms`; restoring `offline: false` immediately switched the notice to `[data-boot-slow="online-recovered"]`; releasing the main JS mounted Web Shell cleanly at `16,853 ms` with `[data-boot-slow]` removed.

## Open questions and follow-ups

- **Runtime transport resilience (Slice S2)**: Keeping SSE/WebSocket connections healthy and surfacing degraded transport states after initial boot is handled in Slice S2.
