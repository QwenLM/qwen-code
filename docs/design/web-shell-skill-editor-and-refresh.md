# Web Shell Inline Skill Creation, Multi-File Editor, and Source Refresh

[English](./web-shell-skill-editor-and-refresh.md) | [简体中文](./web-shell-skill-editor-and-refresh.zh-CN.md)

## Status

Implemented on branch `feat/multica-3-skills-inline-editor-refresh`.

## Motivation

Web Shell previously supported listing, enabling/disabling, uploading (GitHub URL / local folder / ZIP), and deleting Skills, but users still had to leave Web Shell to create a new Skill from scratch, inspect or edit `SKILL.md` and supporting files (`scripts/`, `references/`, etc.), or pull upstream updates for GitHub-installed Skills.

This design adds:

1. Workspace-scoped and singular-global daemon APIs for Skill file browsing, safe inline editing/deletion, creating a new Skill from a starter template, and refreshing GitHub-installed Skills from their recorded source.
2. Typed SDK client support (`DaemonSkillFilesClient`) exposed on `DaemonClient` and `WorkspaceDaemonClient`, gated behind the `workspace_skill_files` capability.
3. Inline multi-file tree browser/editor, a Create Skill dialog, and a Refresh Source dialog inside Web Shell's Skills manager, without adding persistent clutter to the Skills list grid.

## Architecture & Route Ownership

All endpoints sit under the existing lazy-mounted Skill config route groups and are gated behind the `workspace_skill_files` capability (`workspaceRuntimeAvailable === true`, suppressed in execution sandbox, `NO_MANAGED_EQUIVALENT` in capability parity).

| Route                                                            | Ownership                                | Scope / Access                        | Notes                                                                                                                                    |
| ---------------------------------------------------------------- | ---------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /workspace/config/skills/:name/files`                       | `legacy-primary`                         | Read-only file tree + recorded source | Respects primary workspace trust; optional `?level=` disambiguates duplicate names; `Cache-Control: no-store`.                           |
| `GET /workspace/config/skills/:name/file`                        | `legacy-primary`                         | Read-only UTF-8 file content          | Query `?path=&level=`; rejects binary (`415`) and `>1 MiB` (`413`) files.                                                                |
| `POST /workspace/config/skills/create`                           | `legacy-primary` (singular global owner) | `scope: 'global'` only                | Rejects `scope: 'workspace'` (`400 workspace_scope_requires_qualified_workspace`); strict mutation gate + path mutex + generation guard. |
| `PUT /workspace/config/skills/:name/file`                        | `legacy-primary` (singular global owner) | `scope: 'global'` only                | Writes or creates a file in a writable user-level Skill; validates `SKILL.md` frontmatter and reconciles runtimes.                       |
| `DELETE /workspace/config/skills/:name/file`                     | `legacy-primary` (singular global owner) | `scope: 'global'` only                | Deletes a companion file (`?scope=global&path=...`), refuses `SKILL.md`, prunes empty parent directories.                                |
| `POST /workspace/config/skills/:name/refresh-source`             | `legacy-primary` (singular global owner) | `scope: 'global'` only                | Re-downloads from recorded `.qwen-skill-source.json` using primary env token and returns file-level diff summary.                        |
| `GET /workspaces/:workspace/config/skills/:name/files`           | `selected-runtime`                       | Read-only file tree + recorded source | Resolved via `resolveWorkspaceRuntimeFromParam`; never falls back to primary runtime.                                                    |
| `GET /workspaces/:workspace/config/skills/:name/file`            | `selected-runtime`                       | Read-only UTF-8 file content          | Resolved via `resolveWorkspaceRuntimeFromParam`; respects selected runtime trust.                                                        |
| `POST /workspaces/:workspace/config/skills/create`               | `selected-runtime`                       | `scope: 'workspace'` only             | Rejects `scope: 'global'` (`400 global_scope_requires_singular_owner`); trusted runtime + coordinator + generation guard + path mutex.   |
| `PUT /workspaces/:workspace/config/skills/:name/file`            | `selected-runtime`                       | `scope: 'workspace'` only             | Trusted runtime + coordinator + generation guard + path mutex.                                                                           |
| `DELETE /workspaces/:workspace/config/skills/:name/file`         | `selected-runtime`                       | `scope: 'workspace'` only             | Trusted runtime + coordinator + generation guard + path mutex.                                                                           |
| `POST /workspaces/:workspace/config/skills/:name/refresh-source` | `selected-runtime`                       | `scope: 'workspace'` only             | Uses the selected runtime's `workspaceService.installWorkspaceSkill` (and its own `skillInstallEnv`).                                    |

### Failure Semantics for Selected-Runtime Routes

Workspace-qualified routes delegate lookup to `resolveWorkspaceRuntimeFromParam`; write routes additionally require `requireTrustedWorkspaceRuntime`:

- Unknown or malformed `:workspace` selector: `400` (`workspace_mismatch`).
- Bootstrapping, draining, or removed workspace entry: declared runtime-unavailable error (`409` / `503`), never falling back to the primary runtime.
- Untrusted workspace:
  - Read routes (`GET .../files`, `GET .../file`) evaluate the untrusted safe-mode catalog only (bundled Skills only; project Skills stay hidden).
  - Write routes (`POST .../create`, `PUT .../file`, `DELETE .../file`, `POST .../refresh-source`) fail closed with `403 untrusted_workspace`.

## Security & Validation Boundaries

1. **Read-only enforcement for bundled and extension Skills**:
   - `bundled` and `extension` Skills are always marked `writable: false` and can be inspected read-only.
   - Any write, file deletion, or source refresh targeting a `bundled` or `extension` Skill is rejected with `403 skill_read_only`.
   - User/project Skills whose directory or manifest is a symlink or lies outside `SkillManager.getSkillsBaseDirs(level)` are also downgraded to `writable: false` and rejected with `403 unsafe_skill_path` on mutation.
2. **Path traversal & symlink escape prevention**:
   - Relative paths reject empty strings, control characters, backslashes, leading `/`, Windows drive prefixes, `.` / `..` segments, depth `> 16`, length `> 512`, and reserved names (`.git`, `__MACOSX`, `.DS_Store`, `._*`, `.qwen-edit-*`, `.qwen-skill-source.json`).
   - Every path segment is checked with `lstat` (rejecting symlinks and non-directory parents), and `realpath` containment against the resolved Skill root is verified on reads, writes, directory creation, and deletes.
   - Linux deletes relative to an open directory handle. On macOS, a short-lived child uses a private working directory and checks the file identity before removing a single entry. If the runtime cannot do this, deletion fails. Creation rollback checks the identities of the staged manifest and directory and removes only those entries.
   - Directory walks skip symlinks and special files.
3. **Size, count, and binary limits**:
   - Inline editor file limit: `1 MiB` per file (`413 skill_file_too_large`).
   - Total editable Skill directory size limit: `16 MiB` (`413 skill_package_too_large`).
   - Maximum file count per editable Skill tree: `4096` (`400 skill_too_many_files`), aligned with the archive installer limit.
   - NUL-byte and invalid UTF-8 detection rejects binary reads/writes with `415 skill_file_binary`.
4. **Manifest frontmatter integrity**:
   - Writing `SKILL.md` validates content with `SkillManager.parseSkillContent` and requires `parsed.name === skill.name` (`400 invalid_skill_manifest` / `400 skill_name_mismatch`).
   - Deleting `SKILL.md` is rejected with `400 cannot_delete_skill_manifest`.
   - File writes use a sibling temporary file + `fs.rename` so partial writes cannot corrupt an existing file.
5. **Creation conflict checks**:
   - Creating a Skill validates ASCII names (`validateWorkspaceSkillName` + artifact-name rejection), requires a non-empty description (serialized safely with `JSON.stringify` as a YAML double-quoted scalar), validates the generated `SKILL.md` with `SkillManager.parseSkillContent`, rejects case-insensitive name collisions with `409 skill_already_exists`, and publishes atomically via staging directory rename.

## Source Metadata & Refresh Flow

- When `installWorkspaceSkill` installs a Skill with `source.type === 'github'`, any externally supplied `.qwen-skill-source.json` inside staging is removed and replaced with daemon-authored metadata:
  ```json
  {
    "type": "github",
    "url": "https://github.com/owner/repo/blob/main/skills/my-skill/SKILL.md",
    "installedAt": "2026-12-22T00:00:00.000Z",
    "refreshedAt": "2026-12-22T01:00:00.000Z"
  }
  ```
- Re-installing or refreshing the same canonical GitHub URL preserves `installedAt` and updates `refreshedAt`.
- `.qwen-skill-source.json` is excluded from the editable file tree and protected from user file API reads/writes/deletes; it is surfaced as structured `source` metadata in `GET .../files`.
- `refreshWorkspaceSkillFromSource` validates the stored URL with `resolveGitHubSkill`, hashes all current files (SHA-256), delegates to the atomic `installWorkspaceSkill` pipeline (preserving rollback/recovery semantics if download or validation fails), hashes the updated files, and returns `{ added, updated, removed, unchanged }`.

## SDK Design

- `packages/sdk-typescript/src/daemon/skill-files-types.ts` defines wire request/response types (re-exported from `types.ts`, `daemon/index.ts`, and `src/index.ts`).
- `packages/sdk-typescript/src/daemon/skill-files.ts` provides `createDaemonSkillFilesClient` returning `DaemonSkillFilesClient` (`listFiles`, `readFile`, `create`, `writeFile`, `deleteFile`, `refreshFromSource`).
- Both `DaemonClient.workspaceConfigSkillFiles()` (bound to `/workspace/config/skills`) and `WorkspaceDaemonClient.workspaceConfigSkillFiles()` (bound to `/workspaces/:workspace/config/skills`) expose this client cleanly without bloating `DaemonClient.ts`.

## Web Shell UI Design

- **List page (`SkillsManagerPage.tsx`)**: Adds only a single compact `New skill` button next to `Upload skill` when `workspace_skill_manage` and `workspace_skill_files` are both advertised; Skill cards remain unchanged.
- **Create Skill dialog (`SkillCreateDialog.tsx`)**: Built on shared `Dialog`, `Select`, `Input`, `Textarea`, `Button`, `Alert`, and `Spinner` primitives (preserving `useWebShellPortalRoot()` and `React.forwardRef`). Creates the Skill, refreshes config, and opens its detail page.
- **Detail page multi-file editor (`SkillFilesEditor.tsx` + `SkillFileTree.tsx`)**:
  - Nested file tree (`SKILL.md` pinned first, collapsible folders, dirty indicator dot, delete icon for companion files when writable).
  - Monospace text editor with `Save` (`Cmd/Ctrl+S`), `Discard`, `New file`, `Delete file` (with `AlertDialog` confirmation), inline frontmatter/save error banner, read-only badge and disabled editing for read-only Skills, and friendly notices for binary or `>1 MiB` files.
  - New-file creation uses create-only (`createOnly`) writes: a concurrently created path returns a conflict, refreshes the file tree, and is never overwritten with empty content.
  - Unsaved-changes guard on file switch, new-file creation, navigating back/closing the Skills page (`AlertDialog`), app-level sidebar navigation (including re-clicking the Plugins entry to reset the embedded manager), command-palette actions, workspace-menu management targets, new/standalone session creation and switching, full-page views and split view, browser history Back/Forward (`popstate`) navigation, and browser `beforeunload`. The guard defers navigation state resets until the user confirms discarding; keeping edits leaves the draft and embedded detail intact.
  - For browser Back and Forward, return to the original entry before prompting. Replay the signed history offset only after confirmation. Use the browser entry index when available and record positions on Web Shell entries for older browsers.
  - When a session move completes, check that the editor and draft revision still match the discard confirmation before following the moved session.
- **Refresh Source dialog (`SkillRefreshDialog.tsx`)**: Action button is shown in the detail header only when the Skill is writable and has recorded GitHub `source` metadata. Displays the URL, last-updated time, an unsaved-edits warning when dirty, and a structured added/updated/removed/unchanged summary after refresh. Tool approval temporarily hides the dialog. If the request is still pending on return, reopen the dialog before allowing further edits.
- **Localization**: All new strings are localized across all 6 Web Shell languages (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`, `ja`).

## Acceptance Criteria

1. Bundled and extension Skills can be browsed in the file tree and read, but every mutation endpoint returns `403 skill_read_only`.
2. Symlink escapes, `..` traversal, absolute paths, `.qwen-skill-source.json` edits, `SKILL.md` deletion, invalid `SKILL.md` frontmatter, name mismatches, and oversized files/packages are rejected server-side.
3. Workspace-qualified routes strictly isolate to the resolved runtime and fail closed on unknown, untrusted, bootstrapping, draining, or removed workspaces.
4. Creating a Skill writes a valid `SKILL.md` template, rejects collisions with `409`, and navigates into the new Skill's editor.
5. Installing from GitHub records `.qwen-skill-source.json`; refreshing from source updates files atomically and returns an accurate `added`/`updated`/`removed`/`unchanged` summary while preserving existing files on failure.
6. Unsaved edits trigger confirmation dialogs when switching files or leaving the detail view.
