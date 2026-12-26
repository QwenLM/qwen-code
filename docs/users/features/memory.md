# Memory

Every Qwen Code session starts with a fresh context window. Three mechanisms carry knowledge across sessions so you don't have to re-explain yourself every time:

- **QWEN.md** — instructions _you_ write once and Qwen reads every session
- **Auto-memory** — notes Qwen writes itself based on what it learns from you
- **External memory (`context_search`)** — an optional MCP tool Qwen calls on demand to search Mem0 or a local session index

> **Memory is advisory context, not an enforcement gate.** `QWEN.md` and auto-memory guide the model through prompt context, but they do not block or intercept tool calls. If the model ignores a stored rule, actions still follow the normal approval flow. For standing restrictions that must hold deterministically (such as blocking shell commands or requiring explicit confirmation before certain tool calls), use [`permissions.deny` / `permissions.ask`](../configuration/settings.md#permissions) (or `/permissions`). A [`PreToolUse` hook](./hooks.md) can also block a call, but it is weaker than a permission rule: a hook that fails or times out lets the call through unless it sets [`"onFailure": "block"`](./hooks.md#block-the-action-when-a-hook-fails), and a hook that is disabled in settings or auto-muted after repeated failures never runs at all.

---

## QWEN.md: your instructions to Qwen

QWEN.md is a plain text file where you write things Qwen should always know about your project or your preferences. Think of it as a permanent briefing that loads at the start of every conversation.

### What to put in QWEN.md

Add things you'd otherwise have to repeat every session:

- Build and test commands (`npm run test`, `make build`)
- Coding conventions your team follows ("all new files must have JSDoc comments")
- Architectural decisions ("we use the repository pattern, never call the database directly from controllers")
- Personal preferences ("always use pnpm, not npm")
- A verification policy for high-stakes work — for example "verify against the database before concluding" (see [Enforce evidence-based conclusions](../common-workflow.md#enforce-evidence-based-conclusions) for a ready-made template)

Don't include things Qwen can figure out by reading your code. QWEN.md works best when it's short and specific — the longer it gets, the less reliably Qwen follows it.

### Where to create QWEN.md

| File                          | Who it applies to                                |
| ----------------------------- | ------------------------------------------------ |
| `~/.qwen/QWEN.md`             | You, across all your projects                    |
| `QWEN.md` in the project root | Your whole team (commit it to source control)    |
| `.qwen/QWEN.local.md`         | Only you, only in this project (keep out of git) |

You can have any combination of these. Qwen loads all of them when you start a session.

If your repository already has an `AGENTS.md` file for other AI tools, Qwen reads that too. No need to duplicate instructions.

#### When to use `.qwen/QWEN.local.md`

Use it for **project-specific but personal** instructions — things that belong to this project but shouldn't be shared with the team:

- Your own cluster ID, container registry namespace, or cloud account
- A personal debug command that hardcodes your local environment
- Notes you want Qwen to know about your work-in-progress, but not commit

It loads **after** the shared project `QWEN.md`, so your local instructions can supplement or override the team's.

**You must gitignore it yourself.** Although `.qwen/` is often treated as a local directory, qwen-code does not generate a `.gitignore` for you, and some projects commit `.qwen/settings.json`. Add this line to your `.gitignore` (or to your global git ignore):

```
.qwen/QWEN.local.md
```

### Generate one automatically with `/init`

Run `/init` and Qwen will analyze your codebase to create a starter QWEN.md with build commands, test instructions, and conventions it finds. If one already exists, it suggests additions instead of overwriting.

### Reference other files

You can point QWEN.md at other files so Qwen reads them too:

```markdown
See @README.md for project overview.

# Conventions

- Git workflow: @docs/git-workflow.md
```

Use `@path/to/file` anywhere in QWEN.md. Relative paths resolve from the QWEN.md file itself.

---

## Auto-memory: what Qwen learns about you

Auto-memory runs in the background. After each of your conversations, Qwen quietly saves useful things it learned — your preferences, feedback you gave, project context — so it can use them in future sessions without you repeating yourself.

This is different from QWEN.md: you don't write it, Qwen does.

When a turn that answers a message relayed by a [channel](./channels/overview) — GitHub, Telegram, DingTalk and the others — ends, Qwen runs no extraction and schedules no [periodic cleanup](#periodic-cleanup): the sender is often not you, and extracting after every relayed message would add model calls to each one. In a session that also takes your own prompts, such as one bound to a pull request, extraction after your next prompt still reads the recent conversation, so relayed messages still in it can be learned from. Memory recall is unaffected: a reply to a channel message can draw on what is already saved. A channel chat keeps durable context in [channel memory](./channels/overview#channel-memory) instead.

### What Qwen saves

Qwen looks for four kinds of things worth remembering:

| What                    | Examples                                                 |
| ----------------------- | -------------------------------------------------------- |
| **About you**           | Your role, background, how you like to work              |
| **Your feedback**       | Corrections you made, approaches you confirmed           |
| **Project context**     | Ongoing work, decisions, goals not obvious from the code |
| **External references** | Dashboards, ticket trackers, docs links you mentioned    |

Qwen doesn't save everything — only things that would actually be useful next time.

### Where it's stored

Project auto-memory lives at `~/.qwen/projects/<encoded-workspace-path>/memory/` by default. Qwen uses the directory where the session starts or the registered workspace in `qwen serve`. A task worktree created from that workspace uses the same private project memory. When you open a new session directly in a linked worktree, its own checkout path selects the memory folder.

Topic files are plain Markdown. Edit the topics to update project memory and let Qwen generate the project index.

`MEMORY.md` is a compact index of links to topic files. Qwen caps the generated project index and its loaded content at 200 lines and 25,000 UTF-16 code units. A model with a context window below 128K loads up to 100 lines and 12,500 code units. Line endings are normalized before budgeting. Under size pressure, complete ordinary entries of up to 150 code units get space before longer entries. The retained entries keep their original order and each Markdown link stays intact.

When rebuilding omits entries, the saved warning reports the dropped count and up to three names for each limit, including the topic-file scan cap where applicable. The counts stay separate because one grouped team entry can represent several files. The linked topic files remain available for on-demand recall. Merge redundant topics, remove obsolete ones, or shorten frontmatter names and descriptions to fit more saved topics in the index.

The warning for a partially loaded index distinguishes the line and character budgets. Shortening descriptions can help with the total character budget even when no entry exceeds the ordinary line length. For entries matching the generated format, that advice accounts for names and links, including grouped links; prune or merge entries when those links alone consume the budget. Hand-edited formats or grouped suffixes that could instead be description text receive possible remedies without a promise that shortening will fit. If the entry-count limit is exceeded, entries must still be pruned or merged: shortening a description does not reduce the number of entries. When both budgets are exceeded, reducing the index to 200 entries may still require shorter descriptions or fewer entries to meet the character budget; the warning reports the actual candidate count. Shortening to 150 units per entry is not always enough to meet the 25,000-unit total.

The project budget includes its trailing notices. User and team indexes can display one bounded writer notice in addition to their entry budget. Regenerating a saturated index can refill space freed by shorter descriptions. Edit the topic files' `description` frontmatter and check the regenerated index. An empty description can fall back to the memory type. Shorten display metadata or merge topics to preserve complete links.

#### Bringing in memory from an older worktree

Run `/memory migrate-worktree <old path>` in an interactive session to review useful topics from a single older library. Use the former checkout path or its memory directory under the active memory base. Qwen shows the source, destination, proposed changes and conflicts before asking for confirmation. Approval applies the changes to the current workspace's project memory. The original library stays available. Both libraries must fit within the model's context window and the 512 KiB migration input limit. The model can return up to 8,192 output tokens per proposal.

#### Pinned memory

Put hand-curated documents that automatic memory maintenance should preserve
under `pinned/` in a managed-memory directory, for example
`~/.qwen/projects/<project>/memory/pinned/architecture.md` or
`~/.qwen/memories/pinned/preferences.md`. Use the same frontmatter as other
memory documents. Valid pinned files are readable by Qwen and are included the
next time `MEMORY.md` is rebuilt, under the same size and file-count limits as
other memory documents.

Only the top-level `pinned/` directory directly inside a managed-memory root is
protected; nested directories such as `memory/project/pinned/` are ordinary
writable memory. Automatic extraction and Dream workers match the reserved
directory name case-insensitively.

Automatic extraction is instructed to leave pinned records and their valid
index entries unchanged, while Dream is instructed to skip `pinned/` during
consolidation. Automatic extraction, background Dream, and the manual `/dream`
slash command all run through scoped workers that enforce the pinned-file
boundary on their write and edit tools, including paths that resolve through a
symlink into `pinned/`. Command-line deletion is closed off too: only the
project Dream worker holds a shell, and its policy is read-only, while
automatic extraction and the user-memory Dream worker hold no shell at all. You
still control these files directly and can remove them with an explicit
`/forget` request.

#### Archiving and pruning memory

`MEMORY.md` is generated from the active topic files in each managed-memory
directory, so deleting lines only in `MEMORY.md` will not survive the next
index rebuild. To permanently remove stale memories and rebuild `MEMORY.md` in
one step, run `/forget <text>`.

To retire stale topic files without deleting them, move them under the
top-level `archive/` directory inside a managed-memory root — for example
`~/.qwen/projects/<project>/memory/archive/`, `~/.qwen/memories/archive/`, or
`.qwen/team-memory/archive/`. Files under top-level `archive/` stay on disk and
are opted out of `MEMORY.md` index rebuilds, automatic recall, `search_memory`,
`/forget`, Dream consolidation, and metadata or worktree migration.

Only the top-level `archive/` directory directly inside a managed-memory root
is opted out (matched case-insensitively); nested directories such as
`memory/project/archive/` remain ordinary active memory. Automatic extraction,
`/remember`, and forked Dream workers enforce a read-only boundary on top-level
`archive/`, so background maintenance will not overwrite, edit, or delete
archived files.

Moving files into or out of `archive/` by hand does not rewrite the generated
`MEMORY.md`; the index is regenerated the next time Qwen writes memory in that
scope (automatic extraction, `/remember`, `/forget`, or a `/dream` run that
changed something). `/forget` does not scan `archive/` — to delete an archived
memory permanently, remove the file itself, and to restore one, move it back
out. Archiving is not a tombstone either: automatic extraction and `/remember`
do not consult archived files, so a fact still under discussion may be saved
again as a new active topic.

If a large `MEMORY.md` catalog is triggering the always-on context warning, you
can also enable [structured recall](#structured-recall-opt-in)
(`memory.enableStructuredRecall: true`) so the flat catalog is no longer loaded
into always-on session context.

### Periodic cleanup

Qwen periodically goes through its saved memories to remove duplicates and clean up outdated entries. This runs automatically in the background once a day after enough sessions have accumulated. You can trigger it manually with `/dream` if you want it to run now.

Your session continues normally while cleanup runs in the background.

### Turning it on or off

Auto-memory is on by default. To toggle it, open `/memory` and use the switches at the top. You can turn off just the automatic saving, just the periodic cleanup, or both.

You can also set them in `~/.qwen/settings.json` (applies to all projects) or `.qwen/settings.json` (this project only):

```json
{
  "memory": {
    "enableManagedAutoMemory": true,
    "enableManagedAutoDream": true
  }
}
```

### Slow prompt processing with llama.cpp or Ollama

Some llama.cpp and Ollama setups running hybrid or recurrent models can only resume prompt processing from saved checkpoints. If the first changed token is earlier than every usable checkpoint, the server may reprocess the entire prompt instead of just the new tokens.

In Qwen Code 0.25.1, the flat `MEMORY.md` catalog moved to the end of each main chat request, even between tool calls in the same turn. A large catalog could put the first changed token before the saved checkpoints, as seen in [#14203](https://github.com/QwenLM/qwen-code/issues/14203). Newer versions keep an unchanged catalog in place during normal tool continuations, so it no longer moves on every step. Other changes to the prompt, such as context compaction, can still limit cache reuse.

If your server logs repeatedly report `forcing full prompt re-processing`, upgrade Qwen Code first. To check whether the catalog is contributing, set `memory.enableManagedAutoMemory` to `false` in `settings.json`, restart Qwen Code (or the `qwen serve` daemon), and compare the server logs for the same model and multi-step prompt in a fresh session. This disables automatic saving and omits the catalog from new requests without deleting saved notes or affecting `QWEN.md`. It does not guarantee cache reuse.

### Structured recall (opt-in)

By default Qwen reads memory as a flat `MEMORY.md` index. The structured protocol replaces that with a hierarchical memory tree, injects only the subtree relevant to your current request, and gives Qwen a `search_memory` tool to pull full entries on demand — which costs fewer tokens once a memory collection grows past a handful of files.

It is off by default. Turn it on in `settings.json` (restart required):

```json
{
  "memory": {
    "enableStructuredRecall": true
  }
}
```

or for a single run with `QWEN_CODE_MEMORY_STRUCTURED_RECALL=1`.

Turning it on starts a background metadata migration: each memory file gains the frontmatter (category, keywords, usage scenarios) that recall needs. It runs in small batches of at most 10 files per turn and only rewrites frontmatter, never the body of a note. While the setting is off the migration is never scheduled, so nothing is rewritten and no background model calls are made.

### Team memory (shared with collaborators)

By default, auto-memory is **private to you** — it lives under your home directory and is never shared. Team memory is an opt-in tier that the whole team shares **through git**.

When enabled, Qwen gains a third memory directory at `.qwen/team-memory/` **inside the repository**. It uses the same one-file-per-memory layout and `MEMORY.md` index as the private tiers. Because it is committed to the repo, it is shared with every collaborator the normal way: you `git pull` to receive teammates' memories and commit/push to share yours. Qwen routes durable, project-wide knowledge here — conventions every contributor must follow, shared reference pointers (trackers, dashboards) — while personal and fast-decaying notes stay private.

Enable it per project (or globally) in `settings.json`:

```json
{
  "memory": {
    "enableTeamMemory": true
  }
}
```

It is **off by default**. Keep these caveats in mind:

- **It is source-controlled and visible to everyone with repo access.** Treat a team memory like committing to the repo.
- **Secrets are blocked.** Writes to `.qwen/team-memory/` are scanned for credentials (API keys, tokens, private keys); a detected secret is rejected, never written. The scan is a backstop, not a guarantee — don't put sensitive data there.
- **Changes are reviewable.** Team memory writes appear in `git status` / the PR diff like any other file, so they can be reviewed before they're committed. In the default approval mode Qwen also asks before each team write; in `AUTO_EDIT`/YOLO mode (where you've opted into auto-approval) they are applied without a prompt but still surface in the diff.
- **The directory must be git-tracked.** If your project's `.gitignore` excludes `.qwen/*`, re-include the path so it can be shared:

  ```gitignore
  !.qwen/team-memory/
  !.qwen/team-memory/**
  ```

  Caveat: use the file-glob ignore form (`.qwen/*`), not a directory form with a trailing slash (`.qwen/`). A directory-form ignore makes git skip the folder entirely, so a `!`-reinclude below it is a no-op and the team tier stays silently empty in git. Qwen warns once at startup when the tier is enabled but its directory is git-ignored or outside any git repository, so this misconfiguration does not pass unnoticed.

`QWEN_CODE_MEMORY_TEAM=1` / `=0` overrides the setting for a single run.

### Automatic git sync (optional)

By default you share team memory with the normal git workflow (`pull` to receive, `commit`/`push` to share). To have Qwen do it for you, enable sync:

```json
{
  "memory": {
    "enableTeamMemory": true,
    "enableTeamMemorySync": true
  }
}
```

When on, at session start Qwen best-effort syncs the `.qwen/team-memory/` directory: it rebuilds the shared `MEMORY.md` index, fast-forward-pulls collaborators' updates **first**, then commits your team-memory changes on top, and pushes **only that sync commit** (via an explicit single-branch refspec) — so the index you load reflects the latest. It only **stages** the team directory (your other working changes are never committed), and never blocks the session on a git failure. Off by default. `QWEN_CODE_MEMORY_TEAM_SYNC=1` / `=0` overrides the setting for a single run.

Two things to know before enabling it:

- **The fast-forward pull acts on your whole current branch, not just `.qwen/team-memory/`** (git has no path-scoped pull). So sync will fast-forward your branch to the remote tip. The push, by contrast, is scoped: it publishes **only the commit this sync just created**, so it never pushes other unpushed commits you have — if your branch is already ahead of upstream, sync commits locally and skips the push. Enable it on branches where the fast-forward pull is fine — or run it on a dedicated checkout.
- **A diverged branch is left untouched** (`--ff-only` never merges). When that happens sync simply does nothing that session; resolve the divergence (`git pull`) and it resumes. A branch with no upstream (no tracking configuration) still commits locally but skips the push — there is nowhere to push to.

---

## Commands

### `/memory`

Opens the Memory panel. In Web Shell, files stay read-only when their complete text is unavailable, including files that exceed the content limit, files that change during a read, and files with a byte-order mark or invalid UTF-8. If a file changed during a read, select its memory tab again to retry.

From here you can:

- Turn auto-memory saving on or off
- Turn periodic cleanup (dream) on or off
- Open your personal QWEN.md (`~/.qwen/QWEN.md`)
- Open the project QWEN.md
- Browse the auto-memory folder

In Web Shell, use **Refresh** inside the Memory panel to reload the file list and selected file's content. If a temporary read failure made the file read-only, resolve the problem and click **Refresh** to retry without closing the panel. Editing is restored only after a complete read; truncated content remains read-only. A refresh is confirmed after the selected file loads completely or is confirmed absent. If the file-list refresh fails, the panel shows an error. If memory changes while the file list is refreshing, the panel asks you to refresh again with a status message; nothing is written to disk. Your unsaved draft stays in place when the refresh fails or is superseded before reloading the selected file. A refresh that reloads the selected file replaces the draft. To use `/memory refresh` from the composer, close the panel first; the command reopens it and the normal initial load reads the content.

### `/memory migrate-team`

Migrates the **team memory** tier (`.qwen/team-memory/`) to the structured metadata format: each file gains the frontmatter (name, description, category, keywords, usage scenarios) that memory recall needs. Personal and project memory are migrated automatically in the background once [structured recall](#structured-recall-opt-in) is enabled; team memory is shared through git, so the rewrite runs only on explicit request and shows up as a reviewable commit. Run it once per repository in a trusted workspace with team memory enabled.

### `/memory show`

Prints the combined memory content the session carries right now: the hierarchical context files (QWEN.md and the other context files that were loaded), then the auto-memory prompt and the auto-memory context, separated by `---`. Run it after editing QWEN.md or running `/remember`, `/forget` or `/dream` to confirm what Qwen receives, instead of opening each file. When context files are loaded, the output starts with their count; when everything is empty, it says whether context files are loaded but empty or none are loaded. Interactive sessions only.

### `/init`

Generates a starter QWEN.md for your project. Qwen reads your codebase and fills in build commands, test instructions, and conventions it discovers.

### `/remember <text>`

Immediately saves something to auto-memory without waiting for Qwen to pick it up automatically:

```
/remember always use snake_case for Python variable names
/remember the staging environment is at staging.example.com
```

Entries saved with `/remember` are advisory context, not enforced rules. For restrictions that must be enforced before a tool runs, use `/permissions` ([`permissions.deny`](../configuration/settings.md#permissions)); a [`PreToolUse` hook](./hooks.md) also blocks, but only while it actually runs — see the note at the top of this page.

### `/forget <text>`

Removes auto-memory entries that match your description:

```
/forget old workaround for the login bug
```

### `/dream`

Runs the memory cleanup now instead of waiting for the automatic schedule:

```
/dream
```

---

## External Memory (`context_search`)

In addition to `QWEN.md` and auto-memory, Qwen Code can query external memory services and local session indexes through the `context_search` MCP tool. Unlike `QWEN.md` and auto-memory, `context_search` is called by the model on demand — nothing is recalled or sent automatically at each turn:

- **Mem0 (built-in adapter):** Configure `memory.mem0` in `~/.qwen/settings.json` to connect to Mem0 Platform V3, PolarDB, or self-hosted Mem0 OSS. See [Mem0](./mem0.md) for setup and optional write confirmation.
- **External Context MCP Profile v1 servers:** Any stdio or HTTP MCP server implementing the `context_search({ query })` contract can be registered with `qwen mcp add` or `mcpServers` in `settings.json` (set `"includeTools": ["context_search"]` so only `context_search` is exposed for a Profile v1 server).

Each entry registers its own server, and more than one can be active at once — Qwen exposes each server's `context_search` separately (for example, `mcp__external-context__context_search` and `mcp__deja-context__context_search`) and the model chooses between them, so enable only the corpus you want searched, or name the backend in your request.

Whichever backend you use, the matches `context_search` returns are added to Qwen's context and sent to the model provider configured for the session, and calls are approval-gated unless you allow them — a local index keeps the search local, not the results. In Auto Mode the query and a bounded copy of the arguments also go to the classifier model.

### deja-vu

A local CLI and MCP server that indexes the session transcripts coding agents (Qwen Code, Claude Code, Codex, Cursor, and others) already write to disk using local BM25 search, with no model calls or API keys required to build or query the index.

- **Repository:** https://github.com/vshulcz/deja-vu
- **Cost:** Free and open source (MIT)
- **Best for:** Searching past sessions across Qwen Code and other local coding agents on the same machine

#### Available Tools

- `context_search` — Search indexed local session transcripts (`deja mcp --context-search`)

#### Setup

1. Install the `deja` binary (for example, `brew install deja-vu`, `npm install -g @vshulcz/deja-vu`, or from the [GitHub releases](https://github.com/vshulcz/deja-vu/releases)) and build the initial index (`deja index`).
2. Register the server using either method below:

**Method 1: CLI command**

```bash
qwen mcp add deja-context deja mcp --context-search --timeout 8000 --include-tools context_search
```

**Method 2: `settings.json`**

```json
{
  "mcpServers": {
    "deja-context": {
      "command": "deja",
      "args": ["mcp", "--context-search"],
      "timeout": 8000,
      "includeTools": ["context_search"]
    }
  }
}
```

3. Run `/mcp` to confirm `deja-context` is connected. A normal interactive
   session picks up the new entry without a restart. If the server is
   missing, check the [MCP server approval and session restrictions](./mcp.md#server-approval-and-session-restrictions).

To remove the server later, run `qwen mcp remove deja-context` (or delete the
`deja-context` entry from `mcpServers` in `~/.qwen/settings.json`); a running
interactive session picks up the removal without a restart.

---

## Troubleshooting

### Qwen isn't following my QWEN.md

Open `/memory` to see which files are loaded. If your file isn't listed, Qwen can't see it — make sure it's in the project root or `~/.qwen/`.

Instructions work better when they're specific:

- ✓ `Use 2-space indentation for TypeScript files`
- ✗ `Format code nicely`

If you have multiple QWEN.md files with conflicting instructions, Qwen may behave inconsistently. Review them and remove any contradictions.

### I want to see what Qwen has saved

Run `/memory` and select **Open auto-memory folder**. All saved memories are readable markdown files you can browse, edit, or delete.

### Qwen keeps forgetting things

If auto-memory is on but Qwen doesn't seem to remember things across sessions, try running `/dream` to force a cleanup pass. Also check `/memory` to confirm both toggles are enabled.

For guidance you always want loaded into context, add it to QWEN.md instead — auto-memory recall is best-effort, whereas QWEN.md is always loaded. Both remain advisory context rather than enforced rules; for restrictions that must hold even if the model ignores instructions, configure [permissions](../configuration/settings.md#permissions) — [hooks](./hooks.md) can also block, but only while they actually run.
