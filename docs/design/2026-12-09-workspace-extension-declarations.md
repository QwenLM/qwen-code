# Workspace-Owned Extension Declarations and Version Selection

[English](2026-12-09-workspace-extension-declarations.md) | [简体中文](2026-12-09-workspace-extension-declarations.zh-CN.md)

- **Status**: Proposed (PR 1: manifest schema, parser, and read-only selection precedence)
- **Date**: 2026-12-09
- **Related Issues / PRs**: [#18896](https://github.com/QwenLM/qwen-code/issues/18896), [#18526](https://github.com/QwenLM/qwen-code/pull/18526), [#18339](https://github.com/QwenLM/qwen-code/issues/18339)

## Problem Statement and Current State

The single-store multi-version extension store ([2026-11-27-multi-version-extension-store.md](2026-11-27-multi-version-extension-store.md), landed in `#18526`) stores immutable versioned extension artifacts under `<QWEN_HOME>/extension-versions/<name>/<versionSlot>/` and keeps executable code out of project repositories. However, workspace-to-version bindings are still recorded only in host-global `<QWEN_HOME>/extension-store/state.json` keyed by canonical workspace path.

That global-only binding model leaves three practical gaps in day-to-day workflows:

1. **Git worktrees lose selection and can silently fall back**: Creating a new worktree gives the repository a new canonical path that does not exist in `state.json`. If a global primary install exists (e.g., `v1`) while the main worktree pinned `v2`, the new worktree silently falls back to `v1`; if no global install exists, the extension disappears.
2. **Project extension selections are not portable or visible**: Team members cloning a repository cannot see which extensions and exact versions the project expects or reproduce them on another machine.
3. **Deleted directories leave stale host references**: Because bindings live outside the workspace, deleting a worktree directory leaves orphaned path references in `state.json` until explicit `qwen extensions prune --missing-workspaces`.

## Goals and Scope Boundaries

### Goals

- Let each workspace declare its selected extensions, exact version keys, and enabled/disabled state in `<workspace>/.qwen/extensions.json`, while keeping installed executable artifacts shared in host-local `<QWEN_HOME>/extension-versions/`.
- Ensure declarations are strictly non-secret and portable across machines and Git worktrees by storing only reproducible source locators, deterministic `versionKey` values, and optional non-sensitive setting defaults.
- Enforce strict fail-closed trust and no-auto-install semantics: untrusted/undecided workspaces ignore `.qwen/extensions.json`, and opening a trusted workspace never automatically downloads or executes missing extensions.
- Preserve strict no-fallback semantics: a declared extension that is disabled or missing locally never falls back to a global primary install.
- Support explicit user-consented installation of missing declared extensions via `qwen extensions sync` with `versionKey` integrity verification.
- Observe changes to `<workspace>/.qwen/extensions.json` via runtime refresh without switching resources mid-turn.
- Keep delivery small and reviewable by splitting implementation into two vertical PRs.

### Non-Goals

- Storing executable extension artifacts inside `<workspace>/.qwen/extensions/`.
- Storing sensitive extension settings or Git credentials in `<workspace>/.qwen/extensions.json`.
- Automatic background garbage collection, a global workspace registry, a dependency solver, SemVer range upgrades, or a separate lockfile.
- New Daemon V2 global routes or new Ink/OpenTUI/Web Shell management UIs in this delivery.
- Wholesale migration of existing user-level activation policies or settings storage.

## Proposed Architecture

### Declaration File Location and Schema

Each workspace owns a dedicated manifest at `<workspace>/.qwen/extensions.json` (parallel to `<workspace>/.mcp.json` and `<workspace>/.qwen/skills/`). Keeping it separate from `<workspace>/.qwen/settings.json` avoids conflating multi-scope merged settings with per-workspace extension ownership and lets `packages/core` read and write the manifest without depending on `packages/cli` settings schemas.

```json
{
  "version": 1,
  "extensions": {
    "my-ext": {
      "source": {
        "type": "npm",
        "source": "@acme/my-ext",
        "registryUrl": "https://registry.npmjs.org",
        "releaseTag": "2.1.0"
      },
      "versionKey": "npm:https://registry.npmjs.org:my-ext@2.1.0",
      "enabled": true,
      "settings": {
        "API_BASE_URL": "https://api.example.com"
      }
    }
  }
}
```

Schema rules:

- `version`: Must be `1`. Unknown versions produce an `invalid_manifest` diagnostic and do not fall back silently.
- `extensions`: Map of valid extension names (case-insensitively unique) to declaration entries.
- `source`: Strict non-secret allowlist covering `npm`, `github-release`, `git`, `archive-url`, `local`, and `link`. URLs with credentials, query strings or fragments, `snapshot` installs, and `credentialPersistence: "stored"` installs are rejected and stay host-local in `state.json`. The conventional password-free SSH `git` username is permitted. Relative `link` and `local` paths resolve against the workspace root.
- `versionKey`: Exact deterministic locator produced by `computeVersionKey()`, except a workspace-relative link records `link:./relative/path`. The link key is materialized against the current checkout before `getExtensionId()` locates the exact cached artifact in `<QWEN_HOME>/extension-versions/`.
- `enabled`: Optional boolean (default `true`). `false` force-disables the declared extension for this workspace (no fallback to global primary). When omitted or `true`, the selected version slot is active: the manifest is the per-workspace authority and overrides the store's host-local workspace override and user/global default activation for the declared name.
- `settings` (optional): String values for non-sensitive settings declared by the extension. Sensitive keys are ignored. Effective precedence, from lowest to highest, is user extension settings, then declared defaults, then host-local workspace overrides. Defaults apply on the first resource load and are preserved when reinstalling the extension.

### Selection Precedence and Security Boundaries

1. **Fail-closed trust gate**: When `isWorkspaceTrusted !== true` (including undecided trust, `--bare`, and `--safe-mode`), `<workspace>/.qwen/extensions.json` is not read or applied.
2. **Symlink confinement**: Reading and writing `.qwen/extensions.json` verify that both `<workspace>/.qwen` and `<workspace>/.qwen/extensions.json` resolve within the canonical workspace root (`noFollow: true` on atomic writes).
3. **Selection precedence (trusted workspace, per extension name)**:
   1. `<workspace>/.qwen/extensions.json` declaration:
      - `enabled === false`: extension is disabled; global primary is shadowed and inactive.
      - `enabled !== false` and matching artifact exists in `<QWEN_HOME>/extension-versions/`: that exact slot is selected and active (zero re-install for shared artifacts; links use their own checkout-local slot); the manifest's `enabled` field is authoritative over the store's host-local workspace override and user/global default activation for the declared name.
      - `enabled !== false` and matching artifact is absent: extension enters a `missing` diagnostic state (`Run "qwen extensions sync" to install`); global primary is shadowed and never activated as a fallback.
   2. Host-local `state.json` `workspaceOverrides` (preserves `#18526` local-only bindings and credentialed workspace installs).
   3. Global primary install (`<QWEN_HOME>/extensions/<name>/`).

### Write Path, Explicit Sync, and Prune Lifecycle

- **Write order and rollback safety (PR 2)**: `qwen extensions install <source> --scope workspace` and `link --scope workspace` prepare or reuse the shared artifact first, then atomically write `<workspace>/.qwen/extensions.json` without adding a global `workspaceOverrides[ws]` record. If saving `.qwen/extensions.json` fails, the prior declaration remains intact and the unused cached artifact remains safely in `extension-versions/`. Rollback restores the previous host-local selection and skill overrides only for the installing workspace. It preserves other workspaces’ writes and skips slots removed or replaced since the install. A `--local-only` flag keeps the binding host-local in `state.json`.
- **Workspace toggle and uninstall (PR 2)**: When an extension is owned by `.qwen/extensions.json`, `enable` / `disable` updates `enabled` and `uninstall --scope workspace` removes its entry from `.qwen/extensions.json` without deleting the shared artifact.
- **Explicit sync (PR 2)**: `qwen extensions sync` requires `isTrusted === true`, runs the standard consented install flow for each `missing` entry, and verifies that the installed artifact's computed `versionKey` / `extensionId` matches the declaration.
- **Explicit prune (PR 2)**: `qwen extensions prune` remains manual and protects slots referenced by either `state.json` `workspaceOverrides` or the current workspace's `.qwen/extensions.json`. Reference-based reclamation of declaration-owned slots is retired: without a global workspace registry, prune cannot enumerate every workspace that may reference a declaration-owned slot, so it never reclaims declaration-owned slots from incomplete reference information. Reclaiming declaration-owned slots is deferred to a future design that tracks global references.
- **Live refresh and mid-turn pinning (PR 2)**: `ExtensionFileWatcher` watches `<workspace>/.qwen/extensions.json` (`followSymlinks: false`) and marks `ExtensionRefreshState` stale on changes, reusing existing turn-boundary refresh pinning.
- **Serve readback and readiness (PR 2)**: Serve reports the same effective activation as Core and tracks the workspace manifest revision separately from the store generation. It must not report a manifest edit made during reconciliation as already applied.

### Serve versioned installation follow-up

Workspace requests to `POST /extensions/install` can opt into a versioned slot. The installation targets the named trusted workspace and returns the resolved identity; existing requests without that opt-in keep their current behavior.

The operation reconciles only the target runtime directly. Periodic Serve reconciliation still observes the shared store generation and may refresh other runtimes at their normal turn boundaries.

The shared-store lease change must be verified separately for reusing a cached slot and for adding a previously uncached one. While workspace A is in a turn, neither operation in workspace B may change A's selected resources. A successful declaration-owned install must leave no host-local workspace override unless a turn lease blocks adoption (the temporary override is then kept and cleared by the next refresh), and a rejected install must preserve B's prior declaration.

## Vertical Phased Delivery Plan

1. **PR 1 — Design Docs + Manifest Module + Read-Only Selection Precedence (`packages/core`)**:
   - Add bilingual design docs, `workspace-extension-manifest.ts` (schema validation, symlink-confined read/atomic write, deterministic ID resolution), and wire read-only manifest selection, `missing`/`invalid_manifest` diagnostics, and source fingerprinting into `ExtensionManager`.
2. **PR 2 — Declaration Lifecycle, Serve Readback & Turn-Boundary Refresh (`packages/core` + `packages/cli`)**:
   - Route CLI workspace writes to `.qwen/extensions.json`, support explicit sync and diagnostics, protect declaration-owned slots from pruning, and make Serve readback and turn-boundary refresh respect the manifest.

Follow-ups: a versioned Serve install endpoint and any changes to the shared artifact write lease need separate DataAgent acceptance, covering both cached bindings and new artifact writes while another workspace is in a turn. Optional non-sensitive project setting defaults are delivered here and surfaced in the existing CLI settings list and ACP settings readback, which resolve with the same precedence (user settings, then declared defaults, then host-local workspace overrides).

## Constraints and Risks

- **Cache accumulation**: Removing global path references for declaration-owned selections means unused cached slots accumulate; `qwen extensions prune` never reclaims declaration-owned slots, so their reclamation is deferred to a future global-reference design. Cache eviction and credential retirement remain separate follow-up designs once real usage patterns are observed.
- **Relative links across machines**: A relative `link` declaration (e.g., `./tools/my-ext`) retains a portable locator; each checkout syncs its own linked directory instead of reusing another checkout's symlink. An absolute `link` path remains host-specific.
- **Malformed manifests**: Invalid JSON or unsupported schema versions emit an `invalid_manifest` diagnostic rather than crashing startup or silently changing security boundaries.

## Validation Plan and Acceptance Criteria

1. **Worktree inheritance without global registration**: Installing `foo@2.0.0` once into host `<QWEN_HOME>/extension-versions/` and placing a `.qwen/extensions.json` in a second workspace directory (with no `state.json` binding for that path) selects and activates `foo@2.0.0` over a global primary `foo@1.0.0`.
2. **No-fallback on disabled or missing**: Setting `enabled: false` or pointing `.qwen/extensions.json` at an uninstalled `versionKey` hides global `foo@1.0.0` and, for missing artifacts, reports an actionable `missing` diagnostic.
3. **Fail-closed trust and symlink confinement**: Untrusted workspaces ignore `.qwen/extensions.json`; symlinks escaping the workspace root are rejected.
4. **Source change detection**: Editing `<workspace>/.qwen/extensions.json` causes `refreshCacheIfSourcesChanged()` to reload selection state.
5. **PR 2 criteria**: Explicit `qwen extensions sync` installs missing declarations with consent and `versionKey` verification; failed declaration writes preserve prior selection; Serve readback matches Core and does not certify an unconsumed manifest revision; watcher updates take effect at turn boundaries without mutating an in-flight turn.
6. **Non-sensitive setting defaults**: A declared non-sensitive value takes precedence over a user-level value but yields to a host-local workspace override; a declared value for a `sensitive: true` key is never applied.
