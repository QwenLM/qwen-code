# Qwen Code desktop shell

This package is an isolated Tauri 2 shell around the existing Web Shell. It does not contain a second UI.

Window zoom follows `Cmd`/`Ctrl` + `-`/`=`/`0` and `Ctrl`+wheel (a trackpad pinch), and the chosen factor is restored on the next launch. The shortcuts are captured in the webview and applied by the shell, which owns the factor: the webview engines expose no zoom UI, and WebView2's own zoom control is off by default.

## Runtime layout

`npm run build:runtime` prepares `runtime/qwen-code/` with:

- the current platform's Node.js runtime,
- the bundled `qwen` CLI,
- the built Web Shell under `lib/web-shell/`.

The Tauri app starts `qwen serve` on an ephemeral loopback port with a per-launch bearer token, waits for `/health`, and then opens that same daemon-served Web Shell in the native window.

Use **Settings → Daemon → Local Control** to temporarily share the live daemon with a phone on the same Wi-Fi. The Web Shell displays a QR code, keeps the computer awake while sharing is enabled, and closes the LAN listener when the user turns it off.

## Local development

From this directory:

```bash
npm install --workspaces=false
npm run build:runtime --workspaces=false
npm run dev --workspaces=false
```

The first two steps are one-time setup. After that, `npm run dev` is all you need.

`build:runtime` bundles the current platform's Node.js, the `qwen` CLI, and the built Web Shell into `runtime/qwen-code/`. Re-run it only when you change the CLI or Web Shell source.

Use `QWEN_DESKTOP_WORKSPACE=/absolute/path` to override the initial workspace. The app otherwise restores its saved primary workspace or creates `~/Documents/Qwen` on first launch. `QWEN_DEFAULT_WORKSPACE_DIR=/absolute/path` relocates that first-launch default, matching the Electron shell. Add and switch project workspaces from the Web Shell after startup.

## Debugging

### Runtime log

The daemon log is written to `~/Library/Logs/com.alibaba.qwen-code/desktop-runtime.log` on macOS. Tail it to see `qwen serve` output:

```bash
tail -f ~/Library/Logs/com.alibaba.qwen-code/desktop-runtime.log
```

On macOS, `~/Library/Application Support/com.alibaba.qwen-code/desktop-state.json` stores the workspace, window position, zoom factor and selected Web Shell UI preferences. Desktop restores those preferences before rendering the Web Shell on a new daemon port. See the [preference design](../../docs/design/desktop-ui-preferences.md) for the storage and access rules.

### WebView DevTools

Open the Web Shell's DevTools from the running window with `Cmd+Option+I` (macOS) or `Ctrl+Shift+I` (Windows/Linux). This lets you inspect network requests, console output, and the React component tree.

### Environment variables

| Variable                       | Purpose                                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `QWEN_DESKTOP_WORKSPACE`       | Override the initial workspace path                                                                                                                                                                                       |
| `QWEN_DEFAULT_WORKSPACE_DIR`   | Relocate the first-launch default workspace directory                                                                                                                                                                     |
| `QWEN_DESKTOP_DISABLE_UPDATES` | Set to `1` to disable the startup update check and prompt                                                                                                                                                                 |
| `QWEN_DESKTOP_SKIP_BUILD`      | Set to `1` to skip the CLI/Web Shell rebuild during `build:runtime`                                                                                                                                                       |
| `QWEN_CODE_ROOT`               | Point to a local qwen-code checkout for the runtime bundle                                                                                                                                                                |
| `QWEN_DESKTOP_OFFLINE`         | Set to `1` to take the Node.js runtime and the pinned `@lydell/node-pty` tarballs from a prepared cache instead of the network (sandboxed builds); requires `QWEN_DESKTOP_NODE_CACHE_DIR` and `QWEN_DESKTOP_PTY_TARBALLS` |
| `QWEN_DESKTOP_NODE_CACHE_DIR`  | Directory of the prepared Node.js runtime cache (`<dir>/v<version>/`); a networked run refreshes it, an offline run requires it to be set explicitly                                                                      |
| `QWEN_DESKTOP_PTY_TARBALLS`    | With `QWEN_DESKTOP_OFFLINE=1`: the pinned `@lydell/node-pty` tarballs as absolute paths, separated by `path.delimiter` (`:` on POSIX, `;` on Windows), named `@scope__name-version.tgz` in any order                      |

### Rust tests

```bash
cargo test --manifest-path src-tauri/Cargo.toml
```

## Releases

The `Desktop Release` workflow builds signed updater artifacts when `dry_run` is disabled. Published releases require the Tauri updater private key. macOS releases also require Apple signing and notarization credentials.

### Test signing without publishing

In [Desktop Release](https://github.com/QwenLM/qwen-code/actions/workflows/desktop-release.yml), choose **Run workflow** on `main` in the official repository. Set `qwen_code_ref=main` to build the commit captured at dispatch (`github.sha`). Choose a separate prerelease version for each run.

| Input             | Example            |
| ----------------- | ------------------ |
| `version`         | `0.29.10-verify.1` |
| `qwen_code_ref`   | `main`             |
| `verify_only`     | `true`             |
| `dry_run`         | `false`            |
| `draft`           | `true`             |
| `prerelease`      | `true`             |
| `clobber`         | `false`            |
| `electron_bridge` | `false`            |

This mode uses real signing credentials and Apple notarization. Configure both `TAURI_SIGNING_RPM_KEY` and `TAURI_SIGNING_RPM_KEY_PASSPHRASE` in `production-release` first. Verification fails if either is missing. Windows still warns when no signing certificate is configured.

Check the run for valid Tauri updater signatures on each build runner, successful RPM signature checks and installations in clean Fedora and CentOS Stream containers, and a complete manifest covering all nine updater targets. Only empty filename placeholders and SHA-256 digests of verified signatures are retained for one day. The resulting manifest checks the layout and cannot install an update.

Verification runs in its own queue. It uploads no installers, creates no GitHub release or tag, and leaves npm, OSS and the stable update feed untouched. This does not test live uploads or OSS delivery. A normal `dry_run` skips signing. A draft dispatched with `dry_run=false` and without `verify_only` shares the publish queue with clobber and release runs and still uploads installers to GitHub Releases and Actions, so `draft=true` alone is not confidential.

### Verify an RPM

Download the RPM and [RPM-GPG-KEY-Qwen-Code](./RPM-GPG-KEY-Qwen-Code). Check the full fingerprint against the project fingerprint below before importing the key. The separate `.rpm.sig` file is used by the in-app updater.

```console
gpg --show-keys --fingerprint RPM-GPG-KEY-Qwen-Code
E6FF A067 9085 33EC B9D7  6294 2CB6 A929 E393 444D
```

```bash
sudo rpmkeys --import RPM-GPG-KEY-Qwen-Code
rpmkeys --define '_pkgverify_level all' --checksig --verbose ./Qwen-Code-Desktop-*.rpm
```

Look for an **OK** signature from this key. A successful digest check alone does not verify the publisher. Older, unsigned packages cannot be verified with this key.

### Electron bridge

The first stable Tauri release may set `electron_bridge=true` to publish the macOS ZIPs and DMGs, Windows NSIS installer, x64 Linux AppImage, and their Electron `0.0.5` manifests. Leave the input disabled for later releases; the fixed `desktop-latest` release retains the bridge assets while `desktop-latest.json` advances independently.

### Linux AppImage dependencies

The AppImage bundles WebKitGTK and its application libraries, but it deliberately relies on the host for the baseline libraries in the [AppImage excludelist](https://github.com/AppImageCommunity/pkg2appimage/blob/master/excludelist): glibc and the C++ runtime, the OpenGL/DRM drivers, X11/xcb, fontconfig/freetype/harfbuzz, zlib, and their low-level dependencies. Bundling those copies breaks against the host's graphics drivers or ABI. Install the distribution packages for the GTK/WebKit stack when using the AppImage.

The release smoke test extracts the AppImage, reads every ELF file's `DT_NEEDED` entries, and fails on any dependency that is neither inside the image nor on that host baseline list. It also fails when the image carries its own copy of a host baseline library: the bundle directory leads `LD_LIBRARY_PATH`, so a stale copy shadows the host's newer one — an old `libwayland-client.so.0` lacks `wl_fixes_interface`, which breaks loading the host's `libEGL_mesa.so.0` on Fedora 43+ and leaves only a gray window. `libwayland-cursor.so.0`, `libwayland-egl.so.1`, and `libwayland-server.so.0` are also satisfied by the host even though upstream does not exclude them; they are version-locked to the host's client, and GTK and WebKitGTK find them there. A newly missing application library or a newly bundled host library therefore blocks publication instead of surfacing as a runtime failure.

The Linux AppImage release jobs use `scripts/run-appimage-build.sh` to give Tauri a pinned linuxdeploy with Wayland exclusions while it creates the installer. To build locally from `packages/desktop`, run `bash scripts/run-appimage-build.sh npm run tauri -- build --bundles appimage`.

The macOS workflow accepts either the Tauri-era `APPLE_*` certificate and notarization secrets or the existing `MAC_CSC_*` and `APPLE_NOTARY_*` secrets. `TAURI_SIGNING_PRIVATE_KEY` must match the public key in `src-tauri/tauri.conf.json`.
