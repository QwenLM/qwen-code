# A running Shell on an external Worker outlives the server

[English](2026-12-27-managed-external-shell-broker-takeover.md) | [简体中文](2026-12-27-managed-external-shell-broker-takeover.zh-CN.md)

Status: implemented.

## Problem

An external Worker runs outside the server, so a Shell command on it keeps running when the server restarts. Its result is lost anyway. The case was measured on main (`8133f0a657`) with a real server, Harness and Worker and MySQL 8.4:

- The command finished about 18 seconds after the server was back. Its record stayed `EXECUTING` and its Turn stayed `RUNNING` for the whole 440 seconds of the measurement.
- A cancel did not help. After 20 seconds the record was `UNKNOWN` and the Turn `CANCELLING`, and the next message was refused with `turn_active`.
- A rolling update, where the next server already runs before the first one stops, ends the same way.

With external Workers the Helm chart updates the server in a rolling way, so every server upgrade can leave such Turns behind.

## Causes

The Runtime Broker is part of the server. For a foreground Shell on an external Worker it opens an output channel on the Worker, waits for the command, moves the output into the publication and settles the record. While it does so, it holds a claim on the record: a lease of 30 seconds that it renews every 10 seconds.

1. **Nobody continues the work of a lost Broker.** The next Broker sees that the command has ended, but it may not settle the record without the published output.
2. **The next Broker cannot publish on its own.** That needs the publication grant. Only the Harness has it, and it sent it once, with the start request.
3. **Repeating the start request does not help.** A claim on a running call that lapsed becomes `UNKNOWN`, because in general nobody knows what happened to the call. The same happens when a cancel or another call in the Workspace finds the lapsed claim.
4. **The output channel closes.** The channel lives as long as the writer lease of the Session (60 seconds by default), and only a Broker extends it. If the command ends later than that, the Worker drops the output.

## Goals and non-goals

- After a restart, a crash or a rolling update of the server, a running foreground Shell on an external Worker completes with its full output, and the Turn continues.
- The command is started exactly once.
- A cancel still works during and after the change of servers.
- Not a goal: a server that is away for longer than the writer lease, or a Harness that is lost together with the server. See [Limits](#limits).
- Not a goal: other tools and other Runtime providers. Their behavior does not change.

## Design

**1. The Broker asks for the grant.** The status answer for a call gets `resumable: true` when the call is a running external Shell, another Broker holds its claim, and less than half of the lease is left. A healthy Broker renews after a third of the lease, so this means that it missed a renewal. The field is absent in every other case.

**2. The Harness repeats its start request.** The Harness polls the status anyway. When it reads `resumable`, it sends the original start request with the original grant again, at most every 2 seconds. A cancel that is due goes first.

**3. The Broker takes the call over without starting it.** The repeated request first opens the channel again. This is idempotent and extends the time for which the channel is open, which is why the Broker asks before the claim lapses. Then the Broker takes the claim if it has lapsed. State and dispatch generation stay the same, because the authorization of the call belongs to that generation. The new owner skips the request that starts the command, and continues with the wait, the output and the settlement. Output that was already moved is not stored twice. If the claim is still held, nothing happens and the Harness asks again.

**4. Nobody gives the call up too early.** A cancel and a waiting call of the same Workspace leave the lapsed claim alone for one lease (30 seconds), counted from the lapse or from the start of the asking Broker, whichever is later. After that the call becomes `UNKNOWN` as today. A cancel within that time reaches the Worker, so the command stops, and its result is then taken over like any other.

**5. A stopping Broker gives its claims back.** When a server stops normally, its Broker ends the claims of the Shells it waits for, so the next Broker need not wait for them to lapse. Leases are stored in whole seconds, so this takes up to one second. While it stops, the Broker also does not mark these calls `UNKNOWN`. If the database cannot be reached, the claims lapse as after a crash.

There is no schema change and no new configuration.

## Alternatives

- **Store the grant in the database.** The next Broker could then continue alone, even without the Harness. It is rejected because the grant contains a credential that is only kept in memory today.
- **Settle the record without the output.** The Worker knows the exit status. It is rejected because the model would then get a result without its output.
- **Start the command again.** It is rejected because a command can have effects that must not happen twice.

## Limits

- **The server is away for longer than the writer lease (60 seconds by default).** The Harness then loses the Session, and with it the right to publish. The command is stopped, and the Turn stays blocked, as on main. Measured with 75 seconds.
- **The Harness is lost together with the server.** The grant is gone, so the call stays unresolved, as on main. This follows from the design and was not measured.
- **The server crashes.** The next Broker has to wait until the claim lapses, up to 30 seconds. Another call in the same Workspace waits as well.
- **Mixed versions.** Both sides are needed. An older Harness ignores `resumable`, and an older server never sends it, so the call stays unresolved as today. With an older Harness, a cancel within the 30 seconds of item 4 leaves the call `CANCEL_REQUESTED` until a later request finds it, instead of `UNKNOWN` at once. An older server does not give its claims back, so the first upgrade waits for them to lapse.

## Validation and acceptance

Measured with a real server, Harness and Worker and MySQL 8.4. Each command printed one line per second and was started once. In every case except the last, the Session took the next message and closed. Where the Turn completed, the model got every line once and in order; the large output reaches the model shortened, so there the stored size was compared with the exact size of the output.

| Case                                                       | Taken over after the next server was ready     | Turn                |
| ---------------------------------------------------------- | ---------------------------------------------- | ------------------- |
| Restart, without and with Hooks                            | 0.4 seconds                                    | `COMPLETED`         |
| Restart, cancelled at once                                 | 0.4 seconds                                    | `CANCELLED`         |
| Restart after 262,144 of 32,000,179 bytes were moved       | 0.4 seconds; exactly 32,000,179 bytes stored   | `COMPLETED`         |
| Rolling update, without and with Hooks                     | 0.2 and 2.5 seconds after the first one closed | `COMPLETED`         |
| Crash, simulated by closing the database connections first | 26 seconds                                     | `COMPLETED`         |
| Server away for 75 seconds                                 | Not taken over                                 | Blocked, as on main |

Acceptance:

- The restart integration test of the external Worker covers a command that finishes after a server restart, with output from before and after it, and a command that is cancelled right after a restart. It fails with the server code of main.
- Tests with two Brokers on the real repositories, on H2 and MySQL 8.4, cover the takeover after a normal stop and after a lapse, a cancel between two Brokers, a call that nobody resumes, and a second call that waits in the same Workspace.
- A live claim is never taken over, and a call that is taken over is never started again.
- A client test covers that the Harness repeats its start request only when it is asked to, and at most every 2 seconds.
