# Managed memory writes in one-shot runs

[English](2026-12-19-headless-managed-memory-write.md) | [简体中文](2026-12-19-headless-managed-memory-write.zh-CN.md)

Status: implemented, 2026-12-19. Fixes #15597.

## Problem

With managed auto memory on, a one-shot run (`qwen -p "…"`) in the `default`,
`plan` or `auto` approval mode still starts the memory agents after the answer,
pays for their model calls, and saves nothing. Every `write_file` and `edit`
they make is rejected, so the memory of that conversation is lost and a dream
that depends on it fails and is retried on the next run.

The `auto-edit` and `yolo` modes are not affected: the same run saves memory
there.

## Cause

Two mechanisms meet.

1. `loadCliConfig` (`packages/serve/src/support/config/config.ts`) denies the tools that
   need a prompt when nobody can answer one: a non-interactive, non-bare,
   non-ACP run with text input in the `default`, `plan` or `auto` mode gets
   `shell`, `monitor`, `edit` and `write_file` on the deny list (`auto-edit`
   only `shell` and `monitor`) unless the caller allowed the tool explicitly.
   The names go on the same list as the user's own rules and are handed to the
   core `Config` as `excludeTools`.
2. The memory agents (the extractor, the two dreamers and the `remember` tool)
   run under `createMemoryScopedAgentConfig` (`packages/core/src/memory/memory-scoped-agent-config.ts`).
   Its permission manager allows a write inside the memory roots, then merges
   that with the session's decision, and a session deny outranks the scoped
   allow.

Nothing on the way from the first list to the second check says which deny
came from the user and which from the one-shot rule, so the scoped manager
cannot tell "the user forbade writes" from "nobody can approve a write here".
The second is true for the main conversation and not for a memory agent: a
write inside the memory roots is allowed outright and never raises a prompt.

## Goals

- A one-shot run in `default`, `plan` or `auto` saves managed memory the same
  way the `auto-edit` run does.
- Nothing the user configured loses force: a deny rule, `--exclude-tools`,
  `tools.exclude`, a rule that asks and a session rule a hook added all keep
  their effect on the memory agents.
- The exemption changes only who may be denied. Where a memory agent may write
  is decided exactly as before.

## Non-goals

- The main conversation of a one-shot run keeps its deny. `edit`, `write_file`,
  `shell` and `monitor` stay excluded there as documented.
- The shell deny is not lifted for any agent. The project dreamer runs with
  `allowShell` and has its read-only commands checked, and those commands stay
  denied in a one-shot run exactly as before.
- Whether a one-shot run should run the memory agents at all, or skip them and
  say so, is a product decision this change does not make.

## Design

### The host records what it added

While `loadCliConfig` appends the names for the one-shot rule, it also appends
them to a second list, `implicitExcludeTools`. A name that is already on the
deny list was put there by the user (`permissions.deny`, `tools.exclude`,
`--exclude-tools`) and is not recorded.

The record is tied to the rule, not to the mode: a caller who passes
`--allowed-tools write_file` has no implicit deny for `write_file`, and nothing
is recorded for it.

### The config carries it

`ConfigParameters.implicitExcludeTools` and `Config.getImplicitExcludeTools()`
carry the list from the CLI to the core. The default is empty, which is what
every other host gets: interactive sessions, ACP, stream-JSON input (where
approvals can be sent as messages), and any run in `auto-edit` or `yolo`.

### A host-only deny is treated as absent

In the scoped manager's `evaluate`, after the session decision is known, a
`deny` for `edit` or `write_file` counts as the host's own when all of these
hold:

- the host recorded something (`implicitExcludeTools` is not empty);
- the deny rule that matches is one of the recorded names. Rules are matched in
  order and the user's come first, so when the user denied the tool — by that
  name, by an alias such as `WriteFile`, or by a category such as `Write` —
  the user's rule is the one matched;
- no session-scoped deny rule has the same text. A `PermissionRequest` hook
  can deny a tool for the session, its rule is matched ahead of the host's, and
  it is not the host's.

Then the session decision is recomputed without that one deny: a rule of the
user's that asks still yields `ask`; otherwise `default`. The scoped decision
is merged with that result as before. In every other case the merge uses the
session decision unchanged.

### What stays in force

| Case                                                                                     | Decision for a memory agent |
| ---------------------------------------------------------------------------------------- | --------------------------- |
| One-shot `default` / `plan` / `auto`, write inside the memory roots                      | allow (was deny)            |
| Same run, a path outside the roots (`src/a.ts`, the other root when excluded, `pinned/`) | deny                        |
| Same run, `edit` / `write_file` denied in settings, `tools.exclude` or `--exclude-tools` | deny                        |
| Same run, a user rule that asks for the tool                                             | ask                         |
| Same run, a hook denied the tool for the session                                         | deny                        |
| Same run, any other tool (`shell`, `monitor`)                                            | unchanged                   |
| `auto-edit`, `yolo`, interactive, ACP, stream-JSON                                       | unchanged                   |

## Alternatives considered

- **Skip the memory agents in a one-shot run.** This saves the model calls but
  loses the memory, and it is the opposite of what the reporter asked for. It
  also needs a rule for which modes count as "unattended".
- **Tell users to pass `--allowed-tools write_file,edit`.** That allows the
  main conversation's writes too, which is wider than the fix.
- **Let the scoped manager ignore every session deny.** That drops the user's
  deny rules and hooks.
- **Add the deny as `ask` instead, since a one-shot run rejects a prompt.** It
  changes the main conversation: the tools would stay visible to the model and
  fail per call instead of being absent.

## Constraints

- The record is by rule text. Two rules with the same text are told apart only
  by scope (session or not), which is why the hook case is checked explicitly.
- `getImplicitExcludeTools` is read once, when the scoped configuration is
  built. The one-shot rule is decided before the session starts, so the list
  does not change during a run.
- A `Config` that does not have the getter (an older host, a test double) is
  treated as having recorded nothing, the same way the neighbouring optional
  accessors are read.

## Risks

- **Wider than before:** a memory agent now writes inside the memory roots in a
  one-shot `default`, `plan` or `auto` run. That is the interactive behaviour
  and the `auto-edit` behaviour; the destination check, the protection of
  `pinned/`, the archive and the index files, and the `permissions.deny`
  rules are all applied as before.
- **Symlink escape:** unchanged. The roots are canonicalized as before and a
  path that leaves them stays denied; the existing symlink tests still cover
  this.

## Verification

- Unit tests on the scoped configuration cover each row of the table above:
  the host-only deny no longer stops a write inside the roots; a user deny, an
  empty record, a user rule that asks, a hook's session deny and a path
  outside the roots all keep their decision; the exemption does not reach
  `shell`.
- A CLI configuration test pins what the host records for `-p` in `default`,
  `auto-edit`, with `--allowed-tools write_file`, and with a user deny for
  `edit`.
- An integration test runs the real CLI against a fake model in four approval
  modes: `default`, `plan`, `auto` and `auto-edit` save the project memory
  file. A `default` run does not when the user's settings deny `write_file`,
  by that name or by its alias `WriteFile`. The test is part of the no-key
  integration lane, so it runs on every pull request.
- Each unit case was checked against a mutation of the fix that removes the
  behaviour it pins; every one of them fails under its mutation.
- On `main` the integration test fails for `default`, `plan` and `auto`, and
  passes for the `auto-edit` control and for the control that denies
  `write_file`.
