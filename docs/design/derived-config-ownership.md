# Derived Config ownership

[English](derived-config-ownership.md) | [简体中文](derived-config-ownership.zh-CN.md)

`Config` derivation is a state-ownership operation, not a clone. `deriveConfig` keeps the existing prototype overlay model behind one boundary while production callers are migrated incrementally.

| State                      | Ownership                        | Contract                                                                                                                                |
| -------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| workspace path and context | shared until explicitly overlaid | Worktree profiles must override the paired public getters and private reads together.                                                   |
| file service and discovery | shared until explicitly overlaid | Worktree profiles rebind both to the target workspace.                                                                                  |
| tool registry              | shared or explicitly replaced    | Agent profiles that rebuild it own cleanup of the replacement registry.                                                                 |
| permission manager         | shared or explicitly replaced    | Agent profiles preserve the existing strip/restore lifecycle.                                                                           |
| approval mode              | shared or explicitly copied      | Bare derived profiles cannot mutate it; agent execution profiles own child-local state and preserve the canonical permission lifecycle. |
| file-read cache            | child-local                      | The first getter call installs a fresh cache on the derived Config.                                                                     |
| conditional rule reminders | per subagent context             | Agents share compiled patterns. Each independent conversation tracks its own reminders.                                                 |
| memory-pressure monitor    | child-local                      | The first getter call installs a new monitor using the inherited configuration snapshot.                                                |
| active todo state          | child-local                      | The first mutation installs independent maps.                                                                                           |
| chat recording service     | shared unless hidden             | Scoped profiles may hide it through a getter override.                                                                                  |
| goal runtime               | prohibited                       | A derived Config cannot resolve the parent conversation's runtime.                                                                      |
| session writer state       | prohibited                       | Writer ownership stays with the canonical session Config.                                                                               |
| canonical lifecycle        | prohibited                       | A derived Config cannot initialize, start a session, relocate the workspace, or clean up inherited Team/Arena runtime resources.        |
| approval mode mutation     | prohibited or explicitly copied  | Only the approval-profile factory may install a child-local transition method and cleanup contract.                                     |

Migration order:

1. Worktree contexts.
2. Agent execution contexts.
3. Scoped memory/remember/skill-review profiles.
4. Enforce that production prototype derivation occurs only inside `deriveConfig`.

The generic factory intentionally accepts public getter overrides only. Named profiles keep private field rebinding and lifecycle management inside `config.ts` without exposing arbitrary Config mutation.

The approval profile owns child-local approval state and its parent permission-manager strip/restore contract. Callers remain responsible for invoking its cleanup callback when the agent lifecycle ends.

## Conditional rule reminders

Only the agent that reads a matching file receives the reminder in its tool result. Ordinary subagents, Workflow dispatches and in-process teammates track delivery independently. Default Workflow dispatches pass their own rule getter to the scheduler so they can keep sharing the parent Config for tool execution. Replacing the parent registry on a memory refresh resets this tracking on the next lookup. Ordinary Config overlays within one conversation keep sharing it. Forked histories and container execution keep their existing behavior.

A delegated worktree matches paths relative to its own root. It keeps the trusted rules and source labels from the parent. Compare a read of `src/a.ts` in a linked worktree with a read in an automatically created one. Both should match `src/**/*.ts` once.

When a completed background agent continues on its existing runtime, it keeps its delivery state. When the runtime is rebuilt, only the restored branch of the transcript can establish what the agent has already received. The scheduler records a digest of the reminder it appended alongside the tool result. This distinguishes an intact reminder from similar text printed by a tool. On recovery, a rule counts as delivered only if the matching reminder still contains its current source label and complete rendered text. If the reminder was dropped, truncated or changed, or the transcript predates the digest, the next matching read can deliver it again.

Matching reserves a reminder while the scheduler prepares the result. If cancellation discards that result, only the reservations for that call are released. A subsequent matching read should receive the reminder. If the result was retained, the reminder should appear only once in history.

To verify, let a child, the parent and a second child read files matching the same rule. Each should receive it once, regardless of read order. Repeated reads in one context should omit the reminder until the rules are refreshed.

Continue a completed background task twice with `send_message`, reading a different matching file each time. Check both a resident agent and one with hooks that force transcript recovery. Each request after a read should contain one copy of the rule. The parent should still receive its own copy on its first matching read.

## Enforcement

Production core modules that import `Config` are linted against non-null `Object.create(...)` calls, keeping new prototype overlays behind the generic or named factories.
