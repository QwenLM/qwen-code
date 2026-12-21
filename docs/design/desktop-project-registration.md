# Manage sidebar projects from chat

[English](desktop-project-registration.md) | [简体中文](desktop-project-registration.zh-CN.md)

## Problem and scope

Qwen Code Desktop and Web Shell let users register projects through the sidebar. Chat should offer the same local project operations starting with the first message of a project conversation or a **No workspace** conversation. The active conversation stays open when the project list changes. This design addresses [#21700](https://github.com/QwenLM/qwen-code/issues/21700).

## Model tools

| Tool             | Arguments                                                                                      | Result                                                                                                                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_projects`  | None                                                                                           | Lists visible registered projects on the current daemon, with each project's ID, path, name, trust and removability.                                                 |
| `create_project` | `kind` (`existing`, `empty` or `git`), absolute local `path`, optional `name`; `url` for `git` | Registers an existing directory, creates an empty directory at the specified path, or clones into that path. Successful registration persists across daemon restart. |
| `rename_project` | `id` from the list and `name`                                                                  | Changes the sidebar display name. The directory stays at its original path. Persistent registrations retain the name after restart.                                  |
| `remove_project` | `id` from the list                                                                             | Removes an eligible project from the sidebar and forgets its registration. The directory and its contents stay on disk.                                              |

## Admission and approval

The local daemon offers the tools for foreground user prompts on its loopback primary listener. The prompt must belong to a connected client and use an active, trusted runtime. Ordinary project conversations and standalone conversations are eligible. Remote listeners, hosted or isolated execution, Live Voice, channels, scheduled runs, delegated work and standalone editor ACP are outside the scope.

The prompt route rejects OAuth sessions, proxy headers and external browser origins even when the underlying socket is loopback. A transparent tunnel that preserves the local authority and strips all remote provenance is indistinguishable from a direct connection.

The ACP bridge binds each operation to the current prompt and rechecks the caller before applying changes. Plan mode permits listing and blocks mutations. Creation and rename follow ordinary tool permissions. Auto Edit asks by default. Auto receives the operation targets and the Git transport and host, with credentials and the rest of the URL omitted. Removal requires one-time human approval in every mode, including Auto and YOLO. The bridge binds approval to the prompt, tool call and current project record, then consumes it on use. The calling project, primary or pinned projects and busy runtimes cannot be removed through this tool.

## Lifecycle and recovery

The daemon uses the same registration, rename and non-forced removal handlers as the sidebar. They enforce canonical path, trust, capacity, conflict and lifecycle checks. Creating a directory or cloning a repository leaves trust to the normal folder policy. Git clones use the daemon's cancellable clone job and its destination reservation and cleanup rules. Cancellation terminates the clone process tree and releases the destination reservation. Git URLs with embedded credentials are rejected.

If directory creation or cloning completes but registration fails, the tool reports the path and the incomplete registration. A later `create_project` call with `kind: existing` can register that same path. After a lost response, check `list_projects` and the supplied path before retrying.

When a write changes the visible project list, the daemon sends `workspace_registration_changed` on the originating session stream. The Web Shell refreshes the originating daemon's capabilities from the live signal. Replay and duplicate signals leave the sidebar alone. Project management does not launch sessions or change the eligibility rules for `create_sub_session`.

## Acceptance

- Create a named project from the first prompt in both chat contexts. Check the sidebar, active chat, canonical path and persistence after restart.
- Register an untrusted folder. Check that it appears immediately and uses the ordinary folder trust action before execution. List and rename it by ID.
- Remove an idle secondary project after approval. Check that its files remain and that it stays absent after restart. Decline or cancel approval in Auto and YOLO, and try stale approval, primary and busy targets.
- Verify that Plan mode permits listing, and that unsupported contexts cannot use the tools. Verify that standalone cross-workspace delegation still follows its existing restrictions.
- Cover invalid, occupied and concurrent destinations, Git cancellation and registration failure after directory creation. Verify the actual filesystem and registration state before retrying.
