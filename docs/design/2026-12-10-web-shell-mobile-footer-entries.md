# Web Shell footer entries on unsupported platforms

[English](2026-12-10-web-shell-mobile-footer-entries.md) | [简体中文](2026-12-10-web-shell-mobile-footer-entries.zh-CN.md)

> Status: implemented in this change. Scope is the Web Shell client only (`packages/web-shell/client`).
> No daemon, protocol, or desktop-relay installer change.

## 1. Problem

The sidebar footer (and its rail-layout "More" menu) exposes two browser-local
bridges by default on every non-desktop-shell platform:

- **Local files** (`LocalFilesControl`, `localFiles`) mounts a directory from the
  viewer's own machine through the File System Access API
  (`window.showDirectoryPicker`).
- **Use this computer** (`DesktopRelayControl`, `desktopRelay`) lends the viewer's
  own desktop to the session through a loopback relay at `http://127.0.0.1:47821`
  installed by `node-repl-mcp desktop-relay install`.

On most phones neither bridge can work:

- iOS/iPadOS browsers (all WebKit) and mobile browsers without
  `window.showDirectoryPicker` cannot mount a real user directory, so Local
  files always lands on `unsupported-browser` (or `insecure-context` over plain
  http). The current copy tells the user to "use Chrome or Edge", which is not
  actionable on a phone — iOS Chrome is WebKit too. (Mobile browsers that do
  expose `window.showDirectoryPicker` on a secure origin, such as Chrome for
  Android 132+, must keep the working entry.)
- The desktop relay installer is macOS-only (`packages/node-repl/src/desktop-relay/cli.ts`
  rejects `process.platform !== 'darwin'`), and iOS cannot run a Node + launchd
  loopback service or grant cross-app screen control. On a phone the entry probes
  `127.0.0.1:47821` forever and shows a macOS `npx … install` command that can
  never succeed. The same dead end exists on Windows and Linux desktops, where the
  installer also refuses to run.

The desktop shell already hides both entries because its own loopback daemon
reaches the local disk and desktop directly. The same "do not render a dead
entry" reasoning was never extended to mobile or to non-macOS desktops.

## 2. Current state (verified at the parent commit)

- `WebShellSidebar.tsx` exports `DEFAULT_FOOTER_ITEMS` and
  `DESKTOP_DEFAULT_FOOTER_ITEMS` (the latter filters out `localFiles` and
  `desktopRelay`). The internal `footerItems` memo uses
  `footer?.items ?? (isDesktopShell() ? DESKTOP_DEFAULT_FOOTER_ITEMS : DEFAULT_FOOTER_ITEMS)`.
- `main.tsx` (the standalone shell) **materializes the full default list
  explicitly** and passes it as `sidebar.footer.items`, so the sidebar's internal
  fallback is not the path the deployed app takes.
- The embedded `App` normalizes a missing `footer.items` to the documented
  `['collapse']` safety net. This intentionally differs from the standalone full
  list: embedded hosts opt into footer entries, and a partial sidebar
  configuration must not enable settings, themes, status views, or bridges they
  did not request. Explicit host items retain precedence. §19 supersedes the
  original "both construction points share the platform filter" requirement: the
  embedded fallback is collapse-only and contains no platform-gated entry, so
  filtering it would be vacuous (§4.2).
- `DesktopRelayControl` computes a `blocker` from `window.isSecureContext`, the
  daemon `client_mcp_over_ws` feature, and the workspace route, then polls
  `probeDesktopRelay()` on an interval while the popover is open or a connection is
  live. `deriveDesktopRelayStatus` maps a blocker to `phase: 'unavailable'`.
- `LocalFilesPanel` is prop-driven; `LocalFilesControl` and
  `ManagedLocalFilesControl` both render it. The insecure-context blocker offers a
  copied `ssh -L …` tunnel command.
- Local-files copy lives in the global i18n catalogs (`i18n.tsx` EN plus
  `i18n-zh-cn.ts`, `i18n-zh-tw.ts`, `i18n-ru-part3.ts`, `i18n/ar-interactive.ts`);
  `LOCAL_FILES_MESSAGE_KEYS` drives an en↔zh parity test. Desktop-relay copy is an
  inline `COPY` record per language inside `DesktopRelayControl.tsx`.

## 3. Goals and non-goals

Goals:

- Do not render Local files or Use this computer by default on a platform where
  the feature can never work.
- When a host explicitly forces an entry on an unsupported platform, degrade with
  an accurate blocker instead of a misleading command, and stop pointless probing.
- Keep the existing explicit-`footer.items` override contract intact.

Non-goals:

- No daemon/protocol change and no cross-device "relay already bound to this
  session" visibility (a phone viewing a session whose Mac relay was approved
  elsewhere). That is a separate feature.
- No change to the relay installer, the File System Access bridge, tool surface,
  trust gating, or workspace routing.
- No viewport-width or `(pointer: coarse)` based hiding: a narrow desktop window
  or a touch-screen Windows laptop must keep the desktop behavior.

## 4. Proposed changes

### 4.1 Platform detection (`utils/platform.ts`, new)

Small reads over `navigator`, with tests supplying platform fixtures:

All reads resolve the platform string through one shared helper
(`getNavigatorPlatform()`, also reused by `LocalFilesControl` for shell-specific
daemon startup commands): the UA-CH `userAgentData.platform` when it is
non-empty, otherwise `navigator.platform` (an empty UA-CH platform is treated
as absent, not as a blank answer).

- `isMobilePlatform()`: true for an iPhone/iPad/iPod or Android user-agent;
  `userAgentData.mobile === true`; an explicit iPhone/iPad/iPod/Android platform
  string; or a `Macintosh`/`Mac OS X` UA with `maxTouchPoints > 1` while the
  platform string is empty or mac-like (iPadOS desktop-mode Safari reports
  `MacIntel`). An explicit non-Mac platform blocks that Mac-UA touch heuristic,
  so a touch Linux/Windows desktop with a Mac-like UA is not called a phone.
  It does not infer a phone merely from anonymous ARM Linux and touch inputs,
  which can also describe an ARM Linux desktop. Ambiguous inputs retain Local
  files rather than being assigned an unproven mobile classification.
- `isDesktopMacPlatform()`: true only when not mobile and the platform is macOS
  (a `Mac` platform string). A `Macintosh`/`Mac OS X` UA is a fallback only when
  the platform string is absent; a nonempty non-Mac platform takes precedence
  over that UA.

Detection keys on the OS/browser, never on layout, so desktop touch laptops and
narrow windows are unaffected. Components that need the result during rendering
capture it once in a memo; platform changes do not silently alter an already
mounted panel or restart a relay probe on an unrelated rerender.

### 4.2 One default-footer resolver (`footerDefaults.ts`)

Move `DEFAULT_FOOTER_ITEMS` into a new `components/sidebar/footerDefaults.ts`
and add `resolveDefaultFooterItems()` there. The extraction keeps
`WebShellSidebar.tsx` under its TS file-size ratchet ceiling (the ratchet only
lets ceilings go down and tells oversized files to extract helpers). The sidebar
re-exports both names. The formerly exported `DESKTOP_DEFAULT_FOOTER_ITEMS` had
two consumers at the parent commit — the standalone shell's explicit footer list
and the sidebar's own internal fallback — and this change rewires both to
`resolveDefaultFooterItems()`, after which the constant has no reader. It was
never part of the package's public `exports`, so it was removed (§11); the
re-export surface is the two remaining value names plus the
`WebShellSidebarFooterItem` type (§19). The desktop-shell rule lives inside
`resolveDefaultFooterItems()` rather than in a separate constant.

`resolveDefaultFooterItems()` filters its supplied default list, which the
standalone shell and a directly mounted sidebar both supply in full. The desktop
shell loses both bridges (even when `window.showDirectoryPicker` is present),
mobile loses Local files unless
`typeof window.showDirectoryPicker === 'function'` or the origin is insecure
(`window.isSecureContext === false`), and non-macOS platforms lose Use this
computer.

Embedded `App` normalization is deliberately **not** a caller: it keeps its
fixed `['collapse']` safety net (§19). Every predicate in the resolver keys on
`localFiles` or `desktopRelay`, so passing `['collapse']` could never change the
argument — it would only add five environment reads and a fresh array at a site
that must stay fixed. Filtering never adds entries to a smaller list either.

The two mobile exceptions keep working paths reachable. The picker exception
preserves directory access on browsers such as Chrome for Android 132+ on a
secure origin. The insecure-origin exception exists because
`window.showDirectoryPicker` is `[SecureContext]`-only: on the plain-http LAN
origin the QR pairing flow uses, the picker is absent because of the deployment
rather than the browser, and `detectLocalFilesCapability()` deliberately
diagnoses the origin before the browser for that reason. Withholding the entry there would hide the panel's HTTPS recovery guidance
(§4.5 — text-only guidance with no SSH copy button on mobile) and regress a
recovery path the base rendered. `=== false` rather than `!window.isSecureContext`
keeps callers that never set the flag (jsdom, SSR) on the secure-origin
behaviour. Non-Chromium desktop browsers are untouched by either exception.

An explicit `footer.items` from a host bypasses this resolver and still wins,
exactly as today. `WebShellSidebarFooterItem` is defined in `footerDefaults.ts`
and re-exported from `WebShellSidebar.tsx` (§19), so the dependency runs strictly
component → helper and the module graph has no cycle at all — not even a
type-only back-edge that the first value import would turn into a real one.

### 4.3 Managed local files keep capability gating

The Managed control plane relay changes transport, not directory authorization:
its browser hook still calls `pickDirectoryHandle` and uses the shared
`showDirectoryPicker` capability probe. The existing Managed design likewise
requires an explicit directory pick and identifies Safari's missing File System
Access support as a blocker.

The Managed entry therefore stays present rather than disappearing solely from
an OS classification. On a mobile browser without the picker, the shared panel
reports the actual `unsupported-browser` capability blocker with the mobile
recovery copy and offers no connection action. Desktop Chromium behavior and the
transport-availability guard remain unchanged.

### 4.4 Desktop relay unsupported-platform blocker (`DesktopRelayControl.tsx`)

- Add `'unsupported-platform'` to `DesktopRelayBlocker`, chosen first when
  `!isDesktopMacPlatform()` (the platform cannot host the relay at all, which is
  more fundamental than the secure-context or daemon-feature checks).
- Force the probe interval to `0` on this blocker so no `127.0.0.1:47821` request
  is made.
- Add `desktopRelay.blocker.unsupportedPlatform` copy to every inline language:
  the relay only runs on a macOS desktop, so use a Mac. Because the phase is
  `unavailable`, the panel already renders only the blocker paragraph — the
  `missing`/`unknown` install and disconnect command blocks are not reached.

### 4.5 Local files mobile copy (`LocalFilesPanel.tsx` + catalogs)

On mobile (`isMobilePlatform()`), the two capability/context blockers get
tailored copy rather than unactionable desktop advice:

- `unsupported-browser`: render `localFiles.blocker.mobileUnsupported` ("This
  mobile browser cannot mount a local directory. Use the Web Shell on a desktop
  computer with Chrome or Edge.") and reuse the existing **Not connected**
  status label rather than presenting the permanent **Unavailable here** label
  above advice to continue on desktop.
- `insecure-context`: render `localFiles.blocker.mobileInsecureContext` ("This
  page is not a secure context, so the browser will not grant local file access.
  Open Web Shell over https in Chrome 132+ on Android, or use Chrome or Edge on
  desktop (iOS browsers do not support directory access)."), keep the
  **Unavailable here** status/tooltip, and suppress the SSH-tunnel copy button
  (not actionable on a phone). Naming Chrome 132+ on Android and stating
  explicitly that iOS browsers do not support directory access avoids sending
  iOS or pre-132 Android users to a dead-end HTTPS retry, while preserving the
  working HTTPS path for Android Chrome 132+ and never referencing a hidden SSH
  button.

Other blockers (`unsupported-daemon`, `workspace-ineligible`,
`workspace-resolving`, and `cross-origin-frame`) keep their existing copy and
actions — `cross-origin-frame` is only emitted by `detectLocalFilesCapability()`
when both `isSecureContext` and `window.showDirectoryPicker` are available, so
opening in a new tab is the working recovery path there. Both new keys are
added to EN and all four non-EN locales (omitted from the read-only
`transcript` export build in `i18n.tsx` and `i18n-zh-cn.ts` via
`import.meta.env.MODE === 'transcript'` so the interactive-only strings add
zero bytes to the exported document renderer), with no new session phase or
parallel status label. The platform result is memoized with the other new
render-time reads.

## 5. Files affected

- `packages/web-shell/client/utils/platform.ts` (new) + `platform.test.ts` (new)
- `packages/web-shell/client/components/sidebar/footerDefaults.ts` (new)
- `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`
- `packages/web-shell/client/main.tsx`
- `packages/web-shell/client/App.tsx` — no longer changed: §19 restored its
  embedded `['collapse']` literal, so the file is byte-identical to main
- `packages/web-shell/client/components/ManagedLocalFilesControl.tsx`
- `packages/web-shell/client/components/DesktopRelayControl.tsx`
- `packages/web-shell/client/components/LocalFilesControl.tsx`
- `packages/web-shell/client/components/LocalFilesPanel.tsx`
- `packages/web-shell/client/i18n.tsx`, `i18n-zh-cn.ts`, `i18n-zh-tw.ts`,
  `i18n-ru-part3.ts`, `i18n/ar-interactive.ts`
- Tests: `App.custom-sidebar.test.tsx`, `main.test.tsx`,
  `build-artifact.test.ts` (already on main; §17 added the transcript-prune case),
  `WebShellSidebar.local-files-footer.test.tsx`,
  `DesktopRelayPanel.test.tsx`, `LocalFilesControl.test.tsx`,
  `LocalFilesPanel.test.tsx`, `ManagedLocalFilesControl.test.tsx` (earlier
  rounds also lowered `scripts/ts-file-size-ratchet.json` for
  `WebShellSidebar.tsx`; after main's `#20227` shrank the file to 11,305 lines,
  §18 restored `scripts/ts-file-size-ratchet.json` to main so this PR no longer
  touches the shared ratchet file)

Two unchanged suites are also affected and are counted in §11/§12/§14–§18: the
`i18n.test.ts` locale-parity suite, whose `localFiles.*` sweep is derived from the
EN catalog and therefore picks up the new `localFiles.blocker.mobileUnsupported`
and `localFiles.blocker.mobileInsecureContext` keys automatically — that sweep
compares en against zh-CN, while the all-five-language gate for the mobile copy is
the two `WEB_SHELL_LANGUAGES` cases in the changed `LocalFilesPanel.test.tsx` —
and the independent `local-files/capabilities.test.ts` picker-capability suite.
Together with the nine changed test files listed above they form the eleven
affected suites (ten before §17 brought `build-artifact.test.ts` into the
affected set).

## 6. Verification

Deterministic vitest gates with a stubbed `navigator` cover detection, the default
resolver across mac desktop / non-mac desktop / mobile / desktop shell / explicit
override, the relay blocker and no-probe behavior, and mobile copy in all five
shipped locales. An integration test through embedded `App` covers the
collapse-only default and explicit-entry precedence rather than merely calling
the resolver. Repeated-render fixtures pin the memoized platform snapshots, and
the Managed control covers its mobile capability-blocker path. Existing
desktop-relay control tests stub a macOS desktop so their probe assertions stay
meaningful. Real-browser verification still requires the standalone and embedded
harnesses; physical iPhone, macOS, and Windows checks remain manual.

## 7. Open questions

The maintainer approved hiding `desktopRelay` on all non-desktop-macOS platforms
and implementing on a clean branch from `origin/main`.

One item is still open for human sign-off: the anonymous-ARM coverage boundary in
§10 (review threads R1-1/R6-1). The conservative limit was the user's explicit
decision, and this change deliberately leaves that profile uncovered rather than
guessing a phone from ARM + touch alone; a maintainer still has to accept the
disclosed limit. It is not closed by a bot resolving those threads.

## 8. Follow-up after the inline review

The classifier now checks the underlying device/platform name separately from
the user-agent. A `Macintosh` user-agent combined with a touch screen is mobile
evidence rather than desktop macOS evidence, while the desktop-Mac check still
rejects any mobile classification. A Windows touch-screen laptop therefore does
not become a phone merely because it reports multiple touch points. If all of
its identifying signals are forged, the host can still explicitly configure its
own footer entries; platform detection is a usability guard, not a security
boundary.

The standalone tests now exercise the real `StandaloneApp` props: a desktop-site
iPhone receives neither browser-local bridge, while a macOS desktop retains
both. The embedded minimal-footer fallback still does not substitute the full
standalone menu, and explicit `footer.items`, including an empty array, retains
precedence. The ratchet ceiling is 12104 measured lines, so the extraction does
not leave a hidden size allowance.

With insecure HTTP on a Mac, the relay keeps the actionable secure-context/SSH
guidance and the normal probe path. On a non-mac platform it shows the
macOS-only message and never probes. The new precedence tests intentionally
cover both directions rather than trusting the ternary by inspection.

This round ran 78 tests across platform classification, standalone
materialization, and relay precedence. Adversarial red/restore checks proved
that reverting the platform fix, substituting the old constant for the resolver,
dropping Android platform-hint detection, removing the standalone memoization,
and putting insecure-context first each fail their intended tests. Each file
was restored and byte-checked afterward. The browser harness covers a desktop-site
iPhone (Macintosh UA, iPhone platform, five touch points) and disables
`showDirectoryPicker` so desktop Chromium cannot supply a mobile-incompatible
capability accidentally. It records both the classifier result and relay-panel
text. These are simulated Chromium/WebKit environments, not physical iOS,
macOS, or Windows hardware verification.

## 9. Follow-up after independent adversarial verification

The independent verifier found that a nonempty Linux `navigator.platform`
combined with a Macintosh UA was still treated as a desktop Mac through the
UA fallback. This was observed by evaluating the production helpers with the
actual Linux WebKit browser signals and evaluating the resolver, not merely by
reading a test name. A new fixture sets expectations for both classification
functions and failed `isDesktopMacPlatform()` on the original implementation
(`AssertionError: expected true to be false`). Desktop-mac detection now gives
an explicit non-Mac platform precedence and uses the UA only when that signal
is absent; explicit Macintosh platforms remain recognized.

The browser matrices now include both a Linux-platform/Macintosh-UA case in
real WebKit and an Android desktop-site case in real Chromium. Each records
its observed navigator signals, compares the production helpers with them, and
checks the standalone default entries: the Linux conflict case retains Local
files but withholds relay, and Android desktop-site withholds both. The mobile
flag is asserted independently of its desktop UA, preventing a missing client
hint or a false `mobile:false` value from silently bypassing the target case.

Physical-device behavior remains outside the verified scope.

## 10. Limits of anonymous platform signals and shared panel inputs

A later review asked to treat ARM Linux and multi-touch as an Android fallback
when UA-CH is absent. That profile is indistinguishable from a touchscreen
ARM Linux desktop Firefox. The user explicitly chose the conservative limit:
**do not guess**. `isMobilePlatform()` therefore keeps those ambiguous inputs
non-mobile, so Local files remains in the default menu, while desktop relay
still requires explicit Mac evidence. Known iPhone and Android signals retain
their existing behavior.

The existing desktop browser guidance and recoverable insecure-context SSH
instructions remain available for those ambiguous inputs. The requested ARM
fallback is consequently a **documented coverage limit**, not a claim that
every anonymous Android/Firefox environment can be identified. Returning a
desktop phase here is an intentional failure to distinguish devices, not
evidence that such a phone can mount a directory. Platform detection remains
a usability heuristic, not an OS identity proof or a permission boundary.

`LocalFilesPanelProps.mobile` is now an optional platform decision. Both
containers forward the value they already computed for their tooltip, so the
trigger and panel body no longer make separate OS decisions. The panel
accepts an explicit `false` instead of falling back to a phone classification.
If it is omitted, the panel retains its mount-time navigator-derived fallback
rather than adding a required prop to its public interface. A panel test
renders an iPhone profile with `mobile={false}` and asserts desktop guidance,
and a standalone control test asserts the actual not-connected phone tooltip.

Separate fixtures now cover a mobile UA-CH flag with no other identifying
signal, a macOS UA with a blank platform, and ambiguous ARM touch input kept
in the desktop defaults. The directory-picker capability is exercised by the
local-files capability suite, not by these resolver fixtures. Deleting the
independent hint or Mac fallback, or dropping the tooltip argument, produces
an observed assertion failure. The three directly affected
test files pass **159 tests** with this boundary. Browser coverage also
includes ordinary and explicitly insecure ambiguous-ARM profiles, preserving
native desktop recovery and SSH copy affordances instead of asserting an
unsupported Android classification. The `secureContext: false` input is
deliberately injected into the real browser, so that case verifies the
resulting UI branch rather than a physical LAN/HTTP pairing. Neither synthetic
Firefox UA inputs nor other simulated profiles amount to testing physical
Firefox, phone hardware, or a real picker prompt.

A further copy limit is disclosed rather than fixed here.
`localFiles.blocker.mobileUnsupported` says the mobile browser cannot mount a
directory and points at desktop Chrome/Edge; unlike its sibling
`mobileInsecureContext`, it does not name the Chrome 132+ on Android upgrade
path. The statement is true but incomplete for a pre-132 Android browser on a
secure origin. That profile is unreachable through the standalone default
footer, which withholds `localFiles` when the picker is absent and the origin is
secure (§4.2); it is reachable through an explicit host `footer.items` and
through `ManagedLocalFilesControl`, which renders the panel with no platform
gate. Closing it means rewording the key in all five shipped locales, so it is
recorded as a deferred Suggestion instead of widening this change.

## 11. Follow-up: explicit platform precedence and empty UA-CH platforms

Adversarial review produced two distinct, reproducible classification defects
outside the disclosed anonymous ARM boundary. A Macintosh UA plus multi-touch
could override an explicitly non-Mac `platform`, hiding Local files on desktop;
the Mac-touch heuristic now applies only when the selected platform is empty or
mac-like. In addition, UA-CH permits `platform: ''` for values the agent
declines to provide. That empty string no longer masks a valid legacy
`navigator.platform`: the classifier falls back to it. Explicit Android
platforms therefore classify as mobile, an explicitly non-Mac platform cannot
retain Desktop Relay or start a loopback probe, and desktop-mode iPad behavior
is preserved. Whether Local files is then actually withheld on Android also
depends on the picker and insecure-origin exceptions added later in §14 and §17;
the flat "Android hides Local files" wording originally recorded here predated
them.

The 12104 line ceiling recorded in §8 belongs to that earlier round's measured
snapshot. Merging main briefly raised WebShellSidebar to 12105 lines; removing
the unread `DESKTOP_DEFAULT_FOOTER_ITEMS` re-export brought it back to 12104, and
the next main merge (settings/session-tree features) settled it at 12100 with the
pin lowered to match — still below main's 12124 ceiling rather than a new
allowance.

Four classifier cases were added: three regression cases failed before the
fix, while the desktop-mode iPad case is a positive control for preserved
behavior. The real relay-control case and the Windows startup-command case
also failed before the fix. Removing either classifier guard independently
reproduces its own target failure(s), including the real no-loopback-probe
control. The startup-command path now applies the same empty-UA-CH fallback,
so Windows still copies PowerShell rather than the unparseable POSIX prefix.
The nine PR suites are the eight changed test files (§5) plus the unchanged
`i18n.test.ts` locale-parity suite; they passed **396 tests** at that round's
head. The independent `local-files/capabilities.test.ts` suite adds 6 passing
checks, for **402** across the ten affected suites. R1-1's disclosed
anonymous-ARM boundary is unchanged.

## 12. Follow-up: pin the blank-platform Mac-touch branch; reconcile with main

A finer-grained mutation review showed the `!platform` disjunct of the
Mac-touch heuristic (blank `platform` + Macintosh UA + multi-touch) was
load-bearing but not pinned by any unit test: dropping only `!platform` (keeping
`/mac/i`) left the suite green. A dedicated case — blank platform, Macintosh UA,
`maxTouchPoints: 5`, expected mobile — now pins it (red under that finer mutant,
green at head).

The branch was also reconciled with main (a reviewer "Update branch" merge plus
a local merge): the sidebar ratchet pin settles at the measured 12100, and the
Session.ts file-size violation was resolved upstream by main #20036 (which shrank
the file), so no Session.ts pin change is carried here. With the added case the
nine PR suites (the eight changed test files plus `i18n.test.ts`) pass **399
tests** and the ten affected suites (plus `local-files/capabilities.test.ts`)
total **405**, measured at head d36f77c3240. Per-suite at that head: platform 37,
i18n 133, main 29, App.custom-sidebar 18, DesktopRelayPanel 27,
LocalFilesControl 61, LocalFilesPanel 67, ManagedLocalFilesControl 9,
WebShellSidebar.local-files-footer 18, capabilities 6. Reproduce from
`packages/web-shell`:

```bash
npx vitest run client/utils/platform.test.ts client/i18n.test.ts \
  client/main.test.tsx client/App.custom-sidebar.test.tsx \
  client/components/DesktopRelayPanel.test.tsx \
  client/components/LocalFilesControl.test.tsx \
  client/components/LocalFilesPanel.test.tsx \
  client/components/ManagedLocalFilesControl.test.tsx \
  client/components/sidebar/WebShellSidebar.local-files-footer.test.tsx \
  client/local-files/capabilities.test.ts
```

The classifiers and resolver remain byte-identical to the browser-verified
069f6633d656; real-browser A/B at the reconciled head stays Chromium 42
observations / 342 checks and WebKit 28 / 239, zero failures. R1-1's disclosed
anonymous-ARM boundary is unchanged and still awaits maintainer sign-off.

## 13. Follow-up: bilingual sync, reproducible counts, and main reconciliation

Sandbox verification at head 9108f996dc4 (run 48914021749) reported two
documentation defects, fixed here: the Chinese §4.2 still claimed the
re-export surface was unchanged after the English text had been corrected,
and §11/§12 gave suite totals without naming the ninth (`i18n.test.ts`) and
tenth (`local-files/capabilities.test.ts`) suites, so the counts could not be
reproduced from the document's own list. Both languages now mirror the §4.2
removal note, §5 names the two unchanged-but-affected suites, and §12 carries
the per-suite counts with a rerunnable command. The §11/§12 totals remain
each round's own historical measurement.

A reviewer "Update branch" merge reconciled main again, bringing in #20065
(the acp-bridge shutdown-test alignment that clears the main-inherited Linux
unit shard 2/2 red) and #20052 (managed-agent EventTransport soft-degrade).
Neither touches this PR's surface: the whole web-shell client remains
byte-identical to the browser-verified d36f77c3240, so the real-browser A/B
evidence carries unchanged. The ten affected suites re-measure **405/405** at
the reconciled head. R1-1's disclosed boundary is unchanged and still awaits
maintainer sign-off.

## 14. Follow-up: preserve working mobile directory picker (R7-1), coverage hardening, and real-browser A/B

Review round 7 flagged a regression (R7-1): `resolveDefaultFooterItems()`
withheld `localFiles` unconditionally for `isMobilePlatform()`, hiding a working
directory picker on mobile browsers that actually expose
`window.showDirectoryPicker` on a secure origin (such as Chrome for Android
132+). `resolveDefaultFooterItems()` now checks `hasDirectoryPicker()`
(`typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function'`)
and only drops `localFiles` on mobile when that picker is absent. The desktop
shell still hides both bridges regardless of picker availability, and desktop
browsers (including non-Chromium Firefox/Safari) keep their existing behavior
unchanged.

Four additional review findings were resolved in the same change:

- `utils/platform.ts` now exports `getNavigatorPlatform()`, reused by
  `LocalFilesControl` for shell-specific daemon startup commands instead of
  re-implementing the empty-UA-CH fallback inline.
- `DesktopRelayPanel.test.tsx` and `main.test.tsx` type annotations/narrowing
  were tightened so strict `tsc` reports zero errors on both test files
  (previously `TS2339` on `scenario.emptyUaData` and `footer?.items` was hidden
  because `tsconfig.json` excludes `*.test.tsx`).
- `platform.test.ts` now pins the exact `maxTouchPoints > 1` threshold with
  single-touch (`maxTouchPoints: 1 → false`) and two-touch (`maxTouchPoints: 2 → true`)
  Mac-UA cases, plus `getNavigatorPlatform()` and the mobile picker-gating
  matrix (valid function, non-function, absent, and desktop-shell precedence).
- `LocalFilesPanel.test.tsx` now verifies that all four non-capability blockers
  (`unsupported-daemon`, `workspace-ineligible`, `workspace-resolving`, and
  `cross-origin-frame`) keep their original status, copy, and recovery buttons
  on mobile rather than substituting `mobileUnsupported`.

The branch was reconciled with `origin/main` (`70e88c1acd5`); `WebShellSidebar.tsx`
measures 12099 lines and the ratchet pin was lowered from 12100 to 12099 (below
main's 12124 ceiling). All 14 targeted mutations across the classifier,
resolver, panel predicate, relay blocker priority, no-probe guard, and the R1-1
ARM positive control are killed (**14/14 KILLED, 0 SURVIVED**). At this head the
nine PR suites pass **416 tests** and the ten affected suites total **422**
(platform 45, i18n 135, main 31, App.custom-sidebar 18, DesktopRelayPanel 27,
LocalFilesControl 61, LocalFilesPanel 71, ManagedLocalFilesControl 9,
WebShellSidebar.local-files-footer 19, capabilities 6); the size ratchet passes
9/9 and full workspace build, typecheck, ESLint, Oxlint, and Prettier are clean.

Real-browser A/B against the new merge-base (`70e88c1acd5`) passes with zero
failures: real Chromium **42 observations / 351 checks** (including the Android
Chrome 132+ cell with native `window.showDirectoryPicker` keeping Local files
and opening `Connect a directory…`, the no-picker mobile control hiding it, and
the desktop-shell cell with native picker still hiding both bridges) and real
Playwright WebKit in container `hooks19964-wk:r6` (Debian 12 / `webkit-2311`)
**28 observations / 239 checks** (noting the Linux Playwright WebKit differences
from physical iOS Safari such as native `maxTouchPoints` and
`-webkit-touch-callout`; real-device iOS/macOS/Windows checks remain manual).
R1-1 / R6-1's disclosed anonymous-ARM conservative boundary is unchanged and
stays open for maintainer sign-off.

## 15. Follow-up: mobile insecure-context HTTPS copy (verify Finding 2)

Sandbox verification at `96b32dba9b0` (run 48952012922) and `ee9c5b0d83e`
flagged Finding 2 (Suggestion): after R7-1 preserved `localFiles` on mobile
browsers that expose `window.showDirectoryPicker` over HTTPS (such as Chrome
for Android 132+), substituting `localFiles.blocker.mobileUnsupported` for
mobile `insecure-context` (reachable when a host explicitly supplies
`footer.items: ['localFiles']`; §17 additionally makes it reachable on the
default mobile path) told users on plain HTTP that mobile browsers cannot mount
a local directory instead of explaining the secure-context/HTTPS requirement.

`LocalFilesPanel.tsx` now splits the two mobile blockers via
`localFilesBlockerKey()` and `isMobileUnsupportedBlocker()`:

- Mobile `unsupported-browser` renders the refined
  `localFiles.blocker.mobileUnsupported` ("This mobile browser cannot mount a
  local directory…") and keeps the `Not connected` label/tooltip.
- Mobile `insecure-context` renders a new `localFiles.blocker.mobileInsecureContext`
  key across all five shipped locales (EN, zh-CN, zh-TW, ru, ar) that explains
  the page is not a secure context and directs users to open Web Shell over
  HTTPS in a supported browser or use Chrome/Edge on desktop, keeps the
  `Unavailable here` status/tooltip, and still suppresses the unactionable
  mobile SSH tunnel button (avoiding the self-contradiction of reusing desktop
  copy that refers to a hidden SSH command button).

Verification at this head: 8/8 new panel guard mutations killed (`0 SURVIVED`);
the nine PR suites pass **422 tests** and the ten affected suites total **428**
(platform 45, i18n 135, main 31, App.custom-sidebar 18, DesktopRelayPanel 27,
LocalFilesControl 61, LocalFilesPanel 77, ManagedLocalFilesControl 9,
WebShellSidebar.local-files-footer 19, capabilities 6); `web-shell` +
`web-templates` build passes with `Document export renderer JS` at 2,196,294
bytes (within the 2,196,589 hard ceiling); ratchet 9/9, typecheck, ESLint,
Oxlint, and Prettier are clean. Real-browser A/B against `70e88c1acd5`
(byte-identical to merge-base `606a27023cc` under `packages/web-shell`) passes
zero failures: real Chromium **44 observations / 378 checks** (including the
new `pixel-insecure` A/B cell: base shows SSH copy + button and probes relay;
head shows HTTPS copy without SSH button and zero relay probes) and container
`hooks19964-wk:r6` real Playwright WebKit **30 observations / 266 checks**
(including the new `iphone-insecure` A/B cell). R1-1 / R6-1's disclosed
anonymous-ARM conservative boundary remains unchanged and open for maintainer
sign-off.

## 16. Follow-up: concrete Android Chrome 132+ copy (verify round 13 Finding 2), transcript-bundle pruning, and main reconciliation

Sandbox verification round 13 at `19fcaee2110` (run 48963260406) confirmed all
11 previous non-R1-1 findings fixed (13/13 mutations killed, 428/428 tests,
flakiness 8×5 PPPPP) and flagged one new Suggestion (Finding 2): saying "Open
Web Shell over https in a supported browser" can send iPhone and pre-132
Android users to a dead-end HTTPS retry because no iOS browser and no pre-132
Android browser exposes `showDirectoryPicker`. All five locales now name the
concrete working mobile target (`Chrome 132+ on Android`) alongside desktop
Chrome/Edge, and `LocalFilesPanel.test.tsx` pins that phrasing across all five
`WEB_SHELL_LANGUAGES`.

Reconciled with latest `origin/main` (`50676a58b59`, clean merge, no conflicts):

- `WebShellSidebar.tsx` grew by 4 lines upstream (`12099 → 12103`), so the
  ratchet pin is updated to the measured `12103` (still 21 lines below main's
  `12124` ceiling).
- Wrapped the two interactive-only `localFiles.blocker.mobile*` keys in
  `i18n.tsx` and `i18n-zh-cn.ts` with `import.meta.env.MODE === 'transcript'`,
  matching main's `#20085` pattern: `dist/transcript.js` contains 0 matches
  while standalone app and library bundles carry all five locales. At the
  merged tree `b3cd8e6a` the renderer measures **2,195,834 bytes**, 755 below
  that tree's 2,196,589 hard ceiling. The 2,196,294 figure recorded in §15 was
  measured on the pre-merge tree `19fcaee2110`, so it is not a same-tree
  counterfactual: removing both prunes at `b3cd8e6a` measures 2,196,599 bytes,
  10 _above_ that ceiling. The pair is therefore load-bearing for the ceiling,
  while either locale alone stays under it (EN 2,196,204 / zh-CN 2,196,229) —
  which is why §17 adds a repository assertion on the prune itself rather than
  relying on the byte budget to notice a one-locale regression.

Verification at this head: full workspace `npm run build` (`0`) and
`npm run typecheck` (`0`); ESLint / Oxlint (22 files, 0/0), Prettier (25 files),
`ts-file-size-ratchet` **9/9**, `check-test-file-size` **0 RED**; all 10
affected suites **428/428** (9 PR suites **422** + `capabilities.test.ts`
**6**); **10/10** adversarial mutations killed (`0 SURVIVED`, including EN/ZH
`Chrome 132+ on Android` revert mutants). Fresh real-browser A/B against the
new merge-base `50676a58b59` passes zero failures: real Chromium **44
observations / 378 checks** and container `hooks19964-wk:r6` real Playwright
WebKit **30 observations / 266 checks** (both verifying `Chrome 132+ on Android`
without `in a supported browser` / `SSH` on `pixel-insecure` and
`iphone-insecure`). R1-1 / R6-1's disclosed anonymous-ARM conservative boundary
remains unchanged and open for maintainer sign-off.

## 17. Follow-up: keep the mobile HTTPS remedy reachable on plain http (review R7-1 fix-induced), gate the transcript prune, and main reconciliation

Review at `b3cd8e6a` opened a new Critical (R7-1, fix-induced): the picker gate
that closed the earlier R7-1 also withheld **Local files** on every plain-http
origin. `window.showDirectoryPicker` is `[SecureContext]`-only, so on the
plain-http LAN origin the QR pairing flow uses, the picker is absent because of
the deployment rather than the browser. `detectLocalFilesCapability()` diagnoses
the origin first for exactly that reason ("Diagnose the origin first, then the
browser, then the frame"), so the resolver inverted the probe's order and hid the
entry that carries `localFiles.blocker.mobileInsecureContext`. The §15/§16 copy
was unreachable on the default mobile path while the base rendered the entry
with desktop insecure-context guidance — a regression of a recovery path, not
the removal of a dead entry.

`resolveDefaultFooterItems()` now keeps `localFiles` on mobile when the origin is
insecure (`window.isSecureContext === false`) as well as when the picker exists.
`=== false` rather than `!window.isSecureContext` is load-bearing: this repo's
jsdom leaves the flag `undefined`, so the negated form flips every existing
secure-mobile fixture (measured: 7 tests red, including the iPhone "drops both
bridges" cases). The desktop-shell and non-macOS relay rules are untouched, and a
secure mobile origin without a picker still loses the entry. Keeping the entry
has no bridge side effect: with a non-null blocker `useLocalFilesBridge` parks at
`unavailable` and its restore path only reads the local handle store to name a
stored grant, never reaching `startBridge`.

Reconciled with `origin/main` `01c3f7fa17b` (53 commits). One conflict, in
`WebShellSidebar.tsx`'s import block: upstream added `isExternalOpenUrl` while
this branch adds `resolveDefaultFooterItems`; both are kept.
`DEFAULT_FOOTER_ITEMS` remains byte-identical to upstream. The sidebar measures
12106 lines, so the ratchet pin moves to 12106 (main's ceiling is 12124).

Verify round 14 raised two Suggestions, both addressed here:

- **Finding 2 — the transcript prune had no repository gate.** The
  `MODE === 'transcript'` arms are unreachable in test mode, and no committed
  test read the mobile keys out of `dist/transcript.js`. `build-artifact.test.ts`
  now asserts both key literals and both EN/ZH values are absent from the
  transcript bundle and present in the interactive package, with the desktop
  `localFiles.blocker.insecureContext` key as a positive control proving the
  catalog itself is still in the graph.
- **Finding 3 — §16's "from" figure was cross-tree.** §16 now records that
  2,196,294 was measured on the pre-merge tree `19fcaee2110` and gives the
  same-tree counterfactual at `b3cd8e6a`.

Renderer budget at this merged tree (`MEASURED_DOCUMENT_RUNTIME_BYTES` is now
2,196,089, warning 2,196,802, hard ceiling 2,197,802): head **2,197,036 bytes**,
766 below the ceiling and 234 above the warning, so the build exits 0 with a
warning. Same-tree prune sweep: EN prune removed 2,197,406; zh-CN removed
2,197,431; both removed **2,197,801** — still 1 byte under the ceiling. At this
tree the byte budget therefore catches _neither_ a single-locale nor the paired
regression, which is precisely why the committed assertion is now the only gate.
`dist/transcript.js` mobile-key hits: head 0, EN-removed 2, zh-CN-removed 2,
both-removed 4.

Verification at this head: 11 affected suites **489/489** — the 10 suites of
§15/§16 now total **438** (platform 52, i18n 137, main 31, App.custom-sidebar 18,
DesktopRelayPanel 27, LocalFilesControl 61, LocalFilesPanel 77,
ManagedLocalFilesControl 9, WebShellSidebar.local-files-footer 20, capabilities 6;
i18n gained 2 upstream keys in the merge) plus the newly affected
`build-artifact.test.ts` **51**. Full workspace `npm run build` and
`npm run typecheck` exit 0; web-shell client and lib `tsc` 0 errors; ESLint /
Oxlint 23 files 0/0; Prettier clean; `ts-file-size-ratchet` passes;
`check-test-file-size` **0 RED** (1 non-blocking advisory on
`App.custom-sidebar.test.tsx`). The three changed test files were also compiled
under a project-context config that includes them: 11 errors, with an error
signature set **identical to the pristine files** — all in pre-existing postcss
and React-typing lines, none introduced here. **14/14** mutations killed
(12 source mutants + 2 build-dependent transcript-prune mutants, the latter
proving the mutant reached `dist/` with 2 mobile-key hits before the assertion
failed).

Real-browser A/B against the new merge-base `01c3f7fa17b` passes zero failures:
real Chromium **46 observations / 406 checks** and container `hooks19964-wk:r6`
real Playwright WebKit **32 observations / 294 checks**. Both arms ran on a
`packages/web-shell` code diff whose sha256 is
`6489971910bd9610978e41a4ec246ae3b19bcd77ae3a7e4acc467d7f6cc77e44`, the same code
diff the commit carries (the design record itself is the only file edited after
the browser runs, and it is not part of the served bundle).
This round adds **standalone default-footer** insecure cells (`pixel-insecure`
on Chromium, `iphone-insecure` on WebKit). The pre-existing insecure cells used
an explicit rich `footer.items`, which bypasses the resolver and therefore could
not observe this regression. In the new cells the base arm renders the entry
with the desktop SSH copy and SSH button count 1, while head renders the entry
with "…not a secure context… Open Web Shell over https in Chrome 132+ on
Android…", SSH button count 0 and tooltip `Local files — Unavailable here`.
A same-cell regression witness closes the loop: recompiling the production bundle
with `footerDefaults.ts` reverted to its `b3cd8e6a` content and re-running only
that cell in real Chromium yields `Local files: false` (the entry is gone and the
click times out), while the fixed source yields `Local files: true` with the
mobile HTTPS copy. Same rig, same cell, same fixture — only the resolver differs.
`isSecureContext: false` is deliberately injected (the rig serves loopback, which
is a secure context), so these cells exercise the real UI branch rather than a
real LAN/HTTP pairing; physical iOS/macOS/Windows/Android checks remain manual.
R1-1 / R6-1's disclosed anonymous-ARM conservative boundary is unchanged. The
review bot ruled those two threads fixed on the documented §10 boundary; that is
the bot's ruling, not a maintainer approval, and the human approval gate is
still outstanding.

## 18. Follow-up: reconcile with `#20227` sidebar-core, close iOS copy wording (verify Finding 2) and review-deferred coverage gaps

The PR branch was updated to `origin/main` `99c39a4a6d0d` via clean fast-forward
merges (`b6b3f034b4e8` and `50145d8f4662`, both empty `--remerge-diff`),
bringing in `#20227` (`sidebar-core` shared sidebar components) and `#20196` /
`#19943`.

- **Sidebar ratchet restoration**: `#20227` shrank `WebShellSidebar.tsx` to
  11,305 lines (819 below main's 12,124 ceiling), and this PR is net -18 lines
  on that file (`+9 / -27`). `scripts/ts-file-size-ratchet.json` was therefore
  restored to match `99c39a4a6d0d` so this PR no longer touches the shared
  ratchet file; `node scripts/ts-file-size-ratchet.mjs` passes.
- **`#20227` footer/parity check**: `ManagedStandaloneSidebar.tsx` does not
  render `localFiles` or `desktopRelay`, `WebShellSidebar.tsx` retains the
  `resolveDefaultFooterItems` wiring unchanged, and the three new sidebar-core
  footer/parity suites (`SidebarFooter.test.tsx`, `parity.test.tsx`,
  `ManagedStandaloneSidebar.test.tsx`) pass **28/28**.
- **Verify round 16 Finding 2 (Suggestion) — iOS wording on mobile
  `insecure-context`**: all five shipped locales (`i18n.tsx`, `i18n-zh-cn.ts`,
  `i18n-zh-tw.ts`, `i18n-ru-part3.ts`, `i18n/ar-interactive.ts`) now state
  explicitly that iOS browsers do not support directory access alongside the
  Chrome 132+ on Android and desktop Chrome/Edge guidance. Red-first in
  `LocalFilesPanel.test.tsx` (7/7 targeted failures → 77/77 green). Because EN
  and zh-CN remain wrapped in `import.meta.env.MODE === 'transcript'`, this adds
  **0 bytes** to the exported document renderer (measured **2,197,132 bytes**
  both before and after the wording change, 670 below the 2,197,802 ceiling;
  build exits 0 with the >2,196,802 warning).
- **Review round 9 deferred items closed in this PR**:
  - `platform.test.ts` adds three isolated decisive fixtures (`UA-only iPhone
with blank platform → true`, `UA-only Android with blank platform → true`,
    `Non-Macintosh UA with blank platform and multi-touch → false`), closing the
    two previously untested mobile-classifier conjuncts.
  - `DesktopRelayPanel.test.tsx` adds a five-locale `it.each(WEB_SHELL_LANGUAGES)`
    test pinning localized `desktopRelay.blocker.unsupportedPlatform` rendering
    (confirming non-EN locales never fall back to the English blocker sentence).
  - `LocalFilesControl.test.tsx` and `ManagedLocalFilesControl.test.tsx` now
    flip `navigator` to desktop Linux after mount and before opening the popover,
    proving both containers forward their memoized `mobile={mobile}` snapshot to
    the late-mounted `LocalFilesPanel`.
  - §4.2 clarifies that the mobile `insecure-context` panel renders text-only
    HTTPS recovery guidance (no SSH button), §5 lists all eleven affected suites
    including `build-artifact.test.ts` and notes the restored ratchet file, and
    the PR description Risk section removes the stale `12105` pin claim (verify
    round 16 Corrections).

Mutation verification for this round's additions: **10/10 killed, 0 survived** —
the five previously surviving review-deferred mutants (`D1` drop iOS UA regex,
`D2` drop Android UA regex, `D3` drop Mac UA conjunct, `D4` drop
`LocalFilesControl` `mobile={mobile}`, `D5` drop `ManagedLocalFilesControl`
`mobile={mobile}`) were measured **5/5 SURVIVED** before the new tests and **5/5
KILLED** after; EN/zh-CN iOS copy reverts (`D6`/`D7`) and `DesktopRelayControl`
zh-CN fallback to EN (`D8`, after tightening the assertion from whole-panel
inequality to blocker-sentence absence) were **3/3 KILLED**; EN and zh-CN
build-level transcript-prune removals (`M13`/`M14`) were **2/2 KILLED** (with
`distHits=2` before failing, and 0 hits after restoring and rebuilding).

Verification at this head: all **11 affected suites pass 497/497** (platform 55,
i18n 137, main 31, App.custom-sidebar 18, DesktopRelayPanel 32,
LocalFilesControl 61, LocalFilesPanel 77, ManagedLocalFilesControl 9,
WebShellSidebar.local-files-footer 20, local-files capabilities 6,
build-artifact 51), reproducible from `packages/web-shell` via:

```bash
npx vitest run client/utils/platform.test.ts client/i18n.test.ts \
  client/main.test.tsx client/App.custom-sidebar.test.tsx \
  client/components/DesktopRelayPanel.test.tsx \
  client/components/LocalFilesControl.test.tsx \
  client/components/LocalFilesPanel.test.tsx \
  client/components/ManagedLocalFilesControl.test.tsx \
  client/components/sidebar/WebShellSidebar.local-files-footer.test.tsx \
  client/local-files/capabilities.test.ts client/build-artifact.test.ts
```

Full workspace `npm run build` (`0`) and `npm run typecheck` (`0`); ESLint /
Oxlint (23 files, 0/0); Prettier clean; `ts-file-size-ratchet` passes;
`check-test-file-size` **0 RED** (same single non-blocking advisory on
`App.custom-sidebar.test.tsx`).

Real-browser A/B against the new merge-base `99c39a4a6d0d` (which includes
`#20227`) passes zero failures on both engines: real Chromium **46 observations
/ 406 checks** and container `hooks19964-wk:r6` real Playwright WebKit **32
observations / 294 checks**, both on the exact `packages/web-shell` code diff
sha256 `348bfae25f1b2bebda623971934f98c7d9b9f205c42643e18872080263bf6762` carried
by the commit (only this design record was appended after the browser runs). Both
engines verify the standalone default-footer plain-HTTP mobile cells render
"…Open Web Shell over https in Chrome 132+ on Android, or use Chrome or Edge on
desktop (iOS browsers do not support directory access)." with 0 SSH buttons and
tooltip `Local files — Unavailable here`. Physical iOS/iPadOS/macOS/Windows/Android
checks remain manual, and Linux Playwright WebKit is not iOS Safari. R1-1 / R6-1's
disclosed anonymous-ARM conservative boundary (§10) remains unchanged and open
for human maintainer sign-off.

## 19. Follow-up: maintainer review — drop the vacuous embedded resolver call, invert the type back-edge, remove a subset test

Maintainer review (`yiliang114`, review `6320051543`) confirmed the platform
gating, the relay's no-probe behaviour and the five-locale copy, and raised one
blocking plus two non-blocking items. All three are addressed here.

**P1 (blocking) — the size ratchet.** A main merge landed `App.tsx` on its
ceiling, so this PR's own `+9/-1` hunk pushed it over: measured 31372 lines
against the 31354 ceiling at head `9516fb9999a9` (the reviewer measured 31362 at
`323dca3b`; both are the same `+8` net over their respective bases). Reproduced
locally with `node scripts/ts-file-size-ratchet.mjs`.

The fix is the reviewer's, and it is a simplification rather than a workaround:
`resolveDefaultFooterItems(['collapse'])` **can never change its argument**.
Every predicate in the resolver keys on `localFiles` or `desktopRelay`
(`footerDefaults.ts`), so for `['collapse']` all three are vacuous — the call
only performed five environment reads and allocated a fresh array at a site
whose whole purpose is to stay fixed. `App.tsx` therefore keeps the base literal
`options.footer?.items ?? ['collapse']` and drops the import. The file is now
**byte-identical to main** and leaves this PR's changed-file set entirely
(24 files, down from 25).

`App.custom-sidebar.test.tsx` flips its assertion from
`toHaveBeenCalledWith(['collapse'])` to `not.toHaveBeenCalled()`, which pins the
stronger contract: embedded normalization never consults the platform resolver
at all. The three explicit-precedence cases keep their `not.toHaveBeenCalled()`
assertions and their rendered-button checks.

**Non-blocking 1 — module-graph back-edge.** `WebShellSidebarFooterItem` is now
defined in `footerDefaults.ts` and re-exported from `WebShellSidebar.tsx`, so the
dependency runs strictly component → helper. Previously the helper imported the
type back from the 11k-line component; that was runtime-safe only because
`import type` is erased, and the first value import would have made the cycle
real. The public surface is unchanged: `index.tsx` and the footer test both
import the type from `WebShellSidebar`, which now re-exports it. A new guard in
`WebShellSidebar.local-files-footer.test.tsx` reads the helper's source, strips
block and line comments, and asserts the `./WebShellSidebar` specifier is absent
from the remaining code, so neither a single-line nor a multi-line back-edge
passes while a commented-out one cannot satisfy it. Its first version scanned
line-anchored `import`/`export` statements and missed the multi-line form; the
adversarial audit below records that defect and the rewrite.

**Non-blocking 2 — subset test.** `platform.test.ts`'s
`keeps ambiguous ARM touch input in the Local files defaults` was a strict
subset of `does not classify ambiguous ARM touch input as desktop macOS`
directly below it (same fixture, same two assertions, the latter adds
`isDesktopMacPlatform()`), and it sat in the `isDesktopMacPlatform` describe
without asserting that function. Deleted; the ARM heuristic mutation is still
killed by the surviving sibling.

Reconciled with `origin/main` `5a176891176e` (clean merge, no conflicts), which
also carries the upstream fixes for the two build breaks that had blocked earlier
rounds (`sessionStatsCache` in `acp-bridge`, `errorMessage` in
`cli/src/serve/routes/session.ts`).

Verification at this head: **14 suites, 533/533** — the 11 PR-affected suites
total **505** (platform 54, i18n 142, main 34, App.custom-sidebar 18,
DesktopRelayPanel 32, LocalFilesControl 61, LocalFilesPanel 77,
ManagedLocalFilesControl 9, WebShellSidebar.local-files-footer 21, capabilities 6,
build-artifact 51), plus the three `#20227` sidebar-core suites as a cross-check
(SidebarFooter 7, parity 14, ManagedStandaloneSidebar 7 = 28). Full workspace
`npm run build` (`0`) and `npm run typecheck` (`0`); Oxlint / ESLint 22 files 0/0;
Prettier clean; `ts-file-size-ratchet` **passes**; `check-test-file-size` 0 RED
(one non-blocking advisory). At this round's head the exported document renderer
measured **2,196,549 bytes**, below that round's 2,196,802 warning threshold and
ceiling. Both thresholds are derived from a pinned main measurement and move as
main grows, so that figure is a snapshot, not a standing claim: after the later
main merges the renderer measures **2,198,643 bytes** against a 2,198,557 warning
and a 2,199,557 ceiling — 86 bytes over the warning, 914 under the hard ceiling,
and the gate still exits 0.

**7/7 mutations behaved as expected**, each with a named witness:
re-introducing the vacuous resolver call kills both embedded safety-net cases
(`N1`); re-introducing the type back-edge kills the new direction guard (`N2`);
a _commented-out_ back-edge leaves it green (`N3`); the ARM heuristic is still
killed after the subset test's removal (`N4`); and the three existing footer pins
— insecure exception, `=== false` form, picker gate — still die (`N5`–`N7`).

**Adversarial audit then found a defect in that new guard itself.** Its first
version scanned line-anchored `import`/`export` statements, so a multi-line
back-edge — `import type {\n  X,\n} from './WebShellSidebar'`, which is exactly
what Prettier emits for a long type import — put the specifier on a line that
does not start with `import` and **evaded the check**. Measured with a read-only
probe before touching the tree: single-line caught, multi-line import missed,
multi-line re-export missed. The guard now strips block and line comments and
asserts the specifier is absent from the remaining code, which is both simpler
and strictly stronger. Five forms re-verified, **5/5 as expected**: single-line
(`G1`), multi-line import (`G2`) and multi-line re-export (`G3`) all kill it;
line-commented (`G4`) and block-commented (`G5`) back-edges correctly leave it
green. Total for the round: **12 mutation runs, all as expected**.

Real-browser A/B against merge-base `2b4c3bed86b6` passes zero failures on both
engines: real Chromium **46 observations / 406 checks** and container
`hooks19964-wk:r6` real Playwright WebKit **32 observations / 294 checks**, both
on the exact `packages/web-shell` code diff sha256
`48181a6ce5637ebc72087fb8f98bacf2d94e83c919a301805009d4c8ebb53367` that the commit
carries (only this design record was edited after the runs). Both engines still
render the standalone default-footer plain-HTTP mobile panel with the
`Chrome 132+ on Android` and `iOS browsers do not support directory access`
guidance, 0 SSH buttons and tooltip `Local files — Unavailable here`. The
exported document renderer measures 2,198,643 bytes against main's re-tracked
2,197,844 baseline (warning 2,198,557, ceiling 2,199,557): 86 over the warning,
914 under the ceiling, build exits 0. The prune keeps this PR's own contribution
at zero bytes.

**The harness needed one adaptation, and the first run's red was not a PR
regression.** Main moved the phone rail's footer into the _Main navigation_
drawer (`data-web-shell-navigation-trigger`), so the harness's old "More" path
found no footer at all on mobile. The negative control settled the attribution
before any code was touched: the failures were confined to the five mobile
standalone cells, appeared on **both arms**, and were _more_ numerous on base
(Chromium base 25 / head 15; WebKit base 14 / head 10) — a PR regression cannot
make the base arm fail harder. A DOM dump confirmed the drawer renders
`_railLayout_` with no `[data-web-shell-sidebar-footer]` until the navigation
drawer opens. The harness now clicks the navigation trigger on phone layouts;
after that both engines are fully green.

**CI at `96bdf8ba0c55`: one root cause, two cascades.** `Lint & Static` failed on
`check-lint-gate-freshness`, not on the ratchet — the ratchet step logged
`passed: 4329 production files measured, 35 pinned`. The gate reported that
`eslint.config.js` had changed on main (`270bb760acf6`, `#20220`) after this
branch last incorporated it, and asked for a merge. `Test (ubuntu-latest)` and
`Integration Tests (no-AK)` were pure cascades: both logged
`BUILD_RESULT: success` with `SHARDS_RESULT: skipped`, i.e. the shards never ran.
Merged `origin/main` `2b4c3bed86b6` (16 commits, clean, no conflicts);
`eslint.config.js`, `.oxlintrc.json` and `.github/workflows/ci.yml` are now
byte-identical to main, `App.tsx` stays byte-identical too (31,210 lines), and the
ratchet still passes.

That merge also introduced a new workspace package, `@qwen-code/sdk-protocol`.
The first post-merge build failed with ~40 `TS2305`/`TS2459`/`TS2307` errors in
`sdk-typescript` — every one of them in a file byte-identical to main, which
located the cause outside the diff: the worktree's `node_modules` predated the
package, so `@qwen-code/sdk-protocol` was simply not linked.
`corepack pnpm install --frozen-lockfile` restored the link and the full build and
typecheck then exited 0. No source change was needed or made.

## 20. Follow-up: audit the deferred review list — correct eight false design claims, drop dead test data

Re-enumerated at head `2fc5fefe0d06`: no new issue comment (the newest is still the
round-15 attribution), no new review, `mergeable: true` with no conflicts, and
`origin/main` unchanged at `04c661548333` (0 incoming commits). The inherited
`Build unit-test tree` red persists because upstream `#20394` is still open;
`Test` and `Integration Tests` remain its cascades. No SDK build fix is carried
here.

The last review (`6323074259`, anchored at `fc36d9299502`) listed 8 already-reported
Suggestions and 6 deferred items. Each was re-checked against the current tree
rather than accepted as written.

**Verified true, no change.** §14's claim that strict `tsc` reports zero errors on
`DesktopRelayPanel.test.tsx` and `main.test.tsx` was measured: a temporary config
extending the package `tsconfig.json`, including only those two files plus the
ambient declarations, exits 0 with 0 errors. Two earlier ad-hoc invocations were
invalid measurements and are discarded — one failed with `TS5112` (naming files on
the command line suppresses `tsconfig.json`), and `--ignoreConfig` then produced
343 `TS2307`/`TS2882` errors that were all missing CSS-module ambient declarations,
not type defects. The resolver JSDoc no longer names a deleted embedded-host
caller, so that item was already closed.

**Corrected in both languages (eight claims).**

1. §4.2 said `DESKTOP_DEFAULT_FOOTER_ITEMS` "had no consumer". At the parent commit
   it had two — the standalone shell's explicit footer list and the sidebar's
   internal fallback — and this change rewires both, after which it has no reader.
   The blast radius is now attributed to this PR rather than described as
   pre-existing.
2. §5 credited §17 with _adding_ `build-artifact.test.ts`. The robust evidence is
   that the file is not in this PR's added-file set:
   `git diff --name-status origin/main...HEAD` reports it as `M`, which does not
   depend on history simplification. In this full clone `git log --diff-filter=A`
   names `13385f5c6d5d` (`#19681`, 2026-12-10), whose stat for that path is the
   whole 1,066-line add; §17 added a case to it. A shallow verify clone reported a
   different add commit (`4bbf319f`, `#19837`) — that commit is single-parent and
   does not touch the path here at all, so the `M` status is what to rely on
   rather than the simplification-sensitive `--diff-filter=A` output.
3. §5 attributed the five-language gate for the two new mobile keys to the
   `i18n.test.ts` parity suite. That sweep is derived from the EN catalog but
   compares en against zh-CN only; the all-five-language gate is the two
   `WEB_SHELL_LANGUAGES` cases in `LocalFilesPanel.test.tsx`.
4. §2's requirement that both default-list construction points share the platform
   filter was superseded by §19, which keeps the embedded collapse-only literal
   unfiltered because filtering it is vacuous.
5. §7 said "Open questions: None" while §10's anonymous-ARM boundary still awaits
   human sign-off. §7 now names that one open item (R1-1/R6-1) and states that a
   bot resolving those threads is not approval.
6. §11's flat "explicit Android platforms hide Local files" predates the §14 picker
   and §17 insecure-origin exceptions. It now says Android classifies as mobile
   and points at the two exceptions.
7. §19's fix-list bullet described the direction guard as a line-anchored
   `import`/`export` scan. The shipped guard strips comments and asserts the
   specifier is absent; the bullet now matches, and the superseded first version
   is left to the adversarial paragraph below it.
8. §19's renderer figure was a present-tense "now below the warning threshold". It
   is anchored to that round's head, and the current measurement is recorded:
   **2,198,643 bytes** against a 2,198,557 warning and a 2,199,557 ceiling — 86 over
   the warning, 914 under the ceiling, gate exits 0.

**Dead data removed.** `DesktopRelayPanel.test.tsx`'s scenario table declared and
populated `probeExpected` in all three rows but never read it — the assertions
branch on `scenario.mac`. The field is exactly `mac`, so it was deleted. The probe
assertions are unchanged and still load-bearing: M1 below kills them.

**Disclosed, not fixed.** The `mobileUnsupported` copy gap is now recorded in §10
with its reachability analysis: unreachable through the standalone default footer,
reachable through an explicit host `footer.items` and through
`ManagedLocalFilesControl`, which has no platform gate. Closing it means rewording
five locales, so it stays a deferred Suggestion rather than widening this change.

**Undirected and adversarial audit, no further findings.** Independently
re-checked: the extraction is faithful (`DEFAULT_FOOTER_ITEMS` and the
`WebShellSidebarFooterItem` union are byte-identical to the parent commit's,
compared mechanically); no reference to the removed constant survives in
`packages`, `scripts` or non-design `docs`; `main.tsx` no longer uses
`isDesktopShell`, so dropping that import is safe; every production caller of
`getLocalFilesTooltip` and every `<LocalFilesPanel>` render site passes `mobile`,
and no consumer outside `packages/web-shell` exists, so the new optional parameter
is not a dead switch; `getLocalFilesDotClass` returns `null` for `unavailable`, so
the mobile "Not connected" label cannot contradict a warning dot; `canConnect` is
false on `unavailable`, so there is no dead Connect button; the relay's
install/disconnect blocks are gated on `unknown`/`missing` and unreachable on
`unsupported-platform`; `isDesktopShell()` guards `typeof window === 'undefined'`,
so the resolver is SSR-safe end to end; all five locales ship
`mobileInsecureContext` as a plain string, so withholding the `localPort` vars bag
on mobile is correct; the embedded spy delegates to the real resolver, so
`not.toHaveBeenCalled()` is not vacuous; the transcript-prune assertion keeps its
positive control.

**Verification.** 14 suites **533/533**; `ts-file-size-ratchet` passes (4352
production files measured, 35 pinned); the `check-test-file-size` evaluator run
locally against the current merge-base reports **0 RED** with one standing
non-blocking advisory (`App.custom-sidebar.test.tsx`, **1,093** lines by the
gate's own `countLogicalLines`; an earlier draft of this section said 1,094
because the local driver counted `split('\n').length`, which over-counts the
trailing newline by one); Oxlint and
ESLint **0/0 on 22 files**; Prettier clean; full workspace `npm run build` (`0`)
and `npm run typecheck` (`0`), 0 `error TS` lines in either log.

**8/8 mutations as expected.** M1 removes the relay's `unsupported-platform`
probe-interval guard and kills both no-probe cases in the _edited_
`DesktopRelayPanel.test.tsx`, proving the dead-field removal did not weaken it;
M2 ignores `mobile` in `localFilesBlockerKey` and kills the mobile-copy panel
cases; M3 re-enables the mobile SSH button and kills the insecure-context panel
cases; M4 drops the insecure-origin exception, M5 turns
`=== false` into the negated form, and M6 drops the picker gate, each killing its
own `platform.test.ts` pins; M7 a multi-line type back-edge kills the direction
guard; M8 a commented-out back-edge correctly stays green. M5's first attempt
reported `ANCHOR_ERROR count=0` because the driver's anchor omitted `return`; it
was corrected and re-run. Every mutant was restored and byte-verified.

**Real-browser terminal gate, both engines green.** Real Chromium **46
observations / 406 checks** and container `hooks19964-wk:r6` real Playwright WebKit
**32 observations / 294 checks**, zero failures, arms equal (Chromium 23/23, WebKit
16/16), on working-tree diff sha256
`dc2afcc6623ecc68104e5fe9f62e4050ac37226c293e7364eac940afaf5e7863` and harness
fixture sha256 `55b6b10c0d6e449fd5984d5eb0bdac0fb4d9abc0aae026daf69ada1c598b8116`.
The `packages/web-shell` **production** diff (test files excluded) is identical at
this head and the previous one, sha256
`4e14278170dc056d3be4c64b736d42601be389fb359fdaaab68d11e8826d551b`, so the
production behaviour these runs exercise is the same one the previous round
verified. The all-files `packages/web-shell` diff hash does move
(`48181a6ce563…` → `c81f212cd741…`), because this round's only code edit is the
dead-field removal in a test file: the three files changed since the previous head
are the two design records and `DesktopRelayPanel.test.tsx`.

The first Chromium attempt exited 1 on the rig's own **stale-production-dist
guard**, not on a UI assertion: the mutation driver had rewritten and restored five
source files, leaving their mtimes newer than `dist`. All 185 base-arm checks
passed and the head arm never ran. Rebuilding `@qwen-code/web-shell` (exit 0,
source and code diff hash unchanged) and re-running produced the clean 406-check
result above. The guard did its job; no product defect was involved.

## 21. Follow-up: answer verify round 24, take the landed upstream fix, and re-track the renderer baseline

A new sandboxed verify report (`issuecomment-7685073394`, run `49195150753`, head
`54e64d1d4e3a`) arrived after the previous round's enumeration and judged
**findings**: 123/124 scripted assertions, 550/550 across 14 suites, flakiness gate
9 files × 5 rounds with no divergence. Its single failed assertion targeted this
design record, not behaviour.

**F1 is not reproduced, and the citation stands.** The report claimed
`13385f5c6d5d` does not exist and that `4bbf319f` (`#19837`) added
`build-artifact.test.ts`. File-existence evidence settles it without depending on
history simplification: at `4bbf319f^` the file **already exists**, so that commit
cannot be its add; at `13385f5c6d5d^` it **does not exist** and at `13385f5c6d5d`
it does, with a stat of exactly the 1,066-line add. `4bbf319f` is a single-parent
commit that does not touch the path at all. Both are ancestors of `origin/main`.
§20 item 2 now leads with the robust evidence — `git diff --name-status` reports
the file as `M`, not `A` — and records the shallow-clone discrepancy instead of
resting on `--diff-filter=A`.

**The Corrections off-by-one was real and is fixed.** §20 said
`App.custom-sidebar.test.tsx` was 1,094 lines. The gate's own `countLogicalLines`
returns **1,093** (base 993, +100 net); the local driver had used
`split('\n').length`, which counts the trailing newline as an extra line. Both
language versions now state 1,093 and name the counting rule. Re-running the
evaluator with `countLogicalLines` gives **0 RED**, one yellow advisory at 1,093 —
matching the report exactly. F2, PF-2 and PF-4 are the same standing advisory and
the disclosed §10 boundary; the report requests no action on them this round.

**The upstream fix landed, so the inherited build red is taken, not carried.**
`#20394` merged at `2026-12-14T02:21:24Z` (`87934284a4e4`). Merged `origin/main`
`df70e3c5edd9` (19 commits, clean, no conflicts; `--remerge-diff` prints no
hand-written hunk). The two `rmSync(join(daemonDir, 'types-sync.d.ts'…))` lines are
gone from `packages/sdk-typescript/scripts/build.js`, and `#20394` is an ancestor
of this head. The merge also switches `@qwen-code/sdk-protocol` from `link:` to
`file:` in three manifests, so `corepack pnpm install --frozen-lockfile` was run
before rebuilding (exit 0). Every production file this PR touches —
`platform.ts`, `footerDefaults.ts`, `LocalFilesPanel.tsx`,
`DesktopRelayControl.tsx`, `main.tsx` — is byte-identical across the merge, and
`App.tsx` stays byte-identical to main (24 changed files).

**A different inherited red replaces it.** `ts-file-size-ratchet` now fails on
`packages/sdk-typescript/src/daemon/types.ts`: 6,854 lines against a 6,846 ceiling.
That file, the pin in `scripts/ts-file-size-ratchet.json`, and the ratchet script
itself are all **byte-identical to main**, and the file is not in this PR's diff;
it grew in `e6d355704580` (`#20296`). So main is red on its own ratchet and this
branch only inherits it — attributed, not fixed here.

**The renderer warning condition is gone at that round's head.** Main re-tracked
`MEASURED_DOCUMENT_RUNTIME_BYTES` to **2,198,703**, which is exactly what the tree
measured at `be2311d0d63a`: delta **0 bytes**, 713 below the 2,199,416 warning and
1,713 below the 2,200,416 ceiling, so the gate printed no warning. `build.mjs` is
byte-identical to main. That triple is a snapshot of that head, not a standing
claim — main re-tracks the baseline as it grows, and §22 records the next shift.
The only remaining build warning is `sdk-typescript`'s browser daemon SDK bundle
(347,935 bytes over a 221,184 warning), a package this PR does not touch.

**Verification at this head.** `corepack pnpm install --frozen-lockfile` (`0`),
full workspace `npm run build` (`0`) and `npm run typecheck` (`0`), 0 `error TS`
lines in either log; 14 suites **533/533** on the §20 list (the report's 550/550
uses a larger cross-check set, so the two totals are not comparable);
`check-test-file-size` evaluator **0 RED** with the single 1,093-line advisory.

**Real-browser terminal gate re-run against the new merge-base, both engines
green.** Real Chromium **46 observations / 406 checks** and container
`hooks19964-wk:r6` real Playwright WebKit **32 observations / 294 checks**, zero
failures, arms equal (Chromium 23/23, WebKit 16/16), base `df70e3c5edd9`, both on
working-tree diff sha256
`8982b9dc4575ef7759d56fda27b9f995e93b6aac81c37035c3745acc7c6fe18f`. The A/B was
re-run rather than carried over, because the merge moved the baseline.

Two rig faults were hit and are recorded rather than smoothed over. The base-arm
build first failed twice with no failing assertion: the harness capped that build
at 600 s, and the new merge-base needs longer (three vite passes plus `tsc` and
notices, after the dependency workspaces). Running the same `build:steps` by hand
in the base tree exits 0, which located the cap rather than the code as the cause;
the local harness cap was raised to 1,800 s. Then one run finished 404/404 checks
with a single harness-level `TimeoutError` on a **base**-arm cell
(`embedded:rich:arm-no-hints`, waiting 30 s for the relay panel). A base arm is
pure main, so it cannot be a PR regression, and a clean full re-run produced
46/406 with no harness error — transient, not attributed to the change.

## 22. Follow-up: verify round 26's stale-figure finding, and a stale-dist measurement caught before it reached the description

A new sandboxed verify report (`issuecomment-7690321577`, run `49226985258`, head
`5313ba116eb6`) judged **findings**: 204/205 scripted assertions, 504/504 targeted
tests across 28 files (the report's own header says 507 across 4 suites; the
itemised 357 + 106 + 41 sums to 504, which is what its coverage section states),
flakiness gate 9 files × 5 rounds with no divergence, and a
13-row mutation matrix all KILLED. Its single failed assertion is about the PR
description, not behaviour.

**F1 confirmed and fixed.** Main re-tracked `MEASURED_DOCUMENT_RUNTIME_BYTES`
again, to **2,200,117** (warning 2,200,830, ceiling 2,201,830); `build.mjs`'s own
ledger attributes the shift to `e6d3557045` (+1,414 over that commit's solo
2,198,703). The description still carried the previous triple, so it was wrong at
this head. It now states the pin, the measured value and both margins.

**A stale-dist measurement was caught before it was written down.** The first
local measurement returned **2,198,703** — the _pre-merge_ value — because the
worktree had been fast-forwarded to `5313ba116eb6` without rebuilding
`packages/web-shell/dist` (dist built 12:14, merge committed 14:26, and many
merged sources were newer than dist). Rebuilding `@qwen-code/web-shell` (exit 0)
and re-running the templates build gives **2,200,606 bytes**: 489 above the pinned
baseline, **224 below** the 2,200,830 warning and 1,224 below the 2,201,830
ceiling, exit 0 with no size warning. That matches the report's own measurement
exactly. The +489 is main's drift, not this PR's — the five mobile-copy keys stay
transcript-pruned and `build.mjs` is byte-identical to main.

**Delta classification independently re-verified.** Of the 13 production files
this PR changes, 8 are byte-identical to the previously verified tree and 5 were
touched by main (`WebShellSidebar.tsx`, `i18n.tsx`, `i18n-zh-cn.ts`,
`i18n-zh-tw.ts`, `i18n/ar-interactive.ts`). For each of those 5 the PR's own
added-line set was hashed across the two effective diffs
(`87934284..e4e183a1` versus `aae61c15..5313ba11`) and **all 5 match**, so the
external merge re-expressed the same hunks on main's new content. The ratchet
passes at this head (4,379 production files, 35 pinned) and the advisory file is
1,093 logical lines by the gate's own `countLogicalLines`.

**Real-browser terminal gate re-run at this head, both engines green.** Real
Chromium **46 observations / 406 checks** and container `hooks19964-wk:r6` real
Playwright WebKit **32 observations / 294 checks**, zero failures and zero harness
errors, arms equal (Chromium 23/23, WebKit 16/16), base `aae61c15ae26`. Re-run
rather than carried, because main moved into the PR's surface. The first Chromium
attempt finished 402/402 checks with one harness-level `TimeoutError` on a
**head**-arm cell (`embedded:rich:empty-uach-linux`, 30 s waiting for the relay
panel); a clean full re-run produced 46/406 with no harness error, so it is
recorded as transient rather than attributed to the change.

**CI at this head.** The inherited ratchet red is gone (`#20441` is in this head).
The remaining `web-shell E2E Smoke` red was shard 1/2 being **cancelled** at the
75-minute job limit, with `web-shell.navigation-rail.spec.ts:275` timing out at
60 s; a dual-arm A/B against this merge-base, with all 13 production files
reverted and the two added files removed, reproduced the 60 s timeout on the
**base** arm (63.0 s, then 50.1 s on retry) while head passed at 57.2 s. A rerun
of the failed lane then passed: 28 checks pass, 0 fail, only `Approval gate`
pending. One A/B pass was discarded as host-contaminated (inotify 5,716/8,192
consumed, Vite dev server crashed, retries `ERR_CONNECTION_REFUSED`); re-running
with `CHOKIDAR_USEPOLLING=true` produced the usable numbers.

## 23. Follow-up: a second external merge moved both the size guard and the renderer baseline

A reviewer's "Update branch" merge advanced the head to `d75d6cbaaf89` (this
PR's `84fb5b3c5cb1` remains an ancestor) and brought two upstream changes that
invalidate figures rather than behaviour.

**The size guard changed shape.** `#20461` scoped the TypeScript file-size guard
to PR diffs and deleted `scripts/ts-file-size-ratchet.json`. Run without
`--base`, the script takes its no-`BASE_SHA` branch and prints "0 changed
production file(s)" — a vacuous pass, not a verdict. With the current merge-base
passed explicitly it evaluates **8 changed production files, all within limits**.
Any future report of this gate must name the base it was given.

**The renderer baseline dropped again**, to **2,142,430** (warning 2,143,143,
ceiling 2,144,143). A fresh build measures **2,142,499**: 69 above the pin, 644
below the warning, 1,644 below the ceiling, exit 0 with no size warning.

**The 0-byte attribution is now measured, not inherited.** Earlier rounds asserted
a zero delta from the transcript prune. Because the pin moved again, the claim was
re-tested by A/B: rebuilding with all 13 production files reverted to merge-base
`408495f4d14c` and the two added files removed yields the **identical 2,142,499
bytes**. Head, base and the post-restore rebuild all agree, so this PR's delta is
**0** and the +69 against the pin is main's own drift against a baseline measured
on another host. The tree was restored byte-identically and `git status` verified
clean after each arm.

**Browser matrix re-run at this head.** Main again touched 6 of the 13 production
files (`WebShellSidebar.tsx` and five i18n catalogs); hashing the PR's own
added-line set across the two effective diffs gives **6/6 MATCH**. Real Chromium
**46 observations / 406 checks** and container `hooks19964-wk:r6` real Playwright
WebKit **32 observations / 294 checks**, zero failures and zero harness errors,
arms equal (23/23 and 16/16), base `408495f4d14c`. The production diff sha256 is
`88c0174efdb338c667ee5da47e4873ba21493639ca502b520efaee8418497d4c`.
