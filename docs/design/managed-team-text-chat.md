# Local team text chat

[English](managed-team-text-chat.md) | [简体中文](managed-team-text-chat.zh-CN.md)

## Scope

Extend [team sessions](managed-team-sessions.md) with opt-in plain text for members who own a private session and retain OPERATOR access. No agent turns, workspace data, attachments, tools, commands or remote deployment. Other members and shared sessions remain read-only.

## Configuration

Run `QWEN_TEAM_CHAT_PORT=11434 QWEN_TEAM_CHAT_MODEL=local-model qwen serve --managed --team` with a trusted, separately operated, tool-free local service implementing `POST http://127.0.0.1:11434/v1/chat/completions`. Substitute its port and model. No key is accepted. Omit both settings to disable. The service receives conversation text: use a dedicated endpoint on a trusted machine, not a proxy that forwards data elsewhere. Cancellation cannot retract data already sent or guarantee the service stops computing.

## Decisions

The gateway signs context and commit requests as the authenticated member. Java checks exact scope, ownership, active private state and grant at both boundaries. Do not hold a transaction across inference. Save a successful pair atomically. The isolated Node client only sends bounded text and the fixed model to loopback, without invoking the Harness or inheriting provider credentials. The browser cannot set an endpoint or model. Cancel pending work on disconnect, sign-out and grant loss. Grant loss during an in-flight chat reports `session_not_chattable` instead of invalidating the member login, so the session becomes read-only; an unexpected `401` from the signed Java control plane is reported as a generic chat failure rather than member sign-out. Do not report successful cancellation after commit starts; if cancellation reaches a commit already in progress, wait for that commit to settle before reporting the conflict. Record outcomes, not prompts, in the existing audit buffer.

Java returns `canChat` in the session list and after each change to sharing. The gateway removes it unless chat is enabled and the caller is a member. Closed or shared sessions return 409 instead of 404; the gateway exposes only the `session_not_chattable` code so the browser refreshes the transcript and switches the open session to read-only, while ordinary conflicts remain retryable. If cancellation returns 404 or 409, keep the draft and block sending until the latest transcript loads successfully. Failed or ambiguous chat requests reconcile against the latest transcript and clear the draft only once the turn is confirmed committed.

## Acceptance

Exercise opt-out, member and reader, sharing, cancellation, concurrent submissions, revocation, tool output refusal, history and restart. Inspect outbound fields with a local test endpoint and no external provider. Check both the Java persistence layer and the browser.

After the owner stops sharing an active session, the composer should appear on the next open. Closed sessions should stay readable without a composer. A session shared while open should become read-only after the next send attempt. A cancellation conflict must wait for an in-progress commit to settle. After a cancellation conflict or a lost send or cancel response, keep the draft editable and offer refresh until the latest transcript loads successfully, even after reopening the session. Clear only an unchanged draft whose exchange appears in the transcript.
