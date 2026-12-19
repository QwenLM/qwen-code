# Web Shell model selection scope and turn boundary

[English](model-switch-scope.md) | [简体中文](model-switch-scope.zh-CN.md)

## Problem and scope

The ordinary picker omits the persistence flag. HTTP therefore changes the default. The model FIFO does not serialize against prompt dispatch. This design covers existing Daemon sessions in the main composer and split panes, not creation, favorites, history, one-turn overrides or automatic failover. Managed retains its own capability gates.

## Design

- `acpAgent.ts` reports the writable User/Workspace scope from session settings. `Session.ts` checks the selected scope again before writing. Standalone sessions do not offer a default. Subscription definitions can still be saved; the default is separate from the existing `session_model` restore record.
- `ChatEditor.tsx` shares a one-selection opt-in between popover and sheet. `actions.ts` passes `persistDefault: false` through `DaemonClient.setSessionModel` unless explicitly opted in. The `/model <name>` command uses the same session-scoped request. Without boundary support, hide default writes and block busy selection. Legacy HTTP and native ACP omissions keep their existing meanings.
- `session-control-plane.ts` owns one replaceable intent per live session. Opt-in requests during a turn return pending, never a model confirmation. Cancellation matches the intent ID and never cancels a prompt. At settlement the bridge starts the switch through the model FIFO and fences the next dispatch. Once applying, cancellation is unavailable. Context and ordered events carry pending state across reload and reconnect without browser replay. Closing the live session discards unsent intent; this is not a durable job queue.
- Only confirmed selectors update the active model. Batch and retry callers can keep the SDK's existing false flag; they must verify the requested route before proceeding. Creation policy is independent.

## Validation and limits

Check omitted and false wire forms, both scopes, stale cancellation, replacement, a queued successor, failure, reconnect and session ownership. Compare desktop and mobile against an isolated daemon and check Managed capability gating. A failed switch is not a prompt retry. ACP timeout is not cancellation; late updates can reconcile state. No open protocol decisions.
