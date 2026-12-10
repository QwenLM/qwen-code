# Web Shell footer entries on unsupported platforms

[English](2026-12-10-web-shell-mobile-footer-entries.md) | [简体中文](2026-12-10-web-shell-mobile-footer-entries.zh-CN.md)

> Status: proposed. Scope is the Web Shell client only (`packages/web-shell/client`).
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

Neither can work on a phone:

- iOS/iPadOS browsers (all WebKit) and Android browsers do not implement
  `showDirectoryPicker` for real user directories, so Local files always lands on
  `unsupported-browser` (or `insecure-context` over plain http). The current copy
  tells the user to "use Chrome or Edge", which is not actionable on a phone —
  iOS Chrome is WebKit too.
- The desktop relay installer is macOS-only (`packages/node-repl/src/desktop-relay/cli.ts`
  rejects `process.platform !== 'darwin'`), and iOS cannot run a Node + launchd
  loopback service or grant cross-app screen control. On a phone the entry probes
  `127.0.0.1:47821` forever and shows a macOS `npx … install` command that can
  never succeed. The same dead end exists on Windows and Linux desktops, where the
  installer also refuses to run.

The desktop shell already hides both entries (`DESKTOP_DEFAULT_FOOTER_ITEMS`)
because its own loopback daemon reaches the local disk and desktop directly. The
same "do not render a dead entry" reasoning was never extended to mobile or to
non-macOS desktops.

## 2. Current state (verified at the parent commit)

- `WebShellSidebar.tsx` exports `DEFAULT_FOOTER_ITEMS` and
  `DESKTOP_DEFAULT_FOOTER_ITEMS` (the latter filters out `localFiles` and
  `desktopRelay`). The internal `footerItems` memo uses
  `footer?.items ?? (isDesktopShell() ? DESKTOP_DEFAULT_FOOTER_ITEMS : DEFAULT_FOOTER_ITEMS)`.
- `main.tsx` (the standalone shell) **materializes the default list explicitly**
  and passes it as `sidebar.footer.items`, so the sidebar's internal fallback is
  not the path the deployed app takes. Both call sites must share one resolver.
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

Two pure reads over `navigator`, injectable for tests:

- `isMobilePlatform()`: true for iPhone/iPad/iPod UA, Android UA,
  `userAgentData.mobile === true`, or a Mac-like `platform` with
  `maxTouchPoints > 1` (iPadOS desktop-mode Safari reports `MacIntel`).
- `isDesktopMacPlatform()`: true only when not mobile and the platform is macOS
  (`userAgentData.platform === 'macOS'`, a `Mac` platform string, or a
  `Macintosh`/`Mac OS X` UA).

Detection keys on the OS/browser, never on layout, so desktop touch laptops and
narrow windows are unaffected.

### 4.2 One default-footer resolver (`footerDefaults.ts`)

Move `DEFAULT_FOOTER_ITEMS` / `DESKTOP_DEFAULT_FOOTER_ITEMS` into a new
`components/sidebar/footerDefaults.ts` and add `resolveDefaultFooterItems()`
there. The extraction keeps `WebShellSidebar.tsx` under its TS file-size ratchet
ceiling (the ratchet only lets ceilings go down and tells oversized files to
extract helpers). The sidebar re-exports all three names so its public surface is
unchanged.

`resolveDefaultFooterItems()`:

- desktop shell → `DESKTOP_DEFAULT_FOOTER_ITEMS` (unchanged);
- otherwise `DEFAULT_FOOTER_ITEMS` minus `localFiles` when `isMobilePlatform()`,
  minus `desktopRelay` when `!isDesktopMacPlatform()`.

Use it in both the sidebar `footerItems` memo fallback and `main.tsx`. An explicit
`footer.items` from a host still wins, exactly as today. `footerDefaults.ts`
imports the footer-item type from the sidebar as a type-only import, so there is
no runtime import cycle.

### 4.3 Managed local files (`ManagedLocalFilesControl.tsx`)

Return `null` on `isMobilePlatform()` (after the existing hooks, alongside the
`!transport` guard). The managed surface has no footer override, so the mobile
withhold is unconditional there.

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

When `isMobilePlatform()` and the blocker is `unsupported-browser` or
`insecure-context`, render one new key `localFiles.blocker.mobileUnsupported`
("mobile browsers cannot mount a local directory; use a desktop computer with
Chrome or Edge") instead of the desktop guidance, and suppress the SSH-tunnel copy
button (not actionable on a phone). Other blockers keep their existing copy. The
key is added to EN and all four non-EN locales; the derived parity test covers it
automatically.

## 5. Files affected

- `packages/web-shell/client/utils/platform.ts` (new) + `platform.test.ts` (new)
- `packages/web-shell/client/components/sidebar/footerDefaults.ts` (new)
- `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`
- `packages/web-shell/client/main.tsx`
- `packages/web-shell/client/components/ManagedLocalFilesControl.tsx`
- `packages/web-shell/client/components/DesktopRelayControl.tsx`
- `packages/web-shell/client/components/LocalFilesPanel.tsx`
- `packages/web-shell/client/i18n.tsx`, `i18n-zh-cn.ts`, `i18n-zh-tw.ts`,
  `i18n-ru-part3.ts`, `i18n/ar-interactive.ts`
- Tests: `WebShellSidebar.local-files-footer.test.tsx`,
  `DesktopRelayPanel.test.tsx`, `LocalFilesPanel.test.tsx`

## 6. Verification

Deterministic vitest gates with a stubbed `navigator` cover detection, the default
resolver across mac desktop / non-mac desktop / mobile / desktop shell / explicit
override, the relay blocker and no-probe behavior, and the mobile local-files copy.
Existing desktop-relay control tests stub a macOS desktop so their probe assertions
stay meaningful. Browser-level behavior is exercised by the existing mobile
Playwright specs; a real iPhone check is manual (see the E2E test plan).

## 7. Open questions

None. The maintainer approved hiding `desktopRelay` on all non-desktop-macOS
platforms and implementing on a clean branch from `origin/main`.
