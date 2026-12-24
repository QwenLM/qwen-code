# Desktop projects from chat

[English](desktop-project-from-chat.md) | [简体中文](desktop-project-from-chat.zh-CN.md)

## Goal

In [#21700](https://github.com/QwenLM/qwen-code/issues/21700), the first message in a Desktop chat, including an unbound Conversation, can propose creating a new empty local project or registering an existing folder. Registration is persistent and does not change the current chat or grant folder trust.

## Design

- Install the `create_project` session tool (`kind`: `empty` or `existing`, `path`, optional `name`) before the first provider request, including in the provisional Conversation registry. Limit this first slice to the Desktop launcher’s authenticated local loopback daemon (`QWEN_CODE_DESKTOP=1`) and trusted ACP child; local Web Shell and additional project operations (`list_projects`, `rename_project`, `remove_project`, Git clone) layer on top in follow-up work. The daemon must recognize the active foreground prompt and the local prompting client before it will present or act on a proposal.
- Resolve the target in the daemon before showing the confirmation: use the canonical directory for `existing` and the canonical parent plus a new leaf for `empty`. A bare name without a path on `empty` uses the Desktop user’s home directory; do not guess which existing folder a bare name refers to. Validate any optional sidebar display `name` before confirmation and show the operation and full target as plain text.
- Require explicit one-time approval enforced under the `designated` originator-only policy on the authenticated local Desktop listener, including in YOLO and Auto Edit modes. Block registration in Plan mode and cancel pending approvals immediately if the originating client detaches or switches to Plan. The daemon commits only the proposal it showed, never a path from a permission vote. Recheck directory identity before registering; create only a single previously nonexistent directory and do not overwrite anything; on mid-commit registration failure, remove the empty newly created folder non-recursively or report the residual path if files appeared. The tool cannot write the workspace registry on its own.
- Use the existing persistent registration and trust policies. On success, emit the `workspace_registration_changed` session event so the originating client refreshes its sidebar capabilities without switching or binding the chat. Opening an untrusted folder still uses the existing trust prompt.

## Verification

Capture the first provider request for a project chat and an unbound Conversation. Verify approval, denial, cancellation and the absence of writes before approval, including in YOLO mode. Exercise both `empty` and `existing` kinds (with optional `name`), remote/background rejection, path and symlink edge cases, `workspace_registration_changed` sidebar refresh, unchanged session identity and persistent registration after restart. Verify the separate trust prompt in the Desktop UI.
