# Per-dispatch state in the Mod worker

[English](2026-12-31-mod-root-context.md) | [简体中文](2026-12-31-mod-root-context.zh-CN.md)

Status: implemented. Internal refactor with no change for Mods or users. Part of the Mod work tracked in #13749.

## Problem and current behavior

The host asks the Mod worker for one dispatch at a time: a load, a command, a tool call, a turn event, a render or a session end. This document calls such a request a root. Everything a hook starts while answering it belongs to that root and ends with it.

The worker kept the state of the running root in about twenty module variables and nine tables: its id and phase, its clock, its counters, its session facts, and every call still waiting for the host. Starting a root reset most of them by hand, and ending one cleared the rest by hand. Three weaknesses follow:

- A new piece of per-root state needs a matching reset, and nothing reports a missing one.
- Code that finishes late reads whatever root is running at that moment, not the one it belongs to. The worker guarded against this with a separate counter that each call compared.
- Nothing in the code says which state is per root and which lives as long as the worker.

## Goals and non-goals

Goals:

- State that belongs to a root is created with it and goes away with it.
- Code that acts for a root names that root.

Non-goals:

- Running two roots at once. The worker still refuses a second one.
- Any change to limits, timeouts, messages between host and worker, or what a Mod can do.
- The host side, which already keeps most of its per-root state in one object.

## Design

**One object per root.** `ModRoot` holds the identity, phase, clock, counters, session facts and waiting tables of one root. The worker creates it when a request arrives and drops it when the request is answered.

**Each hook call knows its root.** The call record carries the root in place of the old counter. A call is over when its root has ended, so the separate comparison is gone.

**Functions take the root as an argument.** Sending to the host, charging a limit, checking whether work is still wanted and waiting for a host answer all name the root. A late reply is therefore sent under the root it belongs to, and the host drops it as it drops any reply for a root that is over.

**What stays shared.** The loaded Mods and their sandboxes, the registered commands, the capabilities the host declared at load, the list of render failures already reported in this session, and the shared cancellation cell live as long as the worker.

**The running root.** One variable still names it. It is read where no call is known: when the worker runs pending promise jobs of a sandbox, and when it routes a message from the host.

## Failure behavior

Unchanged. Ending a root still closes its calls, tells their hooks, cancels the host's work for it and rejects whatever waits.

## Alternatives considered

- **Keep the variables and group them in one resettable object.** This removes the reset list but keeps the main weakness: late code would still read the state of the next root.
- **One sandbox per root.** Mods keep caches in module variables between hooks, so this would break them.

## Validation

- The existing worker and session tests pass without edits. They cover limits, timeouts, cancellation, nested calls, late replies and the clock.
- The existing end-to-end Mod tests run against the built CLI in headless, ACP and terminal sessions.
