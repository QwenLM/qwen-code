# Inbox: Controlled Workspace Installation and Rollback of SKILL.md Drafts (#22553)

[English](inbox-skill-controlled-install.md) | [简体中文](inbox-skill-controlled-install.zh-CN.md)

## Problem and scope

`docs/design/inbox-skill-draft.md` derives read-only `SKILL.md` previews and downloads from active workspace experience entries, leaving operators to copy files into `.qwen/skills/` and delete them manually. This slice closes the loop with explicit, auditable, reversible installation and rollback of managed Inbox skills in the local workspace:

- Server-authoritative rendering, sensitive-text blocking, and SHA-256 fingerprinting.
- Explicit operator confirmation to install into `<workspaceCwd>/.qwen/skills/<managed-slug>/SKILL.md` with a managed manifest (`.inbox-managed.json`).
- Live status inspection (installed, outdated, drift, blocked, orphaned/inactive) and one-click safe uninstall/rollback without touching unmanaged user skills.

Out of scope: silent or automatic installation, installing into SSH or internal/untrusted workspaces, changing permission grants, or deleting installed skills automatically when learning is disabled or workspace trust is revoked.

## Design

### 1. Server-authoritative rendering and safety blocking

`packages/serve/src/inbox/skill-draft-service.ts` is the sole authority for installable `SKILL.md` content. The install API never accepts caller-supplied Markdown or paths — only `{ workspaceId, experienceId, confirmed: true, expectedFingerprint? }`.

- Deterministic managed slug: `inbox-<event-slug>-<sha256(experienceId)[0..11]>`, validated against `/^inbox-[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{12}$/` (length `<= 64`). Raw experience IDs never enter filesystem paths.
- The first install fixes the directory name. Preview and update reuse the newest verified manifest for the same workspace and experience, even if the event kinds change. Older duplicate installations remain visible for individual rollback.
- Frontmatter contains only `name` and `description` derived from `eventKinds`/`prSignals`. It never emits `allowedTools`, `hooks`, `mcp`, `model`, or `paths`, and never interpolates free-form text into YAML frontmatter.
- Sensitive blocking is fail-closed across both raw text and format-stripped/normalized text (preventing zero-width bypasses):
  - Any `evidenceEpisodeIds` substring in `title` or `guidance` → blocked (`evidence_id`).
  - PEM private keys, `Authorization`/`Cookie`/`X-API-Key`/`X-Auth-Token` headers, `Bearer`/`Basic`/`QQBot` tokens, URL userinfo credentials, Slack webhooks, query secret parameters, common provider token prefixes (`ghp_`, `github_pat_`, `glpat-`, `npm_`, `AKIA`/`ASIA`, `AIza`, `sk-`, `xox*`, JWTs), and secret env/key assignments → blocked (`sensitive_text`).
  - Control characters or invalid rendered frontmatter → blocked (`invalid_content`).
- Fingerprint: lowercase 64-hex SHA-256 of rendered `SKILL.md`. If `expectedFingerprint` is supplied and differs from the freshly recomputed digest, install fails closed with `409` (`fingerprint_mismatch`).

### 2. Workspace boundary, filesystem hardening, and drift-safe rollback

- **Workspace eligibility**: every read, install, and uninstall rechecks live settings authorization (`workspaceIds`) and local runtime state (`trusted`, `!generationGuard?.closed`, non-internal, non-SSH). Unauthorized, untrusted, closed, SSH, or internal workspaces return `403` without touching disk or leaking state, and never fall back to the primary runtime.
- **No-follow traversal and atomic writes**:
  - `.qwen`, `.qwen/skills`, and `<managed-slug>` are verified segment-by-segment with `lstatSync` (no symlinks) and `realpathSync` containment inside `realpathSync(workspaceCwd)`.
  - Reads use `openSyncNoFollow(..., { nonBlocking: true })` with `fstatSync` regular-file and size-cap checks.
  - Writes use `atomicWriteFileSync(..., { mode: 0o644, noFollow: true, assertCanCommit })` where `assertCanCommit` re-verifies parent containment and non-symlink target before rename.
- **Managed manifest (`.inbox-managed.json`)**: stores `{ schemaVersion: 1, managedBy: 'qwen-inbox-learning', workspaceId, experienceId, slug, contentSha256, installedAt }`.
- **Never overwrite unmanaged skills**: if `<managed-slug>` already exists without a matching valid manifest for the same `workspaceId` and `experienceId`, or contains extra unmanaged entries, or its on-disk `SKILL.md` was externally modified, install fails closed with `409`.
- **Safe uninstall / rollback**:
  - Never uses recursive directory removal (`rm -rf`). Unlinks only verified regular `SKILL.md` first, then `.inbox-managed.json`, then removes the empty directory with `rmdirSync`. Deleting `SKILL.md` before the manifest guarantees a partial failure never orphans an unrecognizable directory.
  - If `<managed-slug>` is missing a valid manifest (`not_inbox_managed`) or contains extra files/subdirectories/symlinks (`unexpected_files` / `symlink_rejected`), uninstall always fails closed with `409` even when `force: true`.
  - External edits or removal require explicit force confirmation. A normal uninstall returns `409 skill_drifted` on drift. If supplied, `expectedContentSha256` must match the manifest.
  - Force rollback requires both `expectedContentSha256` and `expectedActualSha256`. The latter records the reviewed on-disk digest, or `null` for a missing file. A changed file or a change in existence returns `409 skill_drifted` before deletion. Files over 32 KiB have no verified digest and require manual handling.
  - Disabling learning blocks new installs (`409` `learning_disabled`) but keeps listing and explicit uninstall available for authorized local workspaces so operators can roll back previously installed managed skills. Revoking workspace authorization returns `403` and does not silently delete user files.
  - After install/uninstall, workspace skill status caches are invalidated and runtime coordinator skill reconciliation is triggered when supported.

### 3. HTTP API and route ownership

All routes are **process-global control-plane routes** mounted under `/daemon/inbox/agent/learning/skills` by `createDaemonInboxLearning` with `Cache-Control: no-store`, `strictGate`, and primary daemon Bearer token enforcement:

- `GET /daemon/inbox/agent/learning/skills?workspaceId=<id>` → `200 { workspaceId, learningEnabled, items, drafts }`
  - `items`: installed managed skills in the workspace with `driftStatus` (`clean` | `modified` | `missing_skill` | `extra_files`) and `sourceStatus` (`in_sync` | `outdated` | `blocked` | `inactive` | `orphaned`).
  - `drafts`: server-rendered eligibility/fingerprint summaries for active experiences (blocked entries omit `fingerprint` and `content`).
- `POST /daemon/inbox/agent/learning/skills/install` (`{ workspaceId, experienceId, confirmed: true, expectedFingerprint? }`) → `200 { installed: true, skill }`
- `POST /daemon/inbox/agent/learning/skills/uninstall` accepts `{ workspaceId, slug, confirmed: true, expectedContentSha256? }` or `{ workspaceId, slug, confirmed: true, force: true, expectedContentSha256, expectedActualSha256 }` and returns `200 { uninstalled: true, slug, workspaceId }`.

### 4. SDK and Web Shell

- SDK (`packages/sdk-typescript/src/daemon/inbox-learning-skills.ts`, `inbox-learning.ts`, `inbox-learning-requests.ts`, `index.ts`): adds `listInboxSkills`, `installInboxSkill`, and `uninstallInboxSkill` on `DaemonInboxLearningClient` with strict request and response validation.
- Web Shell (`InboxSkillInstallControl.tsx`, mounted minimally in `InboxLearningPanel.tsx`):
  - Preview, download and confirmation use the same server draft. Confirmation expands the preview and submits its fingerprint. A refresh invalidates pending confirmations. Older daemons returning `404` retain the local read-only preview and download.
  - Adds two-step confirmation for install, reinstall update, safe uninstall, and explicit force uninstall on modified drift, with keyboard focus restoration, `role="status"`/`role="alert"` announcements, overflow-safe wrapping, and 6-locale translations (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`, `ja`).
  - Surfaces previously installed managed skills whose source experience is inactive/deleted or when learning is disabled so operators can still roll them back cleanly.

## Acceptance criteria

- A retry after a fingerprint conflict shows the revised text. Changing the first event kind and updating leaves one installation. Restoring a missing file or editing it again before force rollback preserves the new content.
- Serve unit & HTTP tests cover server-authoritative rendering, sensitive/evidence/zero-width blocking, client payload tampering rejection, symlink escape refusal at every path segment, unmanaged collision refusal, drift-protected uninstall, extra-file refusal, SSH/untrusted/internal/unauthorized workspace `403`, learning-disabled install `409` vs uninstall `200`, and `no-store` + `strictGate` + primary token enforcement.
- SDK tests verify request/response validators and `DaemonClient.inboxLearning` wiring.
- Web Shell tests verify install/reinstall/uninstall two-step flows, drift warning and force-uninstall guard, extra-files block, 404 graceful degradation, focus restoration, and 6-locale i18n parity.
- Real local filesystem + HTTP verification exercises preview → install → inspect → external modification drift block → clean rollback with zero leftover files.
