# Bundled Worker Gateway for managed-local

[English](bundled-worker-gateway.md) | [简体中文](bundled-worker-gateway.zh-CN.md)

## Problem and current state

The published `@qwen-code/qwen-code` package ships the managed-local control host, the same-origin `/v1/personal-workers` management proxy, the Web Shell Personal Worker UI, and the `qwen worker` client CLI, but it does **not** ship the `worker-gateway` server entrypoint.

Two separate gaps prevent `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true` from working out of the box in an npm or standalone installation:

1. **Missing server artifact and out-of-package trust anchor**: `esbuild.config.js`, `scripts/prepare-package.js`, and `scripts/create-standalone-package.js` do not bundle or include `packages/worker-gateway`. Meanwhile, `resolveManagedLocalWorkerGatewayConfig` requires an explicit `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY` in spawn mode, and `isManagedWorkerGatewayEntry` anchors official trust for non-workspace runs to `path.resolve(bundleDir, '../packages/worker-gateway/dist/cli.js')` — a path outside the installed package root (for example `/usr/lib/node_modules/@qwen-code/packages/...`).
2. **Manual management token required for loopback same-origin management**: Even with the official entry, omitting `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN` leaves `config.managementToken` unset. In `managed-local-serve.ts`, `managedSpawn` requires a management token before injecting Java operator credentials or enabling the same-origin `/v1/personal-workers` proxy, and the gateway skips management header auth on loopback when no token is configured.

## Goals and scope boundaries

**Goals**:

- For implicit bundled startup, allocate free loopback ports for unspecified public, provider and proxy listeners under the data directory lock, excluding the front door, internal services and explicit ports. Each directory saves the assignments in `state.json`, reusing them on restart unless occupied. Probing and child binding are not atomic; pin ports for stable addresses. Explicit `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true` keeps the existing 8780–8782 defaults.

- Ship a self-contained `dist/worker-gateway/cli.js` bundle inside npm packages and standalone archives without adding external runtime npm dependencies.
- Let `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true` resolve and trust the installation's bundled `worker-gateway/cli.js` by default, with no manual `ENTRY` required.
- Automatically generate an ephemeral random `wg_mgmt_<hex>` management token when spawning the trusted official entry on a loopback `publicHost` and no management token is configured, so same-origin Worker management and Java external workspace registration work out of the box while protecting the loopback management API.

**Non-goals / out of scope**:

- Keep explicit opt-out support: `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=false` disables the built-in gateway. In normal `qwen serve --managed` startup, the gateway is enabled by default; `trusted-local` and `--team` remain unsupported, and custom entry paths or explicit gateway bind hosts (`PUBLIC_HOST` / `PROVIDER_HOST` / `PROXY_HOST`) still require explicit `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true`.
- Do not change Java control-plane contracts, Worker Gateway protocol, or standalone `qwen worker` CLI behavior.
- Do not relax non-loopback security checks: non-loopback `publicHost` still requires an explicit `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN`.
- Do not auto-generate management tokens or inject Java operator credentials for custom spawn entries, `command`/`args` overrides, or external gateways.

## Proposed changes

| Layer / Component                                                                | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build (`esbuild.config.js`)                                                      | Add `workerGatewayBuild` bundling `packages/worker-gateway/src/cli.ts` to `dist/worker-gateway/cli.js` (ESM, Node 22 target, `ws` bundled with `createRequire` banner, `node:sqlite` built-in).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Packaging (`scripts/prepare-package.js`, `scripts/create-standalone-package.js`) | Require `worker-gateway/cli.js` in `verifyBundleArtifacts` and `DIST_REQUIRED_PATHS`; include `worker-gateway` in published `package.json` `files`, `DIST_ALLOWED_ENTRIES`, and Bun AOT worker root collection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Gateway config & trust (`packages/serve/src/managed-local-worker-gateway.ts`)    | Anchor official entry candidates to `resolveBundleDir(import.meta.url)`: `<bundleDir>/worker-gateway/cli.js` for bundled/installed layouts, and `<repo>/packages/worker-gateway/dist/cli.js` (or `<repo>/dist/worker-gateway/cli.js`) only when running from `<repo>/packages/serve/(src\|dist)`. Resolve the first existing regular non-symlink candidate as the default spawn entry when `entryPath`, `command`, `args`, and `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY` are all unset. Auto-generate a 192-bit `wg_mgmt_<48 hex>` management token (with `managementTokenExplicit: false`) **only** when spawning a trusted official entry on a loopback `publicHost` with no configured management token. |
| Tests & docs                                                                     | Update packaging asset/standalone tests, `managed-local-worker-gateway` and `daemon-managed` tests, `managed-local-serve.frontdoor.test.ts`, and `docs/design/managed-gateway-options.{md,zh-CN.md}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Key design decisions and rationale

1. **In-package trust anchor only for bundled layouts**: Accepting `path.join(bundleDir, 'worker-gateway', 'cli.js')` (and dropping the `../packages` escape for non-workspace runs) keeps trust anchored strictly inside the installed package directory, matching `mem0` and `generated-ui`. Symlinks are still rejected (`realpathSync(candidate) === candidate` and `statSync(candidate).isFile()`).
2. **Workspace fallback scoped strictly to `packages/serve/(src|dist)`**: Source and compiled workspace launches (`tsx`, vitest, `packages/serve/dist`) still resolve `packages/worker-gateway/dist/cli.js` (available after `npm run build` without requiring a root bundle) or fall back to `dist/worker-gateway/cli.js`. An incomplete installed bundle never walks up ancestor directories.
3. **Loopback-only auto-generated management token**: Generating `wg_mgmt_<hex>` inside `resolveManagedLocalWorkerGatewayConfig` mirrors the existing `wg_prov_<hex>` provider token generation, stays ephemeral per launch (never serialized back into daemon restart env), is added to `managed-local-serve`'s `redactedSecrets`, and hardens loopback management endpoints against unauthenticated local calls. Non-loopback hosts continue to fail closed without an explicit token; custom entries and external gateways never receive an auto-generated token or Java operator credentials.
4. **Error preservation when no bundled entry exists**: If a caller enables spawn mode without `entryPath`/`command`/`args` in an unbuilt checkout where no candidate exists, resolution throws an error retaining the `Spawn mode requires entryPath, command/args, or QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY` message.
5. **Recovering a local pairing across restarts**. The launcher records the active bundled gateway origin separately from its preferred automatic ports. A fixed port can then take effect without replacing the saved automatic port. While holding the instance lock, the launcher saves both origins before atomically replacing a matching Worker configuration. It clears the previous origin only after the update succeeds or the Worker is paired elsewhere. A retry can finish an interrupted update before auto-resume, even if the port changes again. A port-only state file identifies the original default host `127.0.0.1`.

## Constraints and risks

- Bundling `worker-gateway` and `ws` adds ~311 KiB to `dist/` without native addons.
- The official gateway requires Node.js 22.13+ with SQLite enabled. Startup and restart preflight use the selected child interpreter to import `DatabaseSync` from `node:sqlite` without inheriting the parent's flags. If the import fails, restart leaves the running daemon in place. Disabled, custom and external gateways skip this check.
- **Standalone / npm packaging drift**: Adding a required `dist/` entry requires synchronized updates across `prepare-package.js`, `create-standalone-package.js`, and their test fixtures (`package-assets.test.js`, `prepare-package-web-shell-compression.test.js`, `install-script.test.js`).
- **Existing tests assuming missing `ENTRY` or unset token**: Tests in `daemon-managed.worker-gateway.test.ts` and `managed-local-serve.frontdoor.test.ts` that previously asserted spawn-without-entry fails unconditionally or official-loopback-without-token disables management must be updated to test both the new default path and the true failure/custom-entry boundaries.

## Validation plan and acceptance criteria

1. `npm run build && npm run typecheck && npm run bundle` succeeds and emits a standalone `dist/worker-gateway/cli.js`.
2. Direct smoke run of `node dist/worker-gateway/cli.js` starts, serves `/healthz`, enforces `X-Qwen-Management-Token`, and shuts down cleanly on `SIGTERM`.
3. Packaging tests (`package-assets.test.js`, `prepare-package-web-shell-compression.test.js`, `install-script.test.js`) and `packages/serve` worker-gateway / frontdoor / daemon-managed unit tests pass.
4. E2E test against `node dist/cli.js` confirms:
   - Node 22.12.0 reports the SQLite requirement before stopping a running daemon. Node 22.13.0 starts the bundled gateway.
   - `dist/worker-gateway/cli.js` runs self-contained from a relocated directory without `node_modules`.
   - `resolveManagedLocalWorkerGatewayConfig({ enabled: true })` from the bundled layout resolves `dist/worker-gateway/cli.js`, passes `isManagedWorkerGatewayEntry`, and auto-generates `wg_mgmt_*` on loopback while rejecting non-loopback without explicit token and withholding tokens from custom entries.
   - `prepare-package.js` succeeds with `worker-gateway` in `dist/package.json` `files` and fails when `dist/worker-gateway/cli.js` is removed.
5. Restart after a failed launch and after switching between automatic and fixed ports. A paired local Worker follows the bundled gateway. Turning off the gateway pauses automatic startup for its Worker and preserves the pairing. Workers paired to a different loopback host on the same port or to an external HTTPS gateway keep their URLs and can still resume. Daemon start and restart report invalid data directories before checking the default gateway database path.

## Open questions

None.
