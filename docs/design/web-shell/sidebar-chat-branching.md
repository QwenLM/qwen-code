# Branch a chat from the Web Shell sidebar

[English](sidebar-chat-branching.md) | [简体中文](sidebar-chat-branching.zh-CN.md)

## Current behavior

Web Shell can create a chat branch from a completed assistant reply or by running `/branch` in an open chat. The sidebar has no action for branching the latest history of the selected chat.

## Interaction

Add **Branch chat** to the workspace session row's more actions menu and touch action sheet. Support both open and saved sessions in the trusted primary workspace when the daemon advertises `session_branch`. Disable the action while the source is working or its branch request is pending. Hosts can control visibility with the `branch` item in `sidebar.sessionActions.items`.

The action has the semantics of `/branch` without arguments. It copies the selected session's active history, uses the daemon's automatic branch name, and runs the new chat in the primary checkout. This also applies when the source chat runs in a managed worktree.

## Session ownership and navigation

For the current chat, reuse the composer command's branch flow. For a different chat, capture its workspace and session ID from the row and resume it in the background with a temporary client attachment. Use that attachment to call the existing branch endpoint. Release the temporary source attachment after the branch request settles and the temporary child attachment after the normal session loader has taken over or the handoff is skipped or fails.

Saved Worktree sessions can report their checkout directory as the workspace. Use the primary catalog's ownership of the session to resume it in the primary workspace.

Refresh the source workspace's session catalog when a branch is published. Open the new chat if the original navigation is still current. If the user switched while the request was pending, keep their selection and let the new chat appear in the list. A published branch remains available in the list if opening it fails.

## Acceptance

- The current and saved-chat actions fork the selected chat through the same endpoint as `/branch`.
- A saved source is never opened in the UI during branching. Its fork includes the latest completed history.
- Busy and unsupported rows cannot start a request. Slow requests, double activation, navigation during branching, and failed opening preserve the correct source and release temporary attachments.
