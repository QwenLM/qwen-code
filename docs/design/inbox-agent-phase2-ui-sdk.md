# Inbox Agent Phase 2: TypeScript SDK and Web Shell Learning & Management Workbench (S12-UI/SDK)

[English](inbox-agent-phase2-ui-sdk.md) | [简体中文](inbox-agent-phase2-ui-sdk.zh-CN.md)

2026-12-23 · Aligned with the Inbox Agent Phase 2 HTTP & configuration contract. This document describes the Phase 2 TypeScript SDK surface (`packages/sdk-typescript`) and the in-place Web Shell Learning & Management workbench (`packages/web-shell`).

## Problem and scope

The Inbox Agent Phase 2 contract defines 13 daemon HTTP endpoints under `/daemon/inbox/agent/learning/*` and `/daemon/inbox/agent/manage*`, plus an optional `learning` block inside `serve.inboxAgent`. This slice implements the strongly typed, strictly validated SDK client and the Web Shell UI without modifying `packages/cli`, `packages/serve`, `packages/settings`, or `packages/acp-bridge`, and without adding a new top-level Web Shell navigation entry.

## TypeScript SDK design

### Module decomposition and `DaemonClient.ts` ratchet budget

`packages/sdk-typescript/src/daemon/DaemonClient.ts` is already well above the 5,000-line ceiling enforced by `scripts/ts-file-size-ratchet.mjs` (+30 net-line budget). All 13 Phase 2 methods therefore live in two focused sibling modules:

- `packages/sdk-typescript/src/daemon/inbox-learning.ts`: explicit public interfaces/types for Phase 2 entities, requests, responses, `DaemonInboxLearningClient`, strict runtime response validators (`learningValidators()`), and path-parameter guards (`learningItemPath()`).
- `packages/sdk-typescript/src/daemon/inbox-learning-requests.ts`: request builders and transport dispatch (`makeInboxLearning(send)` internal factory, plus public `createInboxLearningClient(client)`).
- `packages/sdk-typescript/src/daemon/inbox-scheduler.ts`: extended with optional `learning` validation inside `settings` (`enabled`, `maxEpisodes` 1..10000, `retentionDays` 1..365, `minPatternSupport` >= 3, `minAgreementRate` 0.5..1.0) and shared internal `isPolicy` / `isView` guards so Phase 1 settings without `learning` remain 100% compatible.
- `packages/sdk-typescript/src/daemon/DaemonClient.ts`: adds only 2 lines (`import { makeInboxLearning } ...` and `readonly inboxLearning = makeInboxLearning(this.jsonRequest.bind(this));`), staying well within the +30 ratchet budget.
- `packages/sdk-typescript/src/daemon/index.ts`: exports `createInboxLearningClient` and explicit public `type` exports only. Internal validator helpers (`learningValidators`, `learningItemPath`, `makeInboxLearning`, `InboxSchedulerJsonRequest`, combinator types) never leak into `dist/index.d.ts` or `dist/daemon/index.d.ts`.

### All 13 SDK methods

The original Phase 2 surface comprises these 13 methods. Later Inbox knowledge-preference methods live in `inbox-knowledge-client.ts` and are documented in [Inbox knowledge client](inbox-knowledge-client.md). Every method accepts a trailing optional `AbortSignal`, sends REST requests with daemon auth headers, strips query strings from error labels, rejects invalid path IDs (`''`, `'.'`, `'..'`, or control characters) asynchronously before calling `fetch`, and strictly validates responses (rejecting unknown keys, out-of-range metrics, invalid enums, and mismatched proposal IDs):

| HTTP Route                                                 | SDK Method (`client.inboxLearning.*` / `createInboxLearningClient(client).*`) | Notes                                                      |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `GET /daemon/inbox/agent/learning/episodes`                | `listInboxEpisodes(query?, signal?)`                                          | Optional `workspaceId`, `eventKind`, `cursor`, `limit`     |
| `POST /daemon/inbox/agent/learning/backfill`               | `backfillInboxEpisodes(request, signal?)`                                     | `{workspaceIds, sinceDays, maxSessions}`                   |
| `DELETE /daemon/inbox/agent/learning/episodes`             | `clearInboxEpisodes(request?, signal?)`                                       | Optional `workspaceId` passed as `?workspaceId=...`        |
| `GET /daemon/inbox/agent/learning/experience`              | `listInboxExperience(query?, signal?)`                                        | Optional `workspaceId`, `status`                           |
| `POST /daemon/inbox/agent/learning/experience`             | `upsertInboxExperience(entry, signal?)`                                       | Creates or updates experience entry                        |
| `DELETE /daemon/inbox/agent/learning/experience/:id`       | `deleteInboxExperience(id, signal?)`                                          | Encodes `:id`, validates `{deleted: true}`                 |
| `GET /daemon/inbox/agent/learning/proposals`               | `listInboxProposals(query?, signal?)`                                         | Optional `workspaceId`, `status`                           |
| `POST /daemon/inbox/agent/learning/proposals/mine`         | `mineInboxProposals(request?, signal?)`                                       | Optional `{workspaceIds?}`                                 |
| `POST /daemon/inbox/agent/learning/proposals/:id/decide`   | `decideInboxProposal(id, request, signal?)`                                   | Validates `proposal.id === id` and optional `settingsView` |
| `POST /daemon/inbox/agent/learning/proposals/:id/rollback` | `rollbackInboxProposal(id, request, signal?)`                                 | Validates `proposal.id === id` and required `settingsView` |
| `POST /daemon/inbox/agent/learning/replay`                 | `replayInboxPolicy(request, signal?)`                                         | Validates full `DaemonInboxReplayReport` (`<= 50` samples) |
| `POST /daemon/inbox/agent/manage`                          | `askInboxAgentManager(request, signal?)`                                      | Discriminated `answer` (with citations) or `proposal`      |
| `POST /daemon/inbox/agent/manage/apply`                    | `applyInboxAgentProposal(request, signal?)`                                   | `{proposalId, settingsRevision}` -> `{applied: true, ...}` |

## Web Shell workbench design

All UI extensions live inside `packages/web-shell/client/components/event-inbox/` with zero new top-level navigation items and full 6-locale translations (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`, `ja`):

1. **Graceful `404` degradation (`InboxScheduler.tsx`)**: after `getInboxAgentSettings` succeeds, the scheduler probes `client.inboxLearning.listInboxProposals({ status: 'pending' }, signal)`. If the daemon returns `404` (Phase 1 daemon) or `client.inboxLearning` is absent, both the `Learning` tab and the bottom `InboxManageBar` remain hidden with zero errors, preserving 100% Phase 1 and manual Copilot behavior.
2. **Learning tab (`InboxLearningPanel.tsx`, `inbox-learning-messages.ts`)**:
   - **Policy proposals**: filter by workspace and status; displays support count, agreement rate, contradiction count, a prominent destructive warning badge whenever `falsePositiveCount > 0`, collapsible evidence episodes, embedded S11 replay summary + on-demand `Run S11 replay` sample verdict comparison, and `Accept` / `Edit & accept` / `Dismiss` / `Snooze` / `Rollback`. Replay results are bound to the candidate policy, settings revision, and the proposal's replay-summary version (corpus digest, computed time, sample count, false-positive count), so refreshed proposals from a newer corpus invalidate stale detailed reports while preserving the latest summary, and cancelling the editor or refreshing after a conflict never overrides the original summary. `experience_candidate` proposals show the draft experience's title, guidance, scope, and event kinds before acceptance. On `409` conflict, refreshes settings and proposals without replaying the stale mutation.
   - **Experience knowledge**: filter by status, create/edit entries scoped to authorized workspaces, inspect `evidenceEpisodeIds`, transition `Active` / `Stale` / `Disable`, and delete entries with a two-step confirmation. While an entry is being edited, its card status and delete actions are disabled; deleting an entry closes any form bound to it, and list refreshes load experiences independently of proposal/episode request failures and sync hidden status/evidence fields into an open edit form; saving stays disabled until the experience list reloads successfully, when an edited entry is absent from the current list, or when the server changed any editable field compared with the form baseline (with a re-edit notice), and card edit/status/delete actions are disabled while the list is stale, so a stale form or card action cannot re-enable or overwrite a disabled/updated entry.
   - **Explicit backfill & samples**: authorized workspace checkboxes, bounded `sinceDays` (`1..90`) and `maxSessions` (`1..200`), explicit `Backfill history` trigger with scanned/added/skipped summary, paginated recent episodes, and two-step `Clear samples`. The clear confirmation binds the workspace scope captured on the first click and displays it next to the confirm button; changing the filter or authorized scope cancels the confirmation.
3. **Bottom conversational management bar (`InboxManageBar.tsx`)**: pinned at the bottom of the scheduler pane when Phase 2 is available, shrinking to the available height while keeping its action row visible. The confirmation card keeps a minimum readable height with inner detail scrolling; when the viewport is too short for the whole card and form, the bar itself scrolls vertically so details, warning, and action buttons stay reachable without overlap. Submits to `POST /daemon/inbox/agent/manage` and renders either a plain-text read-only explanation with real `caseIds` / `episodeIds` / `policyIds` citations or a two-step confirmation card displaying `operation`, `summary`, `diffPreview`, inline S11 `replayReport` (with false-positive alert), and expiry before explicitly calling `POST /daemon/inbox/agent/manage/apply` with the proposal-bound `settingsRevision` CAS (and `409` refresh without replay); the top bar uses the committed settings mode.
4. **Optional learning settings in `InboxSchedulerSettings.tsx`**: rendered only when `view.settings.learning` is returned by a Phase 2 daemon, preserving byte-for-byte Phase 1 settings behavior when omitted.
5. **Responsive layout**: `min-w-0`, `max-w-full`, `flex-wrap`, and `overflow-x-auto` containers keep horizontal overflow at `0px` on both desktop (`1360x900`) and mobile (`390x844`).

## V2-P2 daemon wiring contract notes

When wiring S8–S12 daemon routes in V2-P2:

- `DELETE /daemon/inbox/agent/learning/episodes` receives optional `workspaceId` via query string (`?workspaceId=...`).
- `proposal.replaySummary` accepts either a compact summary or a full `InboxReplayReport` (matching all S11 metric fields and `corpusDigest`); `POST /learning/replay` must return a full `InboxReplayReport` with `id`, `workspaceIds`, and `samples` (`<= 50`).
- `proposal.previousPolicy` may be omitted, `null` (for newly created policies), or a valid `InboxAgentPolicy`.
- `GET /daemon/inbox/agent/learning/proposals?status=pending` is the lightweight capability probe used by Web Shell to detect Phase 2 support; returning `404` cleanly keeps Phase 1 UX intact.
- Return `409` on stale `settingsRevision` or already-consumed management proposals; Web Shell refreshes settings and proposals and never replays the stale mutation.

## Verification

Verified via full workspace build & typecheck (`npm run build && npm run typecheck`), SDK CI suite (`npm --workspace=@qwen-code/sdk run test:ci` including `typecheck:public-surface` and `DaemonClient.inbox-learning.test.ts`), Web Shell `event-inbox/` unit suite (including 6-locale `event-inbox-i18n.test.ts` and `InboxLearningPanel.test.tsx`), Chromium E2E across `1360x900` and `390x844` (`web-shell.event-inbox.spec.ts` + `web-shell.event-inbox-phase2.spec.ts`), `prettier`/`oxlint`/`eslint`, and `scripts/ts-file-size-ratchet.mjs` against `main`.
