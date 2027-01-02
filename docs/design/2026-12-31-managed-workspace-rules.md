# Workspace rules from `.qwen/rules/` for Hosted Sessions

[English](2026-12-31-managed-workspace-rules.md) | [简体中文](2026-12-31-managed-workspace-rules.zh-CN.md)

Status: implemented in two PRs, see
[Implementation steps](#implementation-steps). Issue:
[#23466](https://github.com/QwenLM/qwen-code/issues/23466). Related:
[Rules in Qwen Code](../users/features/rules.md),
[Hosted instructions](2026-12-10-hosted-managed-instructions.md),
[Hierarchical Workspace instructions](2026-12-23-hosted-hierarchical-instructions.md),
and [Host instructions](2026-12-30-managed-host-instructions.md).

## Problem and current behavior

In Qwen Code, a project can keep rules in `.qwen/rules/**/*.md`. A rule without
`paths` (a baseline rule) is in the system prompt from the first request. A rule
with `paths` (a conditional rule) stays out of the prompt until a tool touches a
matching file.

A Hosted Session has no rules. The two earlier instruction designs list
`.qwen/rules` as a non-goal, and the existing channels do not replace it:

- **Workspace instructions** accept only files named `QWEN.md` or `AGENTS.md`. A
  host that sends `.qwen/rules/data/sql.md` gets `invalid_request`.
- **Host instructions** and every other layer are sent whole with each request
  and hold at most 64 KiB. A project with tens of thousands of characters of
  rules pays for all of them while the agent edits one document.

The local code cannot be used as it is:

- It reads the rules from the disk of the process. In Hosted, that is the disk
  of a Harness that many tenants share.
- It resolves symlinks with `realpath` on the same disk.
- It keeps the set of injected rules in memory and adds a rule to the tool
  result. After a compaction that drops the tool result, the rule is gone and is
  not injected again.

## Goals and scope boundaries

- A Session gets the baseline rules of its Workspace from the first request, and
  a conditional rule from the first request after a tool read or edited a
  matching file.
- The rules come from the Managed store. A host can supply them for an
  `EXTERNAL` Workspace. `LOCAL` and `SSH_LOCAL` Workspaces are imported.
- A Session keeps the rules it started with, and its active rules survive a
  recovery, a takeover by another Harness, and a compaction.
- Rules that are left out because of a limit are visible to the caller.
- A Workspace without rules sees no new prompt text and no change in its
  requests to the model.

Out of scope:

- Personal rules (`~/.qwen/rules/`) and rules from extensions.
- `.qwen/rules/` directories below the Workspace root.
- A setting that filters rules.
- Following live edits. A change needs a sync or a new import, as for Workspace
  instructions.
- A Web Shell screen for rules.

## Proposed solution

### 1. Trust

Hosted has no trust setting for a Workspace. Registering a Workspace, or
importing one from a host, is the act of trust, as it already is for `QWEN.md`
and `AGENTS.md`. Every rule in the store may therefore reach the model.

The Harness never looks for rules on its own disk. It loads its configuration in
safe mode, which skips them, and this does not change.

### 2. Storage

The rules are their own record on the root Workspace, with their own revision.
A migration adds two nullable columns to `ma_workspace`:

| Column           | Meaning                                                            |
| ---------------- | ------------------------------------------------------------------ |
| `rules_revision` | Revision of the record. Null: never set                            |
| `rules_files`    | JSON with the files, the skipped files, and whether a scan was cut |

```json
{
  "files": [{ "name": ".qwen/rules/data/sql.md", "text": "---\npaths: …" }],
  "skipped": [{ "name": ".qwen/rules/huge.md", "reason": "file_too_large" }],
  "truncated": false
}
```

- `name` is the path relative to the Workspace root. It must be in normal form,
  start with `.qwen/rules/` and end with `.md`.
- `text` is the whole file, with its frontmatter. The server does not parse it.
- Files are sorted by `name`, compared by UTF-16 code units, as locally.

The migration is not marked as compatible. An older server knows neither the new
resource kind nor the new record of section 5, so it could not read these
Sessions.

### 3. API

| Route                                                                 | Access             | Use                                |
| --------------------------------------------------------------------- | ------------------ | ---------------------------------- |
| `GET /v1/agents/workspaces/{workspaceId}/rules`                       | Workspace reader   | Read the record                    |
| `POST /v1/agents/workspaces/{workspaceId}/rules`                      | Workspace operator | Import again from the Workspace    |
| `GET /internal/managed-workspaces/v1/workspaces/{workspaceId}/rules`  | Operator           | Read the record                    |
| `POST /internal/managed-workspaces/v1/workspaces/{workspaceId}/rules` | Operator           | Replace the files (host sync)      |
| `workspace:materialize-external`, new optional field `ruleFiles`      | Operator           | Set the files with a new Workspace |

A host sync replaces the whole set:

```json
{
  "expectedRevision": 1,
  "ruleFiles": [{ "name": ".qwen/rules/base.md", "text": "BASE_MARKER" }]
}
```

- `expectedRevision` is omitted for the first write. A stale value is refused
  with `rules_revision_conflict`. A retry of the write that is already stored
  returns the stored record.
- An empty list removes all rules.
- An import is requested with `{ "expectedRevision": 1, "importFromWorkspace": true }`.
- When `ruleFiles` is present, `workspace:materialize-external` adds it to the
  request digest in sorted order. Without the field, the digest stays as it is.

Every read returns `revision`, `files`, `skipped` and `truncated`, and the write
routes return the same. The record leaves out an empty `skipped` and a false
`truncated`, as after every host sync.

### 4. Import

The first Session of a `LOCAL` or `SSH_LOCAL` Workspace whose `rules_revision` is
null imports the rules once. This includes Workspaces whose instructions were
imported before this feature existed.

The import uses the existing `instructions` operation of the file worker with a
new flag, `rules: true`. The worker then walks only `.qwen/rules`, with the
existing paging, depth, entry and time limits, and takes up to 256 files. It
takes regular files and does not follow symlinks, as locally. A linked rule file
is therefore not among the files that it names as left out. Unlike locally, this
includes `.qwen` and `.qwen/rules` themselves: if one of them is a link, there are
no rules. The worker answers each file whole or with the reason why it is left out:

```json
{
  "protocolVersion": 1,
  "rules": [
    { "name": ".qwen/rules/data/sql.md", "text": "---\npaths: …" },
    { "name": ".qwen/rules/huge.md", "skipped": "file_too_large" }
  ],
  "next": ".qwen/rules/huge.md",
  "truncated": false
}
```

A page holds at most 56 KiB of JSON, so a file must also fit in one page. The
server asks for at most 40 pages in 30 seconds, which is enough for a full set.

An older worker on an SSH node does not know the flag and answers the instruction
files of the root, without `rules`. The server takes this as storage that it
cannot read.

A failed read stores nothing and the next Session tries again. For storage that
the server cannot read, such as `EXTERNAL`, nothing is stored either, so the
first host sync needs no revision. An import on request is refused with
`workspace_files_unsupported`, so that an old worker does not remove stored
rules. The rules of an `EXTERNAL` Workspace come only from its host, through
`ruleFiles` or a host sync.

### 5. Session: pinned rules and active rules

**Pinned rules.** When the Harness first creates a Session, the server publishes
the files as one Session resource of the new kind `managed-workspace-rules` and
sends its reference as `workspaceRulesRef`, next to `workspaceInstructionsRef`.
The Harness saves the reference in the Session definition. Recovery and takeover
read the same resource, so a later sync or import affects only Sessions that are
created after it. A child Session gets a copy of its parent's resource.

**Active rules.** The Harness saves the names of the active rules in a new
journal record, `rules_state`, in the order in which they became active:

```json
{ "active": [".qwen/rules/data/sql.md"] }
```

It holds names only. The text comes from the pinned resource. A child Session
starts with no active rule, as a local subagent does.

If the rules are empty, nothing is published, and the Session has no reference.

### 6. Activation

After each round of tool calls, when all their results are saved, the Harness
matches the paths of the successful calls against each conditional rule that is
not active yet. If there is a new match, it saves `rules_state` before it builds
the next model request.

Nothing has to change where tool results are written. A Harness that continues a
Turn first repeats this step for the last saved round. If the previous Harness
stopped between the results and `rules_state`, the next one therefore reaches the
same state.

**Which paths count.** The Harness uses the path arguments that the local
scheduler uses (`extractToolFilePaths`), for the same fixed list of tools: read,
write, edit, notebook edit, `ls`, `grep`, `glob` (its root and its pattern), LSP,
and the two image tools. Unlike the CLI, it does not use the paths in a tool
result, such as the files that `grep` found. These do not count either:

- failed or refused calls;
- a `tool-result://` reference;
- a file of an extension (`extension_source`);
- Shell commands, MCP tools and client file tools.

**From a tool path to a rule path.** Tool paths are relative to the working
directory of the Session. Globs are relative to the Workspace root. The Harness
therefore joins the two before it matches:

| Working directory                      | Tool path            | Matched path         |
| -------------------------------------- | -------------------- | -------------------- |
| `.`                                    | `queries/report.sql` | `queries/report.sql` |
| `queries`                              | `report.sql`         | `queries/report.sql` |
| `.qwen-managed-worktrees/<id>/queries` | `report.sql`         | `queries/report.sql` |

The Broker already answers the working directory in `workspaceContext` of
`/runtimes:capabilities`. The server adds `projectRelative`: the same directory
with a Session worktree or child worktree mapped back to its repository
directory. The Harness asks once per Turn, and only if a path must be matched
against an inactive rule. The working directory cannot change while a Turn is
active, so one answer is enough. It must not be saved for later Turns, because it
can change between them.

An older server does not send `projectRelative`; the Harness then uses the
working directory itself. If the Broker does not answer or fails with a server
error, the Harness repeats the request for up to three minutes and then fails the
Turn, because a rule must not be missed without a sign.

The match is a pure string operation with the same glob options as locally. An
absolute path, a path that leaves the Workspace root, and the root itself match
nothing.

**Time limit.** Locally, a slow glob harms only the user who wrote it. In Hosted,
the globs come from tenants and are matched in a Harness that many tenants share,
and matching a pattern such as `*a*a*a*a*a*a*a*a*b` can block it for minutes.
The Harness therefore parses and matches in a separate V8 context that can be
stopped. The limits hold for the opening of a Session and for each round of tool
calls:

- Each rule gets a first try of 5 ms, so slow rules leave time for all the others.
- A rule that was stopped gets a second try of up to 100 ms after that, because a
  busy machine can make any rule slow once.
- All tries together get 1 second.
- After at most 100 ms of tries, the Harness lets other Sessions run.

A normal rule needs less than 1 ms. A rule that did not finish within these limits,
or whose check fails, is not used while the Session is attached. The baseline
layer then ends with a line that names it:

```text
Rules not used because checking them takes too long: .qwen/rules/slow.md
```

### 7. Place in the model request

Active rules go into the system prompt, not into the tool result:

```
agent → extension → Skill catalog → plan mode → todo
  → user → Workspace → baseline rules → active rules → additional
```

Each rule keeps the local form, and HTML comments are removed as locally:

```text
--- Rule from: .qwen/rules/data/sql.md ---
SQL_MARKER
--- End of Rule from: .qwen/rules/data/sql.md ---
```

| Model request                                     | Baseline rules | Active rules                         |
| ------------------------------------------------- | -------------- | ------------------------------------ |
| Main conversation                                 | yes            | yes                                  |
| Request repeated from a saved snapshot            | as saved       | as saved                             |
| `agent()` calls of a workflow                     | yes            | no, these agents have no tools       |
| Compaction that reuses the conversation's prompt  | yes            | yes                                  |
| Any other compaction                              | no             | no, it uses its own system prompt    |
| Permission classifier, prompt Hooks, `btw`, recap | no             | no, they use their own system prompt |

After any compaction, the next request of the main conversation has the same rules
as before it.

Host instructions stay a separate layer. Replacing, clearing or overriding them
for one Turn does not change the rules, and the other way round.

### 8. Limits

| Limit                               | Value     | Host sync | Import       |
| ----------------------------------- | --------- | --------- | ------------ |
| One file, UTF-8                     | 64 KiB    | refused   | file skipped |
| Files                               | 128       | refused   | rest skipped |
| All files together, UTF-8           | 512 KiB   | refused   | rest skipped |
| File name, UTF-8                    | 255 bytes | refused   | file skipped |
| Encoded record                      | 1 MiB     | refused   | rest skipped |
| Baseline rules in one model request | 64 KiB    | –         | –            |
| Active rules in one model request   | 64 KiB    | –         | –            |

- A refused sync answers `rules_too_large` and changes nothing. A file with NUL
  or malformed Unicode is refused with `invalid_request`, or skipped by an import.
- An import lists what it left out in `skipped`, each with a reason:
  `file_too_large`, `name_too_long`, `invalid_text`, `unreadable`, or
  `limit_reached` for the files after a limit of the whole set. `truncated` is
  true if the scan stopped before it saw every file, or could not read a
  directory. Such an import still replaces the stored rules: otherwise a Workspace
  with more than 256 rule files could never be imported again.
- An imported file must also fit in one answer of the file worker, which holds
  56 KiB of JSON. A file just below 64 KiB is therefore skipped.
- The limit of the encoded record counts the files, not `skipped`.
- The body limit is 1,280 KiB for the rules route, so that a record at its limit
  fits. For `workspace:materialize-external` it grows from 640 KiB to the same
  value.

The last two limits are applied by the Harness, because only the Harness knows
which rules are conditional. It takes baseline rules in name order and active
rules in the order of activation. A rule that does not fit is left out whole; the
ones after it are still tried. Rules are never cut, because half a rule can say
the opposite of the whole.

When a rule is left out, the layer ends with one line that names it:

```text
Rules not shown because of the context limit: .qwen/rules/large.md
```

This line and the one about slow rules count towards the 64 KiB. Room for all the
names is kept from the start, so a later line never pushes out a rule that was
shown before.

Context usage gets the entries `Workspace rules` and `Active rules`. The lines are
part of them, so a caller sees both the cost and what is missing.

### 9. Mixed versions

A Harness that supports rules advertises `workspace-rules/1`.

| Old part         | What happens                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| Harness          | A new Session is created without rules, and the server logs it. A Session with rules is not handed over to it. |
| Server           | It sends no `workspaceRulesRef`, so a new Harness behaves as today.                                            |
| SSH file worker  | Nothing is stored, and each new Session asks the node again until it is updated.                               |
| External Worker  | Not affected. No Worker request changes.                                                                       |
| Existing Session | It has no pinned rules and stays without them.                                                                 |

## Design decisions and rationale

- **System prompt instead of tool result.** Locally, a rule is added to the tool
  result, which keeps the provider's cached prefix. In Hosted, that place has
  three problems. The rule is lost in a compaction. It shares the 64 KiB inline
  limit of a tool result with the output. And tool results are saved in dozens of
  places, including the recovery code, which would all need the same step. The
  Hosted system prompt is already rebuilt before each request, because the todo
  list and the plan mode change during a Turn.
- **Activation from saved calls instead of at the tool call.** The rule state and
  the tool result cannot disagree after a crash, because one is computed from the
  other.
- **A time limit instead of a list of allowed globs.** Which patterns are slow
  depends on the glob library and on the path. A time limit covers all of them
  and does not refuse a rule that works in the CLI.
- **A record for the active names.** After a compaction, the old calls are no
  longer read when a Session opens, so the state cannot be computed again.
- **A separate record and revision.** Setting the Workspace text through the
  public API clears the imported instruction files. Rules in the same column would
  be lost. A Workspace that already has imported instructions would also never
  import its rules.
- **Parsing only in the Harness.** The local parser and glob library are the
  definition of the rule format. A second implementation in Java would drift.
- **The first Session imports, without a switch.** A repository that has rules
  expects them to apply, and the same text would apply in the CLI.

## Constraints and risks

- **Prompt cache.** An activation changes the system prompt, so the provider's
  cached conversation after it is lost once. Each conditional rule can cause this
  at most once per Session, and rules that match in the same round cost it once.
- **Prompt size.** The baseline rules and the active rules can add up to 128 KiB
  to every request.
- **Prompts change after the update.** New Sessions of a `LOCAL` Workspace that
  has a `.qwen/rules/` directory get its rules without any action. The release
  note must say so.
- **Differences from the CLI.** An import finds no rules if `.qwen` or
  `.qwen/rules` is itself a symlink. A rule that names the target of a symlink
  does not match a call that uses the link, because the Harness cannot resolve
  links in the Workspace. Paths that appear only in a tool result do not count.
  If a Hook rewrites the path of a call, the path that the model sent is
  matched.
- **A new file.** A `write_file` call that creates a file activates the rule only
  for the next request, as locally.
- **Broken frontmatter.** The parser is the local one, and it is lenient. A rule
  whose frontmatter cannot be parsed or is not closed counts as a baseline rule. It
  is then in every request, which context usage shows. A broken value such as
  `paths: [` is taken as a glob that matches nothing, so the rule never becomes
  active.
- **Interrupted Turn.** If a Turn is cancelled after the results of a round are
  saved and before `rules_state` is, the rule stays inactive until the next
  matching call. If it is cancelled later, the rule stays active.
- **Slow rules.** The time limits depend on the load of the Harness, so a rule near
  the limit can be used in one Harness and left out in another. If many rules are
  slow, the time for second tries runs out, and a rule that needs between 5 ms and
  100 ms can be left out too.
- **Storage and memory.** Each Session stores its own copy of the rules, up to
  1 MiB, as it does for Skills, and the Harness keeps them in memory while the
  Session is attached. Measured per Session: about 70 KB for 10 rules of 3 KB, and
  about 750 KB at the limits.
- **Visibility.** Everyone who can read the Workspace can read its rules.
- **Rollback.** A server without the migration is refused by the schema check. A
  Harness without the feature cannot open a Session that has a `rules_state`
  record, so Harnesses must not be rolled back while such Sessions are in use.

## Implementation steps

1. **PR 1: server and Harness.** This is complete for `EXTERNAL` Workspaces.
   - Server: the migration, the record, the limits, the internal routes,
     `ruleFiles`, publishing and pinning, `projectRelative`, and the refusal to
     hand a Session with rules to an old Harness.
   - Harness: parsing, baseline rules, activation, `rules_state`, limits, context
     usage, recovery, and the capability `workspace-rules/1`. Baseline and
     conditional rules ship together. Otherwise conditional rules would be
     ignored without any sign.
2. **PR 2: import.** The worker flag, the first import, `skipped` and
   `truncated`, and the public routes with the OpenAPI contract. The user
   documentation and the operator documentation are completed here.

Host sync comes first because it needs no change in a Worker and serves
`EXTERNAL` Workspaces.

The new kind and the new record must be registered wherever the existing ones are
listed: the resource size limits on the server and in the Store client, the
recovery reader on the server, the recovery and restore sessions of the Harness,
the enabled record domains, and the shared record schema with its Java copy. A
Session that is imported from another system is treated as for Workspace
instructions.

## Validation plan

- Java: name checks, order, every limit at and just over its value with
  multi-byte text, conflict, retry, removal with an empty list, unchanged
  materialization digest without `ruleFiles`, access checks, and a `POST` of the
  Workspace text that leaves the rules alone.
- Java against MySQL: the migration, and two first Sessions that import at the
  same time.
- Pinning: a sync between two Sessions, a child Session after a sync, and a
  Session in a worktree.
- Harness: activation for each path tool; no activation for failed calls, Shell
  commands, `tool-result://` and extension files; a path that leaves the root; a
  changed working directory between two Turns; a second match; several rules that
  match in one round; and more slow globs than the time limit allows, together with
  a normal one that must still work.
- Parity: the same rule files and paths give the same matches in the local
  registry and in the Harness.
- Recovery: a stop before and after `rules_state` is saved, a takeover by another
  Harness, a wait for approval, and a compaction inside and between Turns.
- Worker: paging, limits, symlinks that are skipped, and files and directories
  that cannot be read. On the server: an older worker, which must store nothing.
- End to end through the server and two Harnesses, with the model requests
  captured, for every row of the table below.

## Acceptance criteria

The Workspace has `.qwen/rules/base.md` with `BASE_MARKER` and
`.qwen/rules/data/sql.md` with the glob `queries/**/*.sql` and `SQL_MARKER`.
Every row is checked with a host sync in PR 1 and with an import in PR 2.

| Step                                                                           | Markers in the model request              |
| ------------------------------------------------------------------------------ | ----------------------------------------- |
| First request                                                                  | `BASE_MARKER` only                        |
| After reading `README.md`                                                      | `BASE_MARKER` only                        |
| After reading or editing `queries/report.sql`                                  | both, each exactly once                   |
| After reading a second matching file                                           | both, each exactly once                   |
| Session in `queries` reads `report.sql`                                        | both                                      |
| Another Harness takes over after the activation                                | both                                      |
| A compaction removes the matching call                                         | both                                      |
| Session A reads `queries/report.sql`, Session B of the same Workspace does not | A both, B `BASE_MARKER` only              |
| The rules are synced while Session A runs                                      | A the old text, a new Session the new one |
| One Turn overrides the host instructions, then they are cleared                | the rules do not change                   |

In addition:

- No request contains a rule of another Workspace or of the Harness's own home
  directory.
- The text of an inactive rule appears in no model request.
- A rule that is over a limit is named in the API answer or in context usage.
- Without a `.qwen/rules/` directory, the model requests are the same as before.

## Open questions

None. The place of active rules and the meaning of trust were decided on
2026-12-31.
