# Live Voice in a project chat

[English](live-project-session.md) | [简体中文](live-project-session.zh-CN.md)

## Scope

Standalone Live does not continue the open project chat. For #20136, offer a browser call bound to that chat alongside the existing standalone option. A separate handoff history is out of scope.

## Routing

Before the first project message, Web Shell asks the user to send a message to create the chat. Opening Live Voice does not request the microphone or create a session. An existing project chat offers both modes. Only an explicit separate call starts a standalone Live conversation, including when the selected chat cannot be bound.

Web Shell captures the selected session when the user chooses a mode. The SDK sends the session ID and optional workspace ID to POST /live/current only for a bound call. Older daemons and native hosts support standalone calls only.

The daemon checks ownership and trust at startup and before dispatch. Only an open, ordinary, top-level project chat is eligible. Use its existing prompt pipeline, working directory and permission prompts. Never create a replacement session or change the target when the user navigates. Leave Live-only transcript storage and lifecycle flags untouched.

## Validation

Verify routing, permission denial, hangup, stale targets and standalone calls using [the test plan](../../.qwen/e2e-tests/live-project-session.md).
