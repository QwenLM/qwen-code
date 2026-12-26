# Web Shell model selection scope and turn boundary

[English](model-switch-scope.md) | [简体中文](model-switch-scope.zh-CN.md)

## Problem and scope

The ordinary picker omits the persistence flag. HTTP therefore changes the default for unrelated sessions. The model FIFO also does not serialize against prompt dispatch. This design covers existing Daemon sessions in the main composer and split panes, not default-model settings (handled in Settings via new-session and agent defaults), favorites, history, one-turn overrides or automatic failover. Managed retains its own capability gates.

## Design

- Ordinary model picks, `/model <name>` and session subscription activation always pass `persistDefault: false` and `atTurnBoundary: true` through `DaemonClient.setSessionModel`. The active session keeps its selection across reload through the existing `session_model` restore record without modifying User or Workspace default settings. Legacy HTTP and native ACP omissions keep their existing meanings.
- In idle state the picker and composer add zero extra UI. Default model changes live in Settings rather than a pre-pick checkbox inside the high-frequency switcher.
- `session-control-plane.ts` and `model-turn-boundary.ts` own one replaceable intent per live session. Requests with `modelAtTurnBoundary: true` during a turn return pending, never a model confirmation. Cancellation matches the intent ID and never cancels a prompt. At settlement the bridge starts the switch through the model FIFO and fences the next dispatch. Once applying, cancellation is unavailable. Context and ordered events carry pending state across reload and reconnect without browser replay. Closing the live session discards unsent intent; this is not a durable job queue.
- While busy with boundary support, the composer adds no standalone bar above the input: the model trigger button shows a subtle inline indicator (`→ target` on desktop, compact dot on icon-only mobile, plus full `aria-label`/tooltip), and opening the picker renders a single compact top row showing either `Switch after this turn` or `Next turn: <model>` with an explicit `Cancel switch` action. Without boundary support, busy model rows stay disabled and no boundary hint is rendered.
- Only confirmed selectors update the active model. Batch and retry callers can keep the SDK's existing false flag; they must verify the requested route before proceeding. Creation policy is independent.

## Validation and limits

Check omitted and false wire forms, stale cancellation, replacement, a queued successor, failure, reconnect, session ownership, and zero idle footprint. Compare desktop and mobile against an isolated daemon and check Managed capability gating. A failed switch is not a prompt retry. ACP timeout is not cancellation; late updates can reconcile state. No open protocol decisions.
