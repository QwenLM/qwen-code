# Web Shell iOS browser (`packages/web-shell/`) verification recipe

Read this before scoping a PR that touches `packages/web-shell/` and claims,
alters, or risks iOS Safari / WKWebView / mobile browser behaviour. This
recipe documents the repo's verified runtime contracts (Playwright configs,
`qwen serve` flags, and Web Shell's browser-floor / PWA code); re-check
runtime availability, Xcode Simulator images, and timing on the machine you
actually run on.

## Verification tiers and what each proves

| Tier                                      | Runtime                                                                                                                                          | What it can prove                                                                                                                                                                                                                                                                                                                            | What stays _Not covered_                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Layer A — Engine-level WebKit**         | Linux Playwright WebKit (`devices['iPhone 13']`) in CI `verify` (when `QWEN_VERIFY_WEBKIT=1`), a local container, or PR CI `web-shell E2E Smoke` | WebKit CSS, DOM, JS, and event differences (IME `compositionend`/Enter order, button focus, script-error delivery, `-webkit-*` rules, `@supports` parsing) on a current Linux WebKit build                                                                                                                                                   | Real iOS Safari / WKWebView behaviour (virtual keyboard, `visualViewport` resize, `< 16px` focus auto-zoom, real `env(safe-area-inset-*)`, `100dvh` toolbar collapse, rubber-band overscroll, iOS PWA standalone, Safari 16.4 floor); stock Playwright WebKit iPhone profiles also report `navigator.maxTouchPoints === 0` |
| **Layer B — iOS Simulator Mobile Safari** | macOS host Xcode iOS Simulator (`xcrun simctl`) running Mobile Safari against an isolated disposable `qwen serve`                                | Real iOS WebKit / Mobile Safari rendering, `env(safe-area-inset-*)`, `100dvh` and toolbar collapse, `< 16px` focus auto-zoom, non-gesture `focus()` suppression, drawer scroll lock / rubber-band overscroll, on-screen software keyboard + `visualViewport` (when hardware keyboard is disconnected), older iOS runtimes installed in Xcode | True physical-device behaviour: Add to Home Screen standalone PWA lifecycle on hardware, third-party / CJK iOS system keyboards, background/suspend recovery on real devices, and any iOS 16.4 runtime not installed locally                                                                                               |
| **Layer C — Real iOS device**             | Physical iPhone / iPad (Safari and Home Screen PWA)                                                                                              | Everything above on target hardware and OS version (including iOS 16.4 floor hardware and real PWA standalone mode)                                                                                                                                                                                                                          | Non-automated; requires HTTPS (`--tls-cert` / `--tls-key` with a trusted cert) over LAN for Service Worker and secure-context APIs                                                                                                                                                                                         |

**Verdict rule:** never present Layer A (or jsdom / Desktop Chromium) as
real iOS Safari verification. If the PR's **central claim** depends on real
iOS Safari behaviour and your environment cannot reach Layer B (or Layer C
for hardware-only claims such as Home Screen PWA), list the gap under
_Not covered_ and set the verdict to `inconclusive`, never `merge-ready`.

## Isolation boundary (credential-free daemon + macOS Simulator)

- **PR code stays inside the credential-free boundary.** Building
  `packages/web-shell/` and running `qwen serve` execute PR code
  (`vite.config.ts`, build scripts, server routes). Follow `SKILL.md`'s
  isolation rule: build and run the disposable daemon inside a
  credential-free Docker container (`node:22-bookworm`, with no host
  `$HOME`, `.qwen`, `.ssh`, or real tokens mounted), using a scratch
  `QWEN_HOME`, scratch `--workspace`, and scratch `--conversations-dir`.
- **Publish only to host loopback (`127.0.0.1`).** iOS Simulator shares the
  macOS host network stack, so Mobile Safari inside the Simulator reaches
  `http://127.0.0.1:<port>` directly — and browsers treat `127.0.0.1` as a
  **secure context**, allowing `/sw.js` and secure-context Web APIs to
  register without TLS setup. Map the container port strictly to host
  loopback (`-p 127.0.0.1:<port>:<port>`, never `0.0.0.0:<port>`).
- **Non-loopback container bind requires a disposable bearer token.** Inside
  the container, `qwen serve` must bind `--hostname 0.0.0.0 --port <port>`
  to accept forwarded traffic from Docker. `runQwenServe` enforces a bearer
  token on every non-loopback bind (`packages/cli/src/serve/run-qwen-serve.ts`).
  A non-loopback bind installs no Host allowlist (`buildPrimaryHostGate` in
  `packages/cli/src/serve/auth.ts` passes every Host header through, so the
  bearer token is the sole gate and the forwarded `127.0.0.1:<port>` Host
  reaches the app). Pass a disposable `QWEN_SERVER_TOKEN` (or `--token`) and
  `--no-open`:

  ```bash
  # Inside the credential-free container (build workspace packages first):
  mkdir -p /tmp/verify-home /tmp/verify-workspace /tmp/verify-conversations
  HOME=/tmp/verify-home \
  QWEN_HOME=/tmp/verify-home \
  QWEN_SERVER_TOKEN="<disposable-token>" \
    node packages/cli/dist/index.js serve \
      --hostname 0.0.0.0 \
      --port 14170 \
      --no-open \
      --workspace /tmp/verify-workspace \
      --conversations-dir /tmp/verify-conversations
  ```

  Open `http://127.0.0.1:14170/#token=<disposable-token>` in Simulator
  Safari. Web Shell persists the fragment token into per-tab
  `sessionStorage` (`qwen-daemon-token`) and scrubs the fragment from the
  URL on boot (`packages/web-shell/client/main.tsx`).

- **Never point Simulator Safari at the maintainer's live daemon** (such as
  port `4170` with real sessions or workspaces).
- **Host-run fallback:** if a round needs to build or run PR code directly
  on the macOS host instead of in a container, `SKILL.md`'s host-run
  isolation gate and maintainer consent/waiver rules apply unchanged.

## Path 1 — Linux Playwright WebKit (engine-level, CI lane or local container)

In the CI `verify` container (`node:22-bookworm`), Playwright WebKit is
path-gated on PRs touching `packages/web-shell/`: when both system libraries
and binary download succeed, the lane sets `QWEN_VERIFY_WEBKIT=1` and
`PLAYWRIGHT_BROWSERS_PATH` (shared with Chromium), so you can run
engine-level WebKit checks directly:

```bash
npm run test:e2e --workspace=packages/web-shell -- --project=mobile-webkit
```

If `QWEN_VERIFY_WEBKIT` is unset in the CI `verify` container on a PR
touching `packages/web-shell/`, the lane's best-effort WebKit install failed
— do not install WebKit inside the CI lane container yourself, and put
WebKit under _Not covered_. (Diffs touching only `packages/cli/src/serve/`
are intentionally outside the `packages/web-shell/` WebKit path gate.)

In a **local** Docker container (`SKILL.md` starts the container with
`--user "$(id -u):$(id -g)"` on `node:22-bookworm`, which has no `sudo` and
no root password), `playwright install --with-deps webkit` fails when run as
the round uid because apt requires root. Split system library installation
from the unprivileged browser download — and run the root `npx` step from
`/tmp`, never `/work`, so a PR-controlled `.npmrc` cannot redirect root
`npx`:

```bash
# Host side (root inside the running container; cd /tmp avoids PR .npmrc):
docker exec --user 0 "<container>" bash -lc 'cd /tmp && npx --yes playwright install-deps webkit'
# Inside the container as the unprivileged round uid (no --with-deps):
PW_WEBKIT_CLI="$(node -p "require('path').join(require('path').dirname(require.resolve('playwright/package.json', { paths: [require('path').dirname(require.resolve('@playwright/test/package.json', { paths: ['./packages/web-shell'] }))] })), 'cli.js')")"
node "$PW_WEBKIT_CLI" install webkit
npm run test:e2e --workspace=packages/web-shell -- --project=mobile-webkit
```

If you cannot run `docker exec --user 0` from the host side and the local
container image does not bake WebKit's system libraries, Path 1 is
unavailable — record WebKit under _Not covered_.

Watch out for two real config traps before crediting a green run:

1. **Double filter on `mobile-webkit`.** In
   `packages/web-shell/playwright.config.ts`, `mobile-webkit` sets **both**
   `testMatch: '**/*.mobile.spec.ts'` **and** `grep: /@smoke/`. Passing a
   non-`.mobile.spec.ts` file or a mobile test without `@smoke` under
   `--project=mobile-webkit` can collect zero tests or skip the target test.
   Always read the executed test names and count in the output; for specs
   outside that intersection, run a focused Playwright script using
   `webkit.launch()` + `devices['iPhone 13']` directly against both arms.
2. **`navigator.maxTouchPoints === 0` on stock Playwright WebKit iPhone
   profiles.** `packages/web-shell/client/hooks/useIsTouchComposer.ts`
   deliberately omits a `navigator.maxTouchPoints` check (relying on
   `(hover: none) and (pointer: coarse)` alone) specifically because
   Playwright's stock WebKit iPhone profiles match the media query while
   reporting zero touch points. The touch composer itself therefore still
   activates under `devices['iPhone 13']`, but any other hook or PR code
   reading `navigator.maxTouchPoints` will see `0` instead of real iOS
   feature detection — verify your probe actually exercises the intended
   branch.

## Path 2 — macOS Xcode iOS Simulator + Mobile Safari (`xcrun simctl`)

Run this on a macOS host with Xcode installed. First measure what is
available before promising Simulator coverage:

```bash
xcode-select -p
xcrun simctl list runtimes
xcrun simctl list devicetypes | grep -E 'iPhone|iPad'
```

If Xcode or an iOS runtime is absent (or you are on Linux), stop here, use
Path 1 if available for engine-level checks, and report real iOS Safari
under _Not covered_ (or `inconclusive` when it is the central claim).

### Disposable Simulator lifecycle (zero shared state)

Always create a fresh disposable Simulator for the round and delete it when
done, rather than mutating the maintainer's personal Simulator devices:

```bash
UDID="$(xcrun simctl create "qwen-verify-ios-$$" \
  "<target-device-type-identifier>" \
  "<target-ios-runtime-identifier>")"
# Example device type: com.apple.CoreSimulator.SimDeviceType.iPhone-15
xcrun simctl boot "$UDID"
xcrun simctl bootstatus "$UDID" -b
open -a Simulator --args -CurrentDeviceUDID "$UDID"
```

Load the isolated daemon URL in Mobile Safari and capture screen evidence:

```bash
xcrun simctl openurl "$UDID" "http://127.0.0.1:14170/#token=<disposable-token>"
# Wait for the Web Shell UI to settle, exercise the flow, then capture:
xcrun simctl io "$UDID" screenshot "tmp/pr<n>-verify-<ts>/evidence/ios-safari-head.png"
```

Tear down at the end of the round (including on failure):

```bash
xcrun simctl shutdown "$UDID" || true
xcrun simctl delete "$UDID" || true
```

### Preventing cross-arm contamination and false positives

- **Use distinct host ports for base vs head** (for example
  `127.0.0.1:14170` for base and `127.0.0.1:14171` for head). Distinct
  origins isolate `localStorage` (`qwen-code-web-shell-theme`,
  `qwen-code-web-shell-language`, `qwen-code-web-shell-brand`),
  `sessionStorage` (`qwen-daemon-token`), CacheStorage
  (`qwen-code-shell-v1-*`), and `/sw.js` registrations between arms without
  relying on manual cache clearing. If you must reuse the same port, shut
  down and run `xcrun simctl erase "$UDID"` between arms.
- **Test the production build for SW / PWA / asset claims.**
  `packages/web-shell/client/pwa-registration.ts` skips `/sw.js`
  registration unless `import.meta.env.PROD` is true. `vite dev` does not
  register the Service Worker; serve the built `packages/web-shell/dist`
  through `qwen serve` (which locates `index.html` + `assets/` via
  `packages/cli/src/serve/web-shell-resolver.ts`).
- **Verify the software keyboard actually opens.** Simulator's "Connect
  Hardware Keyboard" setting suppresses the on-screen keyboard. Before
  claiming virtual keyboard overlay, `visualViewport` shrink, or `< 16px`
  auto-zoom behaviour, make sure the software keyboard is actually visible
  on screen (toggle off hardware keyboard in Simulator's **I/O → Keyboard →
  Connect Hardware Keyboard** or verify it appears in the captured
  screenshot).
- **Inspect live WebKit state with Safari Web Inspector.** On macOS, open
  Safari → **Develop → `<Simulator Name>`** to inspect DOM layout,
  `window.visualViewport`, computed `font-size`, `navigator.serviceWorker`,
  console errors, and network requests while driving the Simulator.

## High-risk iOS Safari checks (what to probe when touched)

Match probes to the areas the PR actually modifies:

- **Virtual keyboard & `visualViewport`**: `packages/web-shell/client/index.html`
  documents that iOS Safari ignores `interactive-widget=resizes-content`.
  Focus the composer with the on-screen keyboard visible and verify the
  composer stays reachable and unclipped, and layout recovers cleanly when
  the keyboard dismisses.
- **Non-gesture `focus()` & touch composer**:
  `packages/web-shell/client/hooks/useIsTouchComposer.ts` and
  `useComposerCore.ts` suppress programmatic non-gesture `focus()` on touch
  devices so iOS does not claim `activeElement` without opening the
  keyboard. Verify session switches, modal closes, and explicit taps behave
  as intended.
- **`< 16px` input focus auto-zoom**:
  `packages/web-shell/client/styles/globals.css` (the unlayered
  `@supports (-webkit-touch-callout: none)` +
  `@media (hover: none) and (pointer: coarse)` block applying
  `font-size: max(16px, var(--web-shell-text-base, 14px))` under
  `[data-web-shell-root]` / `[data-web-shell-portal-root]`, since dialogs can
  portal outside the app root and embedded shells do not load
  `standalone.css`) and `ChatEditor.module.css` (`.mobileTextarea`,
  `.mobileExpandedTextarea`) keep editable controls at `>= 16px` to prevent
  iOS Safari page zoom. The floor is scale-aware: it stays `16px` at the
  standard Web Shell font scale and grows with the larger presets instead of
  capping them back to `16px`. Verify `window.visualViewport.scale` remains
  `1` after tapping inputs, at the standard scale and at a larger one.
- **Safe areas & `100dvh`**: check notched / Dynamic Island devices
  (`env(safe-area-inset-top/bottom/left/right)` with `viewport-fit=cover`)
  in both portrait and landscape, and verify `100dvh` layouts while
  scrolling collapses and expands Safari's bottom/top bars.
- **Drawer scroll lock & rubber-band overscroll**: open drawers and
  portalled panels (such as update/settings panels) and confirm touch
  scrolling works inside the portalled content while background document
  scrolling stays locked (`packages/web-shell/client/App.tsx`).
- **Browser support floor (Safari / iOS 16.4+)**: check
  `packages/web-shell/client/index.html`'s UA/feature gate and audit new Web
  APIs against Safari 16.4 support (for example `AbortSignal.any`, which
  landed in Safari 17.4). If an older runtime near 16.4 is not installed in
  Xcode, record the floor check as audited statically / _Not covered_ on
  that OS version.

## Path 3 — Real iOS device & honest reporting

Some claims cannot be closed on Simulator alone: Add to Home Screen
standalone PWA behaviour, third-party / CJK iOS system keyboards, real
device memory/background suspension, and physical iOS 16.4 hardware. If a
maintainer verifies on a physical iOS device over LAN, remember that plain
`http://<lan-ip>:<port>` is **not** a browser secure context — `/sw.js` and
secure-context Web APIs will silently fail to register unless `qwen serve`
is run with `--tls-cert` / `--tls-key` trusted by the device.

In `report.md`, record:

- Which tier ran (**Layer A** Linux Playwright WebKit, **Layer B** Xcode
  iOS Simulator, or **Layer C** physical device).
- Exact device type, iOS runtime version (from `xcrun simctl list`), build
  mode (`packages/web-shell/dist` via `qwen serve` vs Vite dev), and
  disposable ports used for base and head.
- Every higher-tier iOS Safari behaviour not exercised in this round under
  _Not covered_.
