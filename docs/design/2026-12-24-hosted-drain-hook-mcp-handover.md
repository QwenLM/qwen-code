# Handing Over Idle Hook and MCP Sessions When a Harness Drains

[English](2026-12-24-hosted-drain-hook-mcp-handover.md) | [简体中文](2026-12-24-hosted-drain-hook-mcp-handover.zh-CN.md)

Status: implemented on the current branch, 2026-12-24. Baseline: `main` at `e14367122a`; section 1 describes it. Extends the drain release of [2026-10-21-managed-shared-harness](2026-10-21-managed-shared-harness.md) with the owner teardown of [2026-11-16-managed-stateless-harness](2026-11-16-managed-stateless-harness.md).

## 1. Problem and current state

When a Harness receives SIGTERM it stops taking work and hands its idle Sessions to other Harnesses, then exits. `releaseIdleOwner` does the handover, one Session at a time, every 500 ms, until nothing is attached or the drain limit is reached (`QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS`, 45 s by default).

It never hands over a Session that has Hooks or MCP servers. `heldResources` counts the mere presence of `session.hooks` and `session.mcp` as a held resource, so such a Session is refused even when it is completely idle. Reproduced on the baseline with the Session test helpers:

| Session on a draining Harness            | Handed over       | A new message meanwhile        |
| ---------------------------------------- | ----------------- | ------------------------------ |
| No Hooks, before or after a Turn         | after about 60 ms | goes to the next Harness       |
| With Hooks, idle, before or after a Turn | not within 4 s    | 409 `hosted_harness_quiescing` |

The rest follows from the code; section 5 has one measurement of it:

- One such Session keeps the Harness from reaching `DRAINED`, so the process always waits for the whole drain limit.
- At the limit the process exits without sealing the Session's journal. The next Harness may take the Session only after the old writer lease has lapsed, up to 60 s later (`harness_owner_still_live` until then).
- A message sent during a rolling update can therefore wait for up to about 105 s, plus the retry backoff. It is delayed, not lost.
- A Session that has been idle for more than 10 minutes is not affected, because idle suspension has already closed it.

The rule dates from the first shared-pool change (#15255). At that time nothing could close a Hook or MCP owner without ending it. Idle suspension (#17690) added exactly that, and closes the owners of idle Hook and MCP Sessions today. The drain was not updated.

## 2. Goals and scope

Goals:

- A draining Harness hands over an idle Session with Hooks or MCP servers as it does any other idle Session.
- A Session whose Hook or MCP outcome is unknown is still refused.
- One slow Session does not delay the handover of the others.
- No change to Java, the wire protocol, the journal format, the schema or the configuration.

Out of scope:

- A running Turn, a Turn waiting for approval, a live background Shell or Monitor. They keep today's behavior.
- Recovery of an interrupted Turn in a Session with Hooks or MCP. [2026-12-22-hosted-first-model-start-recovery](2026-12-22-hosted-first-model-start-recovery.md) excludes these Sessions, and this change does not alter that.
- The default drain limit, and a setting for it in the deployment chart.
- The claim that the exited Harness's last poll can still take (section 4). It affects every Session and predates this change.
- The lease lifetime of an attached idle Hook Session on a Harness that is not draining (#13133).

## 3. Design

### 3.1 When a Session may be handed over

The Hook and MCP objects stop counting as held in the check of `releaseIdleOwner`. Their unfinished work counts instead, with the same terms idle suspension uses:

- a pending Hook operation (`hooks.hasPendingOperations`);
- a pending MCP operation or an unsettled MCP configuration;
- MCP on a public Shell profile under lifecycle protocol 1, which idle suspension also excludes.

Every other term stays as it is. The `heldResources` counter that the instance reports is unchanged: a Session that is still attached still holds its owners.

### 3.2 Order of the handover

1. Mark the release (`ownershipRelease`) as today. From here every request that would change the Session answers 409 `hosted_harness_quiescing`, which Java treats as a wait, and no wake starts. No new mark is needed to protect the closing owners.
2. Check the pending inputs as today. A failure here has touched no owner.
3. Close the Hook owner with `close({ terminal: false })`, then the MCP owner with `suspend()`. These are the calls idle suspension makes. They hand the Runtime mount back and leave the owner ready to be acquired again. No `SessionEnd` or `SessionDelete` Hook runs.
4. Stop renewal, release the activation and release the placement, as today. The release transaction also seals the journal, so the next Harness can take over at once and a parked MCP owner is recognized as parked.

The owners are closed before renewal stops, because closing them can commit journal records and needs a live writer.

### 3.3 Failure

If closing an owner fails, the Session stays attached and the next pass tries again. Both calls may be repeated, as the retries of idle suspension already do: a closed Hook owner has nothing left to release, and `suspend()` parks or drains the same MCP owner again. The release mark stays set, so a partly closed owner never serves another request. If the drain limit is reached first, the process exits and the Session is recovered as it is today.

If only the placement release fails, the next pass repeats it with the same operation and proof and does not close the owners again. This is the existing behavior.

### 3.4 Several Sessions at once

Closing an owner calls the Runtime Broker, where one request may take up to 30 s before it times out. In the current sequential pass, a slow Session would hold back every Session behind it, including those without Hooks. The pass therefore handles eight Sessions at a time with the existing `runWithConcurrency`. Eight is also the limit for concurrent cold opens.

A pass still starts every 500 ms while an earlier one waits for a slow owner, and skips the Sessions that are already being handed over. Otherwise a Session whose Turn ends during that wait would be held back until the slow owner has closed.

In the prototype, with one owner taking 2 s to close, a second Session was handed over after 2,027 ms sequentially and after 48 ms with eight at a time.

### 3.5 Alternatives

- **Run idle suspension on the draining Harness.** Its placement release needs `wake-dispatch`, which is off by default, and its retry and blocking rules are made for a Harness that goes on serving. The drain would need exceptions to both.
- **Raise the drain limit.** This makes it worse for these Sessions: they would hold the process, and refuse messages, for longer.

## 4. Risks

- **A Broker outage during a drain.** Owners cannot be closed, so the process waits for the drain limit. That is today's behavior for every Hook and MCP Session.
- **More Broker load at the start of a drain.** At most eight Sessions close at a time per Harness.
- **The next message pays for a new Hook acquisition.** It was about 230 ms (p50) on the preview environment in an earlier measurement, against today's wait for the drain and the lease.
- **A message right after the exit can still wait about 30 s.** The control plane keeps the last long poll of the exited process open and lets it take claims until 2 s after that poll arrived. A claim taken this way waits out its 30 s reservation before the next Harness gets it. This already happens to Sessions without Hooks; Sessions with Hooks or MCP servers now meet it too, instead of the longer wait for the drain and the lease. It needs its own change to the work poll.
- **Rollback.** Reverting the change restores the old behavior. A Session that was handed over is an ordinary sealed Session and opens on either version.

## 5. Validation

`hosted-harness-session.drain-release.test.ts` drives the Session routes with a stubbed Broker and Store:

- An idle Session with Hooks, and one with MCP servers, is released. Its owner closes before the Store is asked to quiesce, and the instance reaches `DRAINED`.
- A pending Hook operation, a pending MCP operation and an unsettled MCP configuration each keep the Session attached with its owner untouched. Once the work settles, the Session is released.
- A Session with MCP on a public Shell profile under lifecycle protocol 1 stays attached.
- After a failed close the Session stays attached, refuses requests, and is released by a later pass.
- When only the placement release fails, it is repeated with the same request and the owner is not closed again.
- While one owner is still closing, another idle Session is released, and so is one whose work settles only during that time.

`sigtermHandsAnIdleHookSessionToTheNextHarnessOnMySql` in `HostedHookMessageDisplayReloadIT` uses real processes: MySQL, the packaged Harness, a durable Worker and a command Hook. After a Turn that ran the Hook, a second Harness starts and the first one receives SIGTERM. The first process must exit well before its drain limit with the placement `RELEASED`, and the next message must be answered by the second Harness with its Hook run once. The test sends that message 3 s after the exit, past the window described in section 4.

The same fixture with the default 60 s writer lease, one run each on one Linux host:

|                                                      | Before   | After      |
| ---------------------------------------------------- | -------- | ---------- |
| SIGTERM to process exit                              | 45.0 s   | 0.4 s      |
| Placement at exit                                    | `ACTIVE` | `RELEASED` |
| Message sent at exit, to a completed Turn            | 57.2 s   | 32.3 s     |
| Message sent 3 s after the exit, to a completed Turn | not run  | 0.6 s      |

A run on the preview environment is not part of this change.

## 6. Acceptance criteria

- A draining Harness whose Sessions are all idle exits before the drain limit, whether or not they have Hooks or MCP servers.
- The next Harness takes such a Session without waiting for the old writer lease.
- A Session with an unknown Hook or MCP outcome is never handed over by a drain.
- Sessions without Hooks and MCP keep their current handover.
