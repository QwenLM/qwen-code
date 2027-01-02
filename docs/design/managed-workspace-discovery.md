# Managed workspace discovery

[English](managed-workspace-discovery.md) | [简体中文](managed-workspace-discovery.zh-CN.md)

## Scope

Session skills, usage and imported instructions cannot describe the current directory. Show discovered skills and context in ManagedWorkspaceDetails only. Do not change Local, Git or extension controls.

## Contract and trust

POST `/api/agent/web-shell/v1/workspaces/discovery/query` takes only `workspaceId` and `cwdRelative`. WorkspaceFileController and WorkspaceFileStore reuse file access checks before and after the operation, root identity, concurrency limits and the LOCAL files probe. No session, daemon, Worker, external storage or SSH fallback. Return only optional counts `discoveredSkills`, `contextFiles`, `rules` with no-store. Omit incomplete, unavailable or failed metrics independently; zero means complete. Never send names, paths or content to the browser.

## Discovery

Within the selected directory, the bounded files operation skips symlinks and private paths. Read only provider `skills/*/SKILL.md` manifests in provider priority order, validating with the core manifest parser (not the import compatibility filter), skipping the core loader's `.backup-<pid>-<ts>` and `.installing-<pid>-<ts>` install artifacts, and counting each valid name once. Discovery implies neither enablement, compatibility nor executability. Count regular `QWEN.md` and `AGENTS.md` in the directory, plus `.qwen/QWEN.local.md` where the directory is a project root (`.git`) and Markdown rule files recursively under `.qwen/rules`. Each metric has a 2 s budget and at most 4096 entries. Limit rule depth to 32 and each manifest to the ordinary 24 KiB read limit. Counts describe those default names inside the selected directory shown on the card, not the workspace storage root; a configured `context.fileName` is not visible to the scan. A scan observes live files, not an atomic snapshot.

## Acceptance

Test invalid and shadowed skills, nested rules, links, budgets and complete empty scans. Verify actor and directory isolation, rejection of session selectors, closed response projection, OpenAPI and surface parity. Test the independent Managed UI with missing fields, cancellation and zero; never substitute session data.
