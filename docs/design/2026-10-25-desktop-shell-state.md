# Desktop shell state for saved connections and workspace hosts

[English](2026-10-25-desktop-shell-state.md) | [简体中文](2026-10-25-desktop-shell-state.zh-CN.md)

- Status: implemented in this change
- Related issue: [#14947](https://github.com/QwenLM/qwen-code/issues/14947), Part 1
- Part 2 (remembered daemon credentials) is separate and is not implemented here

## Goal

Keep the Web Shell's saved daemon connections and workspace-host catalog across desktop-client restarts, without persisting credentials.

## Current behavior

The desktop shell starts a bundled `qwen serve` on an ephemeral loopback port (`serve --port 0 --hostname 127.0.0.1 --require-auth`) and navigates the window to `http://127.0.0.1:<port>/#token=<per-launch token>`.

WebView2 scopes `localStorage` and `sessionStorage` by origin, so each launch is a new storage area. `qwen-remote-connections` and `qwen-workspace-hosts`, both kept in `localStorage`, were written during a session but unreachable on the next launch. `desktop-state.json` persisted only the workspace, window geometry, and zoom.

A second problem appears once the catalogs start persisting. `rememberWorkspaceHost` is called for the currently connected host, including the page's own origin. In the desktop client that origin is the ephemeral runtime origin, so a naive persistence layer would append one stale host per launch and feed those stale origins into the fan-out set.

## Decision

Persist the two catalogs in `desktop-state.json` through a small, allowlisted Tauri IPC surface. Do not make the desktop page origin stable and do not store credentials. The browser Web Shell keeps using `localStorage` unchanged.

## Design

### Persisted settings

`DesktopSettings` gains `shell_state: BTreeMap<String, String>` (`shellState` in JSON). Each value is the exact JSON string the Web Shell already writes:

- `qwen-remote-connections`: an array of normalized daemon origins.
- `qwen-workspace-hosts`: an array of `{ origin, workspaces }`, where each workspace keeps `id`, `cwd`, and an optional `displayName`.

`SHELL_STATE_KEYS` is the allowlist. `validate_shell_state` rejects any other key and any value over 256 KiB. Writes go through the existing `SettingsStore::update` and `write_atomic`, so a catalog update is serialized with window and zoom writes and cannot interleave with them.

### IPC boundary

Two commands are added: `shell_state_read(key, nonce)` and `shell_state_write(key, value, nonce)`.

Both call `require_shell_access`, which compares the calling webview's URL origin with the runtime origin recorded for this launch. The bootstrap page and any other origin are rejected. That URL is the top-level document, so a cross-origin frame inside the Web Shell — the web preview frames arbitrary http(s) pages — satisfies it too; both commands therefore also require the launch nonce, which the boot URL carries in its fragment beside `token=`. A frame cannot read the top document's own fragment, but a sandboxed `srcdoc` frame inherits this document's base URL, fragment included, so the shell reads the nonce once and rewrites the fragment without it in the same step; session storage keeps the value, so an in-app reload that drops the fragment still works. The commands are registered in `build.rs` and granted only to the daemon-served capability `web-shell-external-url`, whose `remote.urls` is already `http://127.0.0.1:*`.

`shell_state_read` returns `null` for a missing key. `shell_state_write` returns no payload.

### Web Shell adapter

`packages/web-shell/client/config/shell-state.ts` owns the desktop branch:

- Before rendering, `hydrateShellState()` reads each catalog over IPC. The desktop store is authoritative. Only an explicit `null` permits migration from the current origin.
- Migration takes only the current origin's `localStorage` entries. Older launches wrote under ports that no longer resolve and are not recoverable. A build before this change had no desktop-only page-origin rule and saved the page origin in the workspace-host catalog, so migration drops that entry before re-pushing and writes nothing when nothing else remains.
- Desktop reads use the in-memory catalogs. Browsers use only `localStorage` and leave the desktop nonce untouched.
- `writeShellState()` updates memory immediately and serializes IPC writes per catalog. Desktop stops writing local mirrors so a stale copy cannot roll back a successful save.
- `remote-connections.ts` and `workspace-hosts.ts` call the adapter; their readers' validation is unchanged. `rememberWorkspaceHost` adds a desktop-only write-path rejection that also skips its change-event dispatch; see the workspace-host catalog rule below. The saved-connection writers persist the stored list, not the page-origin-filtered view they display: hiding this launch's origin is a display rule, and rewriting the durable catalog through it would delete a saved entry that happens to match this launch's ephemeral port.

### Boot navigation

`start_runtime` reads both catalogs before navigating and appends one `fanout=<origin>` per saved host the daemon accepts (http/https, no host that is a bracketed IPv6 literal, no credentials, root path, no query or fragment), skipping the page origin and limiting the list to 32 origins and the encoded boot URL to 8 KiB. The daemon derives `connect-src` from the request URL alone, so without those parameters a saved host would stay blocked for the whole first document of a launch; hydration necessarily runs after that document is served. The cap keeps the URL far below the daemon's header limit, past which the document is refused before the shell can load at all; hosts beyond it keep the older reload path.

### Workspace-host catalog rule

`rememberWorkspaceHost` does not persist the page's own origin **in the desktop shell**. There the origin is the ephemeral runtime origin, so persisting it would add a stale host on every launch. The browser keeps saving it: the saved entry is the offline snapshot for the local group when the page daemon cannot be reached. `useOtherOrigins` keeps the group itself in-session, but each group's project list comes from that saved entry.

## Security and trust boundaries

- Persisted values are addresses and workspace identities, never tokens or other secrets.
- The allowlist and the 256 KiB cap keep the surface from becoming a general-purpose file store.
- The runtime-origin gate keeps the bootstrap page and any other origin out, and the launch nonce keeps a cross-origin frame the Web Shell may embed out of both commands; the capability is scoped to the daemon-served page.
- A malicious script inside the Web Shell could alter the catalogs, for example by pointing a saved connection at an attacker host, but cannot read credentials from this store because none are stored there. Credential persistence is Part 2 and needs a separate decision.
- `desktop-state.json` remains plaintext; it now contains no secrets.

## Failure modes

- `QWEN_DESKTOP_DISABLE_SETTINGS_PERSISTENCE=1` makes settings updates a no-op.
- A failed IPC read is retried once. If the catalog remains unavailable, edits stay in memory until reload to protect the unread data on disk.
- A failed write is retried once. A second failure logs a warning and unsaved changes are lost on reload. A failed migration leaves its source intact.
- Malformed catalog JSON is filtered by the existing catalog readers. A corrupt settings file still falls back to defaults as before.

## Acceptance criteria

1. A saved connection and its workspace-host entry survive a desktop-client restart, including the page origin changing to a new port.
2. Settings → Connections lists the saved host after restart, and deleting it removes the entry from `desktop-state.json`.
3. Repeated restarts do not add per-launch `127.0.0.1:<port>` entries to `qwen-workspace-hosts`, including a catalog migrated from a build before this change.
4. The browser Web Shell keeps its existing `localStorage` behavior.
5. Unknown keys, values over the cap, and calls from the bootstrap or a foreign origin are rejected.
6. No token or other secret appears in `desktop-state.json`.
7. A host the saved-connection catalog names boots without the daemon-target confirmation prompt, since the user saved that connection themselves; a host the catalog does not name still asks.

## Verification

- `cargo test` in `packages/desktop/src-tauri`: the crate's unit tests, including a settings reload test that writes a catalog, drops the store, reloads it, and reads the value back, plus allowlist and size-cap tests. How many run depends on the platform, because some are gated on `windows`/`unix`.
- `cargo clippy --all-targets -- -D warnings`: clean.
- `npm run typecheck --workspace=@qwen-code/web-shell`: clean.
- ESLint and Prettier on the touched files: clean.
- `vitest run client/config client/components/workspaces client/main-boot.test.tsx --no-file-parallelism`: covers desktop hydration, read failures and ordered retries, migration, write-through, the hydrate-before-render boot ordering, the desktop-only page-origin rule, the catalog-named host skipping the confirmation gate, and the browser offline snapshot.
- `node packages/desktop/scripts/test-release.js` checks command registration and permissions. Rust unit tests exercise the runtime origin and launch nonce together.
- Manual live run on Windows with an isolated app identifier: wrote a catalog over IPC, restarted the process, confirmed the page origin changed, read the catalog back, opened Settings → Connections, and saw the saved host. The same run reproduced, and then verified the fix for, the per-launch workspace-host accumulation.

## Limitations and follow-ups

- Credentials are not persisted. A saved connection still needs its bearer token in each new session until Part 2 lands.
- The catalogs are not synchronized between desktop instances; the shell is single-instance.
- Migration covers only the current origin. Catalogs written by launches before this change cannot be recovered.
- The restart check is manual; there is no automated desktop end-to-end test for it yet.
- Part 2 should base "Remember token" on a daemon-issued device credential rather than on `QWEN_SERVER_TOKEN`.

## References

- [#14947](https://github.com/QwenLM/qwen-code/issues/14947)
- [Desktop Web Shell release](./2026-07-31-desktop-web-shell-release.md)
