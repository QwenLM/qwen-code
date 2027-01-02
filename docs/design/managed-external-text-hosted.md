# Internal EXTERNAL text consumption (A3)

[English](managed-external-text-hosted.md) | [简体中文](managed-external-text-hosted.zh-CN.md)

## Boundary

[A2](managed-external-text-queue.md) holds a snapshot, not a runnable prompt. Implement two internal primitives only. No admission route, capability advertisement, ordinary attachment change or Worker read. Do not activate until authenticated writer delivery and crash settlement are integrated.

## Selection and ordering

`ExternalTextDispatch` requires a trusted tenant, actor, session, command key, reference and target. Under the session lock verify the exact A2 receipt, bytes, active private scope and context. Require a directly granted model with matching frozen ID and revision; refuse catalog or implicit selection. Only an unattempted accepted Turn containing exactly the body-free pointer to that message and request digest qualifies. No paused queue, ordinary backlog or competing active Turn. Other holds do not participate in ordering or advance side queries. The session lock serializes selection. Do not create Turns. Commit the message/Turn fence before returning the snapshot. A lost reply blocks another take, including after restart.

## Hosted and recovery

`hosted-external-text` consumes a trusted one-shot delivery, not a prompt flag. Check the independent target and closed snapshot before passing separate file metadata and exact content parts to `runHostedHarnessTextTurn`. Restrict this path to a fresh text-only call without tools, hooks, history or request persistence. Transport retries are unchanged. Neither ordinary input parsing nor recovered prompts accept this format. Normal `turn.ts` publishes prepared requests and can resume them; never route this operation there. A future bridge must bind the writer lease, enforce fresh authorization, park uncertain dispatches durably and block takeover, unstarted and saved-request recovery before enabling admission.

## Verification

Use isolated MySQL 8.4 for binding, replay and denial. Capture the first Hosted client request offline with a unique marker, compare ordinary input, reject recovery and corruption, and count calls. These separate checks do not establish live cross-process delivery or crash safety.
