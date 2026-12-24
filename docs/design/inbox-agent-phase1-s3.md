# Inbox Agent phase one: case journal (S3)

[English](inbox-agent-phase1-s3.md) | [简体中文](inbox-agent-phase1-s3.zh-CN.md)

## Gap and scope

The event snapshot cannot establish whether work was accepted. Implement the [S0](inbox-agent-phase1.md) case contract in `serve/inbox/case-store.ts` and the three process-global handlers in `serve/routes/inbox-agent-cases.ts`. V1 registers them; no SDK, execution or server changes here.

## Persistence and ownership

One daemon owns one injected private file. S2 supplies verified workspace and repository/PR or session/turn identities, opaque versions and sanitized summaries, never transcripts or credentials. Ignore previously seen pairs even after closure; keep only current refs per signal for execution. Missing or conflicting ownership requires human review upstream. Serialize changes in one synchronous writer: replace a flushed 0600 sibling by rename before publishing. Fail closed on unreadable state. Snapshot size and write cost grow with history; retention and multi-process writers are not addressed.

## Admission and recovery

Check live visibility, settings revision, case revision and proposal id. Approval records the new ready revision and requires the current settings revision; stale approvals are rejected. After checking visibility and the case revision, cancellation and explicit retry remain available even when settings changed or planning left a case awaiting without a decision; retry is rejected while any delivery is unconfirmed. Redirect requires an eligible session and replanning. S6 checks policy, evidence and target under lock before reserving an intent. Only a fresh reservation permits a send. New evidence during execution requires review, not another dispatch. Restart returns interrupted analysis to pending and quarantines missing receipts until reconciled. A receipt binds tracking, never completion. Only a current verification may close running work. Cancellation stops scheduling, not the session.

## Integration

`createInboxCaseStore({file, visible, settingsRevision, canRedirect})` expects synchronous live checks. Pass the singleton to `registerInboxAgentCaseRoutes` with `strictGate` and `runtimeToken`. For `ingest`, use `source: {repository: 'github.com/owner/repo', pr: 7}` or `{sessionId, turnId}`. Hold ambiguous turns on 409 until reconciliation; never acknowledge a failed write. After `analyze` and `propose`, call `reserve` with the current ready revision and decision id. A repeated key returns `fresh: false`. Use `uncertain` for unknown delivery or `acknowledge` with durable proof (including `turnId` for dispatch/resume). Creation binds once per case and requires a new decision. `journal` is private; `recordUndo` records confirmed archive restoration, not an undo request. Rejected or deferred proposals can be corrected or cancelled but not approved.

## Acceptance

Use temporary files and isolated HTTP tests. Verify same-PR grouping, repository separation, terminal replay, stale settings and tab races, stale approval rejection versus cancel/retry recovery (including held cases without a decision), blocked retry during unconfirmed delivery, revoked visibility, write failure without publication, and restart on both sides of receipt persistence without duplicate admission. V1 must supply live authorization and S6 must prove downstream receipts before automation.
