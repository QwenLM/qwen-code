# Managed memory writes in one-shot runs

[English](2026-12-19-headless-managed-memory-write.md) | [简体中文](2026-12-19-headless-managed-memory-write.zh-CN.md)

Status: implemented, 2026-12-19; revised 2026-12-21 after review, when the
origin of a deny moved onto the rule object. Fixes #15597.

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

1. `loadCliConfig` (`packages/serve/src/support/config/config.ts`) denies the
   tools that
   need a prompt when nobody can answer one: a non-interactive, non-bare,
   non-ACP run with text input in the `default`, `plan` or `auto` mode gets
   `shell`, `monitor`, `edit` and `write_file` on the deny list (`auto-edit`
   only `shell` and `monitor`) unless the caller allowed the tool explicitly.
   The names go on the same list as the user's own rules and are handed to the
   core `Config` as `excludeTools`.
2. The memory agents (the extractor, the two dreamers and the `remember` tool)
   run under `createMemoryScopedAgentConfig`
   (`packages/core/src/memory/memory-scoped-agent-config.ts`).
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
- Nothing the user configured loses force. A deny rule, `--exclude-tools`,
  `tools.exclude` and a session rule a hook added keep their effect on the
  memory agents, including a deny persisted while the session runs. For a write
  that this change enables — one the one-shot deny used to refuse — a rule that
  asks and the core tool allowlist keep their effect too. In the other modes
  nothing changes: a rule that asks is answered as before, and the scope offers
  its tools as before, allowlist included.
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
them to a second list, `implicitExcludeTools`. A tool the user already denied is
not recorded, whatever spelling the deny has: the name itself, an alias such as
`WriteFile` or `Write`, or the category that covers the tool, such as `Edit` for
`write_file`. A deny with a path specifier covers that path only, so it does not
count.

The record is tied to the rule, not to the mode: a caller who passes
`--allowed-tools write_file` has no implicit deny for `write_file`, and nothing
is recorded for it.

### The config carries it

`ConfigParameters.implicitExcludeTools` and `Config.getImplicitExcludeTools()`
carry the list from the CLI to the core. The default is empty, which is what an
interactive session, ACP, stream-JSON input (where approvals can be sent as
messages) and a `yolo` run get. An `auto-edit` run records `shell` and
`monitor`, the tools it denies, and no file tool: nothing this change lifts is
recorded there, so the mode is unchanged.

### The permission manager keeps the origin

`PermissionManager.initialize()` reads `getImplicitExcludeTools()` and marks the
deny rules it parses from those names as host-added. The mark is on the rule
object, and it moves one way only:

- a deny added later is a new rule and is never marked, whatever its spelling; a
  deny a `PermissionRequest` hook adds is a session rule and is never marked;
- a deny added again in the same words as a host rule unmarks that rule;
- a replaced deny list keeps a mark only for a rule object it still holds.

`listMatchingDenyRules` reports every deny rule that matches a call, in the
order the rules are consulted, with its scope and its mark.

### A host-only deny is treated as absent

In the scoped manager's `evaluate`, after the session decision is known, a
`deny` for `edit` or `write_file` counts as the host's own when every deny rule
that matches the call is marked host-added. Two things still deny the write
then, because `main` denies it too in that run:

- the core tool allowlist (`tools.core`, `--core-tools`) is active and does not
  list the tool;
- a rule the user configured asks for the tool. The worker runs without prompts,
  so an `ask` would be executed; it is answered with `deny`.

Otherwise the scoped decision stands. In every other case the merge uses the
session decision unchanged.

The scope also withholds a writer that the one-shot deny covers and the core
tool allowlist leaves out — only such a writer. In every other mode the scope
offers its tools as before, whatever the allowlist says: an `auto-edit` worker
saves with an allowlist that omits the writers, as it does on `main`. The
scope's readers are not touched.

### What stays in force

`Same run` below is a one-shot `default`, `plan` or `auto` run. The rows for a
rule that asks and for the core tool allowlist apply to the write this change
enables in that run; in every other mode both are applied as before.

| Case                                                                                                                       | Decision for a memory agent              |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| One-shot `default` / `plan` / `auto`, write inside the memory roots                                                        | allow (was deny)                         |
| Same run, a path outside the roots (`src/a.ts`, the other root when excluded, `pinned/`)                                   | deny                                     |
| Same run, `edit` / `write_file` denied in settings, `tools.exclude` or `--exclude-tools`, by name, by alias or by category | deny                                     |
| Same run, a deny persisted during the run, in the same words or in others                                                  | deny                                     |
| Same run, a user rule that asks for the tool                                                                               | deny (the worker cannot answer a prompt) |
| Same run, a hook denied the tool for the session                                                                           | deny                                     |
| Same run, any other tool (`shell`, `monitor`)                                                                              | unchanged                                |
| Same run, the core tool allowlist leaves the writer out                                                                    | not registered, deny                     |
| `auto-edit` with a core tool allowlist that leaves the writer out                                                          | allow, as before                         |
| `auto-edit`, `yolo`, interactive, ACP, stream-JSON, everything else                                                        | unchanged                                |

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
- **Tell the host's deny by its text.** Comparing rule strings cannot tell a
  host rule from a deny the user persists during the run in the same words, and
  the first matching rule can be the host's while a later one is the user's.
  The mark on the rule object answers both.

## Constraints

- The mark is by rule object, so a rule's text never stands in for a user rule:
  the user adding the same words again removes the mark.
- `getImplicitExcludeTools` is read once, in `PermissionManager.initialize()`.
  The one-shot rule is decided before the session starts, so the list does not
  change during a run.
- A `PermissionManagerConfig` without the getter (an SDK host, a test double)
  marks nothing; the scoped manager then honours every deny, as it did before
  this change.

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

- Unit tests on the scoped configuration, over a base manager double, cover each
  row of the table above: the host-only deny no longer stops a write inside the
  roots; a user deny, an empty record, a user rule that asks (with and without
  the bypass the `remember` scope uses), a deny persisted later behind the
  host's, a hook's session deny, a writer the core tool allowlist leaves out and
  a path outside the roots all keep their decision; the exemption does not reach
  `shell`. Two cases pin the reach of the allowlist check: a writer no one-shot
  deny covers stays offered under it, and so does a scoped reader under the
  one-shot deny.
- Unit tests on a real `PermissionManager` pin the origin: the recorded rules
  and only they are marked; a deny persisted later, in a spelling that covers
  the tool, is not marked; the same words added again remove the mark; a mark
  survives a replacement only by identity; a session rule is never marked. The
  same file drives the scoped manager over that real manager: allow over the
  host deny alone, deny over a rule that asks, over a writer the allowlist
  leaves out, and from the moment a deny is persisted during the run; and allow,
  with the writer offered, under the same allowlist where no host deny covers
  the writer.
- A CLI configuration test pins what the host records for `-p`: in `default`, in
  `auto-edit` (which records `shell` and `monitor` and no file tool), with
  `--allowed-tools write_file`, with a user deny for `edit` (which leaves both
  file tools unrecorded) and with one for `Write` (which leaves `write_file`
  unrecorded and `edit` recorded).
- An integration test runs the real CLI against a fake model. `default`, `plan`,
  `auto` and `auto-edit` save the project memory file. A `default` run does not
  when the user's settings deny `write_file`, by that name or by its alias
  `WriteFile`; nor when a rule asks for `write_file` (the writer is offered and
  called, and the call is refused); nor when the core tool allowlist leaves the
  writer out (the writer is not offered). In `auto-edit` the same allowlist does
  not stop the run from saving. The ask control, the allowlist control and the
  `auto-edit` allowlist control count the extractor's requests first — by a
  fixed line of its instructions, not by its tools — before reading the tools
  in them; the two deny controls assert only that the file is absent. The
  test is part of the no-key integration lane, so it runs on every pull
  request.
- Before this revision, on the head the review examined, the two new integration
  cases failed: the file was saved although a rule asked, and the writer was
  offered although the allowlist left it out.
- Each unit case was checked against a mutation of the fix that removes the
  behaviour it pins; every one of them fails under its mutation.
- On `main` the integration test fails for `default`, `plan` and `auto`, and
  passes for the `auto-edit` control and for the control that denies
  `write_file`.
