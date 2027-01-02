# D1 / P4a: Same-instance Managed sends

[English](managed-send-binding.md) | [简体中文](managed-send-binding.zh-CN.md)

## Problem and scope

DW1 accepts `managed:<workspaceId>` on `POST /session/:id/sub-sessions`. Neither general nor linked send support proves that the daemon has a Managed bridge. A browser can change daemons while retaining its original provider. This slice covers negotiation and existing manual sends only, not target selection, navigation, Java or ACP changes.

## Contract

- Serve: `run-qwen-serve.ts` generates a public, per-start `managedSubSessionBinding` only for the available coordinator shared by launchers. `server.ts` feeds conditional feature discovery and publishes the same identifier through `/managed/boot` and `/capabilities`. Bootstrap without a bridge, plain, team and managed-only deployments omit it. This identifier correlates instances; it is not authority.
- SDK: `DaemonClient.ts` checks `session_sub_session_send_managed` live before each Managed send, including follow-ups. Reject a linked combination, missing capability or mismatched expected binding before POST. Direct callers can omit the binding. The live owner route rejects stale supplied bindings; existing trust, target and approval checks still apply.
- Web Shell: only the validated dual-mode boot binds its provider by object identity. The existing `/send` path requires matching capability, SDK and binding, reserves the selector before local lookup and skips local catalog updates. Neither URLs nor provider labels establish identity. Embedded `ChatPane` composers do not share the main composer's caller session or binding context, so they refuse Managed `/send` selectors and retain the draft rather than delegating under the wrong session or falling back to the model. Workspace-locked daemons refuse Managed sends just like linked sends. Tagged or host-hidden Managed `/send` drafts are refused before tag prefixing or hidden-command forwarding can send them to the model, and local argument completion never replaces a typed `managed:` target.

## Acceptance and risks

Test the live HTTP pair, old snapshots, changed instances, provider copies, absent credentials and disabled modes. Malformed Managed selectors fail before dispatch (HTTP 400 for direct requests); stale bindings return 409. On legacy daemons keep reserved drafts, including malformed options, without intercepting ordinary message text. Preserve Local and linked behavior. Restart invalidates old bindings until reload. No open protocol questions.
