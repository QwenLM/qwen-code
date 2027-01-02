# Internal EXTERNAL text consumption (A3)

[English](managed-external-text-hosted.md) | [简体中文](managed-external-text-hosted.zh-CN.md)

## Boundary

[A2](managed-external-text-queue.md) holds a snapshot, not a runnable prompt. Implement two internal primitives only. No admission route, capability advertisement, ordinary attachment change or Worker read. Do not activate until authenticated writer delivery and crash settlement are integrated.

## Selection and ordering

`ExternalTextDispatch` requires a trusted tenant, actor, session, command key, reference and target. Under the session lock verify the exact A2 receipt, bytes, active private scope and context. Require a directly granted model with matching frozen ID and revision; refuse catalog or implicit selection. Only an unattempted accepted Turn containing exactly the body-free pointer to that message and request digest qualifies. No paused queue, ordinary backlog or competing active Turn. Other holds do not participate in ordering or advance side queries. The session lock serializes selection. Do not create Turns. Commit the message/Turn fence before returning the snapshot. A lost reply blocks another take, including after restart. Lock or deadlock failures roll back the transaction without consuming the hold.

The target wire map carries the frozen `modelSelection` built from the Turn's model columns with normal Turns' `selectionPayload` and requires `hostCatalog` (direct grant). Null fields and literal-null JSON refuse with 409. Stored tenant, session, turn, prompt and model IDs from the locked row must also match the requested IDs by exact Java string equality (SQL collations pad trailing spaces). After a take, later queue reconcile may set `is_paused=TRUE`; ordinary `resume` refuses while unselected `external_held` rows remain row-unchanged.

## Hosted and recovery

`hosted-external-text` consumes a trusted one-shot delivery, not a prompt flag. Check the independent target and closed snapshot, validate `modelSelection` with `parseHostedModelSelection` (matching `modelId`/`revision`), and pass separate file metadata and exact content parts to `runHostedHarnessTextTurn` with that full `modelSelection` so host-catalog routing, frozen context and reasoning match a normal Turn. Restrict this path to a fresh text-only call without tools, hooks, history or request persistence. Transport retries are unchanged. Neither ordinary input parsing nor recovered prompts accept this format. Normal `turn.ts` publishes prepared requests and can resume them; never route this operation there. Core still prepends its standard system reminders and runs ephemeral turn-budget bookkeeping on internal parts. A future bridge must bind the writer lease, enforce fresh authorization, park uncertain dispatches durably and block takeover, unstarted, saved-request and ordinary admission paths before enabling admission.

## Verification

Use isolated MySQL 8.4 for binding, replay, concurrent single-winner and denial. Capture the first Hosted client request offline with a unique marker, compare ordinary input, reject recovery and corruption, and count calls. Local cross-process checks use real Java processes, pipes and MySQL with a loopback HTTP model endpoint. These do not replace admission integration.
