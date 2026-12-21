# Desktop projects from chat

[English](desktop-project-from-chat.md) | [简体中文](desktop-project-from-chat.zh-CN.md)

## Goal

In [#21700](https://github.com/QwenLM/qwen-code/issues/21700), the first message in a Desktop chat, including an unbound Conversation, can propose either a new empty local project or registration of an existing folder. Registration is persistent and does not change the current chat or grant folder trust.

## Design

- Install a session tool before the first provider request, including in the provisional Conversation registry. Limit it to the Desktop launcher’s authenticated local daemon and trusted ACP child. The daemon must also recognize the active foreground prompt and the local prompting client before it will present or act on a proposal.
- Resolve the target in the daemon before showing the confirmation: use the canonical directory for an existing folder and the canonical parent plus a new leaf for creation. A name without a path uses the Desktop user’s home directory. Do not guess which existing folder a name refers to. The approval shows the operation and full target as plain text.
- Require explicit one-time approval bound to an independently authenticated originator proof (`X-Qwen-Client-Proof`, bound at session client registration and never emitted on SSE events). Block registration in Plan mode and cancel pending approvals immediately if the originating client detaches or switches to Plan. The daemon commits only the proposal it showed, never a path from a permission vote. Recheck the target before registering; create only a single previously nonexistent directory and do not overwrite anything; on mid-commit registration failure, remove the empty newly created folder (non-recursively) or report the residual path if files appeared. The tool cannot write the workspace registry on its own.
- Use the existing persistent registration and trust policies. Refresh the sidebar inventory after success without switching or binding the chat. Opening an untrusted folder still uses the existing trust prompt.

## Verification

Capture the first provider request for a project chat and an unbound Conversation. Verify approval, denial, cancellation and the absence of writes before approval, including in YOLO mode. Exercise both operations, remote/background rejection, name and symlink edge cases, sidebar refresh, unchanged session identity and persistent registration after restart. Verify the separate trust prompt in the Desktop UI.
