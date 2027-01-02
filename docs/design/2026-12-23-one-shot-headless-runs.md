# One-shot headless runs: start, approval, waiting and ending

[English](2026-12-23-one-shot-headless-runs.md) | [简体中文](2026-12-23-one-shot-headless-runs.zh-CN.md)

Items 1 to 8 and 10 to 12 of the [delivery](#delivery) are implemented. Item 9 is pending. "Today" means the behavior before the item that changes it.

## Problem

A one-shot run (`qwen -p` with text input) hides Shell and Monitor unless an allow rule names them.

- Even `pwd` or `git status` is impossible without configuration, although an interactive session runs them without asking.
- One narrow rule such as `Shell(npm test)` brings the whole tool back, and each call is then decided on its own. So the per-call decision already exists; hiding the tool only takes away the harmless calls.
- A run that names no approval mode starts in Auto, so a classifier decides which web, MCP, skill and subagent calls it executes. Nobody chose that for the script, and nobody is there to correct it.
- If the model does start a Monitor or a background command, the run ends with its answer and stops them. The Monitor's output never reaches the model.
- A call that needs approval is declined before a `PermissionRequest` hook is asked, so a script cannot automate approvals. A run that chose Auto stops asking the classifier after a few blocked calls and then declines the rest unseen.
- Text output prints only the last reply, and JSON output can end without a `result`, so a script may miss the answer or the reason for the end.

Showing the tools as they are is not safe either. The check that lets a command run without approval accepts any path, so `cat ~/.ssh/config` runs although `read_file` would ask. It also accepts `git remote show <url>`, which contacts that address (#14359), and `printenv`, which prints API keys.

## Principle and scope

Hide a tool only when it cannot work without a person. When a single call needs approval, decline that call and let the run continue.

In scope: the approval mode an unattended run starts in, whether it starts the MCP servers and hooks of the repository, which tools a one-shot run offers, which Shell and Monitor commands run without approval, how Auto decides without a person, whether a hook can approve a call, what the run waits for before it ends, and what it reports when it ends. The rules for commands apply to interactive sessions too, because they share the check.

Out of scope: ACP; everything about stream-JSON input except its starting mode and the MCP servers and hooks of the repository, since a host can answer there; the tool list of `--bare`; accepting more commands as read-only, such as `jq`, `date` or `git tag`; an option that names an external program or MCP tool as approver; and `Read(...)` deny rules that miss some operands (#21990).

This is a permission default, not a sandbox.

## Which mode a run starts in

A one-shot run that names no approval mode starts in Ask Permissions instead of Auto. Auto is used only when it was chosen, with `--approval-mode auto` or with `tools.approvalMode` in a settings file.

This applies to:

- runs with text input, whether the prompt comes from `-p`, a positional argument or a pipe;
- sessions of the TypeScript and Python SDKs, which ask for it when they connect. A call that needs approval then goes to the host. These SDKs decline it at once when the program registered no approval callback; a host that never answers costs 60 seconds per call unless it set another limit, as today. The TypeScript SDK already documents Ask Permissions as its default, but passes no mode, so its programs start in Auto today.

Other programs that use stream-JSON input, such as the Java SDK and older SDK versions, keep Auto. Interactive sessions keep it as their default too, and ACP does not change. `--bare`, safe mode and untrusted folders already start in Ask Permissions.

What changes for a one-shot run without a mode and without rules:

| Call                                                                 | Today              | Proposed |
| -------------------------------------------------------------------- | ------------------ | -------- |
| Reading files in the workspace                                       | runs               | runs     |
| Shell and Monitor: an unprompted read, defined below                 | hidden             | runs     |
| Shell and Monitor: any other command                                 | hidden             | declined |
| File edits, `read_file` outside the workspace                        | declined           | declined |
| Tools of an MCP server marked as trusted                             | classifier decides | runs     |
| Tools of other MCP servers, `web_fetch`, `web_search`, `cron_create` | classifier decides | declined |
| Starting an in-process subagent, loading a text-only skill           | classifier decides | runs     |
| Starting a subagent with an external executor, MCP servers or hooks  | classifier decides | declined |
| Starting a subagent in a new or different Git worktree               | classifier decides | declined |
| Loading a skill with hooks or `allowedTools`                         | classifier decides | declined |
| A skill named in the prompt (`qwen -p "/name"`)                      | loads              | loads    |

Scripts and SDK programs that rely on the classifier today must name what they need: `--approval-mode auto`, or allow rules such as `WebFetch` or `mcp__<server>`. This is a breaking change for both and goes into the release notes. The warning that text output prints for a declined call suggests only `-y` today; it will name these two ways first.

## What the repository brings along

The Docker and Podman whole-CLI sandboxes use the existing project approval rules. In a container without a TTY, an unattended run lists project MCP servers skipped for lack of approval on stderr. The sandbox child gets its own system settings and workspace path.

- **Approval mode.** `tools.approvalMode` in the repository's `.qwen/settings.json` counts, whatever its value, and overrides the user's own setting. Only the administrator's system settings and the command line override it. This stays as it is today.
- **MCP servers.** Servers defined in the repository, in `.mcp.json` or in `.qwen/settings.json`, start without prior approval in one-shot runs and with stream-JSON input. Today they stay off until someone approved them, and the run does not say so: the script only lacks tools it expects, and nobody can approve them while it runs. A server that the user rejected stays off, also when its entry changed since. Interactive sessions and ACP keep asking.
- **Hooks.** Hooks in the repository's `.qwen/settings.json` run in the same two cases, under the same conditions. Today they are held back with a notice, unless the user trusted the folder explicitly. Holding them back while the repository's servers start would protect nothing. Hooks that the user rejected stay off, also when they changed since. Interactive sessions and ACP keep asking, and keep running the hooks at once in an explicitly trusted folder.

A rejection is stored for the exact content today, so a server or hook that changed afterwards looks as if it had never been seen. Item 12 must tell the two apart: an unattended run keeps the changed one off, and an interactive session asks about it again, as today. If the stored decisions cannot be read, an unattended run keeps all of them off.

Calls to the tools of such a server are decided like all others, so in Ask Permissions they need an allow rule or the server's `trust` setting.

Together this means that a cloned repository can start programs, choose YOLO and approve calls through a hook on the first `qwen -p`. Folder trust is the boundary: in an untrusted folder the repository's settings and hooks are ignored and no MCP server starts. It is off by default, so the documentation for headless runs, MCP, hooks and trusted folders must state this.

## Which calls run

Shell and Monitor are no longer denied as a whole. Each command is decided like a call of any other tool: one that would ask is declined, because nobody can answer. The list of tools that need an allow rule in unattended runs (`permissionsAllowOnly`) keeps only the file tools, in Ask Permissions and Plan, and still applies to the writes inside a command. In Auto the list becomes empty.

| Mode                                       | Unprompted read          | Matches an allow rule      | Any other command                  |
| ------------------------------------------ | ------------------------ | -------------------------- | ---------------------------------- |
| Ask Permissions (no mode named), Auto-Edit | runs                     | runs                       | declined                           |
| Plan                                       | runs                     | as Plan mode decides today | declined                           |
| Auto, when chosen                          | runs                     | as today, except writes    | the classifier decides             |
| YOLO                                       | runs                     | runs                       | runs; Monitor is no longer removed |
| Untrusted folder, or safe mode             | hidden, as today         | as today                   | as today                           |
| Tool execution sandbox on                  | none: every command asks | as today                   | as today                           |

"Unprompted read" is defined under [What runs without approval](#what-runs-without-approval). "Declined" means that no [hook](#approval-by-a-hook) approved the call either. A declined call returns the existing message, which tells the model that the run cannot ask and that repeating the call will not help. Qwen makes this decision for the run and its in-process subagents alike.

A rule is no longer needed to bring the tools back, so a narrow rule such as `Shell(npm test)` no longer changes how other commands are decided. In Ask Permissions and Plan, a write inside a command still needs rules for the file tools as well, as today: `Shell(touch *)` alone does not release `touch x.txt`.

An untrusted folder and safe mode keep hiding both tools, because Git settings inside a prepared repository can make a reading `git` command start a program. Folder trust is off by default, and then every folder counts as trusted.

### Subagents, skills and Auto-Edit

These rules apply to one-shot runs only.

- **Subagents.** Only in-process subagents whose tool calls Qwen checks individually can start without approval. A definition with its own MCP servers or hooks starts programs, so it needs approval too. Creating or switching to a Git worktree during launch also needs approval. They inherit the run's mode even when a rule allows `Agent`. The mode named in the definition and today's switch from Ask Permissions to Auto-Edit no longer apply. Today a `web_fetch` that the run may not call goes through one level down.
- **External executors.** Keep the usual `Agent` approval decision before starting an external process or sending it a task. The process handles its own tool calls, and Qwen cannot check them individually. It gets the run's mode, whatever its definition names. Today a more permissive mode in the definition wins in a trusted folder, so a repository's agent that names `yolo` gives `codex` full access once its launch is approved. With the run's mode `codex` can only read in Ask Permissions, Plan and Auto.
- **Skills.** Loading a skill needs no approval if it has neither hooks nor `allowedTools`. It is then only text and at most a choice of model. A name that resolves to a custom command or an MCP prompt instead of a skill still needs approval.
- **Auto-Edit** approves file edits only. Today it also approves every other call whose prompt is purely informational: `read_file` outside the workspace, web fetches and searches, skills with `allowedTools`, scheduled tasks. Those calls now need a rule, as in Ask Permissions. Interactive sessions and stream-JSON input keep today's Auto-Edit, with two exceptions. It asks before a subagent launch that needs approval in a one-shot run. It also asks before loading a skill whose hooks or `allowedTools` take effect, except for the skills that ship with Qwen Code.

In Auto the classifier still reviews the launches that need approval. For other subagents and text-only skills it reviews subsequent calls that need approval and skips the launch.

### Auto, when it was chosen

These rules apply to one-shot runs only. Interactive sessions and stream-JSON input keep today's Auto, because someone can answer there.

- **File edits** in the workspace run without a rule, and edits of protected files such as the product's own configuration go to the classifier, both as in an interactive session. Today one-shot Auto requires a separate file tool rule for commands that write, such as `touch x` or `rm -rf build`. Under this proposal the classifier decides whether to run them, even if a Shell allow rule matches. The extra file tool rule is no longer required. If the classifier cannot decide, only that call is declined unless a hook approves it.
- **Outside the workspace**, reads with the file tools, file edits, and commands started in an outside directory go to the classifier. Today they are declined without asking it. `cat ../secret.txt` goes there too, and the choice of tool should not change the answer. The classifier must then see the path: today the file-reading tools pass it their name only.
- **Every call is judged on its own.** A call that the classifier blocks or cannot judge is declined, and the next one is judged again, also when it repeats the first. Today the classifier is no longer asked after three blocks in a row, two failures in a row or 20 blocks in total, and the calls that need it are declined unseen: in the first two cases until some call runs without approval, in the last for the rest of the run. That pause hands over to a person, and there is none.
- The message for a blocked call must not suggest repeating it to get a manual approval, as it does today.
- `git commit --amend`, destructive commands that nobody asked for, and calls that match an `ask` rule are not left to the classifier, as today.

Cost: while the classifier is unreachable, each call that needs it waits for its timeouts, by default 10 seconds, or 40 if a separate fast model is configured. `--max-wall-time` limits the total.

### Approval by a hook

In a one-shot run, a `PermissionRequest` hook is asked wherever an interactive session would show a prompt: after the rules, the mode and, in Auto, the classifier, including calls by in-process subagents. If no hook approves, the call is declined. Today such a call is declined before the hook is asked, although this hook is the documented way to approve calls automatically. It can deny a call, change its input and add rules, as in an interactive session.

A hook cannot approve:

- a call that the classifier blocked; it can approve one that the classifier could not judge;
- a call that only a person may confirm: one for which a `PreToolUse` hook answered `ask`, `git commit --amend`, a destructive command that Auto holds back, or a question to the user;
- in Plan mode, a file edit or a command that Plan mode does not recognize as read-only, also when a Shell rule allows the command. An interactive session shows a person the exact command. A hook that approves everything would let a Plan run write files.

In Auto the hook is asked only once every call is judged on its own (item 9 under [Delivery](#delivery)). Until then such a run declines without asking it, as today. Otherwise the hook would approve calls that the classifier never saw: those after three blocks in a row, and edits of protected files.

A native `PreToolUse` hook that answers `allow` still approves nothing. The `allow` of a hook from a portable [agent plugin](../users/extension/agent-plugins.md) keeps its present reach: it settles an ordinary confirmation, but neither an `ask` rule nor a file edit that needs an allow rule. The decision for the tools in `permissionsAllowOnly` must therefore move behind the hook, but stay where the calls of subagents pass. In Ask Permissions and Plan, a write inside a command such as `touch x` currently hits a derived deny rule that no hook can lift. In Ask Permissions it becomes a call that needs approval; in Plan it stays denied. With only a Shell allow rule, the run still declines the write unless a hook approves it.

## What runs without approval

A command runs without approval when it passes three checks. Otherwise the result is "ask": an interactive session prompts, Auto consults its classifier, YOLO runs the command, and a one-shot run in any other mode declines it unless a hook approves it. So in Auto the classifier also decides about commands that read outside the workspace. In an interactive session `read_file` there still asks the user.

**1. It only reads.** This is today's check, with these changes:

- `git remote show` is removed, also for a configured remote, since it uses the network.
- `printenv`, `ps e` and `awk` programs that mention `ENVIRON` are removed, since they print environment variables.
- Sending output to `/dev/null` is accepted (`ls 2>/dev/null`), since it writes nothing.
- A redirection with more words behind it asks (`git < /dev/null push`, `cat 2>/dev/null ../secret.txt`). The shell passes those words to the command, but the parser files them under the redirection, where no check sees them. `git < /dev/null push` runs without approval today (#16856).

**2. Its options are known.** This applies to commands that have an option which names a file or makes a directory walk follow links.

- `grep`, `rg`, `git` (per subcommand), `sort`, `sed`, `awk`, `du`, `wc` and `tree` each have a table of accepted options. For each option it records whether the option takes a value, whether that value can be a word of its own, and whether it is text or a file. After `git diff -U`, for example, the next word is a file, not the value.
- An option that is not in the table asks. Leaving one out costs a prompt, never a missed read, so the tables need not be complete. A `git` subcommand without a table asks.
- A value may be attached (`-k2`, `-S'text'`, `--include=*.ts`). A text value is not a path. A file value (`-f`, `--exclude-from`) is checked as a path.
- Several short options in one word ask if one of them takes a value (`-nf../x`, `-nB3`).
- Options that read a list of file names from a file (`--files0-from`), or follow links while walking (`grep -R`, `rg -L`, `du -L`), are left out of the tables on purpose. `ls` and `find` need no table, only a refusal of `ls -L`, `find -L`, `-follow` and `-files0-from`.

**3. Its paths are readable.** Every word that is not an option or an option's value is a path, and each path must be one that `read_file` may read without approval: the workspace and the product's own temporary, memory, skill, plan and similar directories.

- Exempt words: the first operand of `grep`, `rg`, `git grep`, `sed` and `awk`, unless an option supplies the pattern; and the arguments of commands that open no files, such as `echo` and `which`.
- Most programs on macOS, and `awk` everywhere, accept no options after their first operand and open those words as files. From there on, words that look like options are therefore checked as paths too (`sed p a -e ../x`).
- Links are followed. A `..` after a name asks (`src/../a.txt`): if the name is a link, `..` leads to the parent of its target.
- For an unquoted wildcard, the directory before it is checked. This also holds for the exempt words, because the shell itself lists that directory. Patterns that can climb (`.*/x`) ask. A pattern that begins with the wildcard can expand to a name that the command takes for an option: next to a folder `-f..`, `grep foo */x` reads `../x`. Such a command asks if a directory it may run in holds a name that starts with `-`. `./*.txt`, or `--` before the operands, avoids that. To allow a leading wildcard, the pattern must stay within one directory and any symbolic links in each candidate directory must resolve to readable paths. Recursive patterns still ask. A configured ask or deny rule for file reads or directory listings keeps this command on the usual approval path, since the rule check sees the unexpanded pattern.
- Input redirections are paths. The current directory is a path too, as commands such as `ls` read it.
- A leading `cd` into the directory the command already runs in changes nothing, so the rest is judged as if it stood alone, also against rules. Models often write `cd <project> && npm test`, and the rule `Shell(npm test)` has to cover that. Only `.` and an absolute path count, because `CDPATH` can lead other names elsewhere. After any other `cd`, a command that needs a rule asks unless rules cover the `cd` as well.
- After `cd`, a relative path must be readable from every directory the command may be in: the starting one and each `cd` target. Changing to a parent directory asks when a preceding `cd` may have followed a link because Bash can use the logical working directory.
- Setting a variable asks unless its name has a lower-case letter, since `HOME` or `PATH` changes what later commands read.
- On Windows, only relative paths without `..`, a backslash or a drive are resolved. Under cmd and PowerShell, a command also asks if it contains a character that they read differently from bash, such as `%`, `,` or `'`.
- What cannot be resolved without running the command asks: variables other than `$?` anywhere in the command, including here-strings and here-documents, brace lists, `~user`, `cd -`, and `awk` programs that mention `ARGV` or `ARGC`, which can add input files. If the shell parser is unavailable, every command asks.

No `git` subcommand is exempt from the path check: `git diff ../secret.txt notes.txt` prints the outside file.

A matching Shell allow rule still covers whatever its command reads, as today. In a compound command, the parts that no rule covers are checked. A Shell or Monitor tool invocation that contains `cd` is judged as a whole. When these read checks require approval for an unwrapped command, the prompt offers rules if the generated rules match all of its original parts. A read whose rules do not match can be approved once. In a custom command, each unmatched part of `!{...}` is checked with the preceding directory changes. When a part after a directory change needs approval, the prompt shows the original script, including the directory changes.

A script in a shell wrapper is checked like a command if the wrapper is plain: `bash -c '...'` or `sh -c '...'`, also with `-lc`. Any other wrapper asks when rules do not cover it. When a read-only Shell call in a plain wrapper asks, the prompt offers one-time approval. For a Monitor call with another wrapper, rule suggestions cover all script parts. When these read checks apply and the generated rules do not match, the prompt offers one-time approval.

### Who uses the checks

| Consumer                                                                | Check 1 | Checks 2 and 3 |
| ----------------------------------------------------------------------- | ------- | -------------- |
| Shell and Monitor: default permission, and the parts listed in a prompt | yes     | yes            |
| Permission manager: commands or parts that no rule matches              | yes     | yes            |
| Plan mode, Auto's review of allowed commands                            | yes     | no             |
| Memory agents (a command that fails is denied)                          | yes     | no             |
| Speculative follow-ups, restart of hosted Monitors, artifact reminder   | yes     | no             |

Consumers without checks 2 and 3 keep their own policies. Check 1 lives in the shared classifier. Checks 2 and 3 are one function in a new module under `packages/core/src/permissions/`.

## What a run waits for

After the model's answer, a one-shot run already waits for background agents, workflows and scheduled tasks. Every one-shot run, whatever its rules or mode, will also wait for:

- **Monitors**, until the command exits, the silence timeout or event limit is reached, or 10 minutes have passed. Each event wakes the model, as it does while the run is still working.
- **Background Shell commands**, until they exit or 10 minutes have passed.

Rules:

- The 10 minutes are counted per task, from the moment the run has nothing left to do but wait. A reply by the model does not restart them. Time a task spent running before that does not count, and neither does time in which the model still answers or uses a tool, a background agent or workflow still works, or a scheduled task is still to come, because any of them may need the task. The model gets the notice of a finished command without waiting for the next scheduled task.
- At the limit the task is cancelled and sends exactly one final notice. The notice goes to the model, which gets one more turn, and that reply becomes the result. The stop tool cancels a Monitor without a notice, because the model asked for it, so the limit must use the cancellation that reports. The run also prints one line on stderr that names the stopped task, because its exit code does not show that work was cut short.
- A Monitor that keeps printing would keep the model answering, and its 10 minutes would never pass. At least 10 seconds therefore lie between two turns that only events started, as in interactive sessions, and the later turn gets all events of that time.
- When the model itself stops a background Shell command or a Monitor, the JSON output reports the end, but the model gets no turn about it. Otherwise its reply to that notice would take the place of the answer as the result.
- A task started during such a turn has its own 10 minutes, so a run can take longer in total. `--max-wall-time` and `--max-session-turns` still apply, and these extra turns count towards the second.
- Cancelling the run stops the tasks at once, and so does a `structured_output` call under `--json-schema`. Both are as today.
- Shell commands started by subagents are waited for as well. Their notices go where they go today; #18024 may change that. A subagent in a container is the exception: its commands end with the container. A Monitor started by a subagent belongs to that agent, which already waits for it and stops it on ending; this does not change.
- A `SessionStart` hook can give the run a message that comes before the prompt. The run does not wait for background Shell commands and Monitors after that message. They keep running for the prompt, and the run waits for them after the model answers and reports them. If the prompt returns locally or the hook message fails, the run stops the remaining ones and reports their final status before the result.
- There is no setting for the limit.
- **Background agents and workflows** keep having no limit. They end when their work is done, while a Monitor or a server may never end, and a fixed limit would throw away long work that is going well. `--max-wall-time` bounds the whole run.
- **Scheduled tasks** stay as they are: the run stays alive while a task of its own session is scheduled, so `qwen -p "/loop 5m check the build"` repeats until it is stopped or the task expires, by default after seven days. A `/loop 5m` without a prompt is dropped when it first comes due, also as today. In Ask Permissions the model cannot schedule one on its own without a rule; only a `/loop` in the prompt can. In Auto and YOLO it can, and a repeating task then keeps the run from ending. The documentation will say so and point to `--max-wall-time`.

Implementation notes:

- The one-shot path has no listener for background Shell notices yet. It needs one, and JSON output needs a start and an end message for each command, as for agents and Monitors.
- If a background Shell command exits or a Monitor reports an event while the model still works, the notice goes to it with the next tool results. Afterwards, its reply to the notice would take the place of the answer as the result.
- A Goal goes on with its next turn at once, so its model cannot end a turn to wait for a notice. A background command that a Goal turn starts therefore does not promise one; the model is told to check the status file.
- The final loop currently stops passing Monitor events to the model and cancels Monitors. Both must move to after the wait.
- YOLO removes Monitor because runs did not wait for it. That reason is gone, so the removal goes too.
- A Monitor gets SIGTERM, and SIGKILL 200 milliseconds later. A run that exits before that never sends the second one, so it must be sent at exit.
- The result of the Monitor call tells the model to end its turn to wait for events, and to stop the Monitor when it needs no more of them. Otherwise it waits with `sleep`, or leaves the run waiting for a log that never ends.

Cost: a run that starts a server in the background and leaves it running ends up to 10 minutes later than today. In one-shot runs, the result of starting a background command tells the model that the run cannot leave it running, and to stop such a command before it answers. Without the first part, models left a server running because they took that for the user's wish. Under `--json-schema` it says instead that the `structured_output` call ends the run and stops the command, so a command that has to finish comes first.

### Which replies are printed

With text output and no `--json-schema`, the run prints each reply as soon as its turn ends. Today it prints only the last one, after all waiting. If the model answers and then remarks on a background task that finished, the answer itself is lost, and longer waiting makes this common. A run with one turn has one reply, so nothing changes for it. With background work or a Goal, a script that captures the output gets several replies, one per turn. What the model writes next to the call that ends a Goal turn is part of the reply. The reply to a message that a `SessionStart` hook puts before the prompt stays off stdout, as today.

With `--json-schema`, text output reserves stdout for a single validated JSON value and a trailing newline. Intermediate replies stay off stdout, even while the run waits for a background task. On failure stdout stays empty.

In JSON and stream-JSON output, `result` stays the last reply; the earlier ones are in the messages, as today.

If the reply to a notice is cut off at the output limit, the last complete reply stays the result and the exit code is 0. Text output does not print the cut-off reply. This is what #19785 does, and longer waiting does not change it.

## How a run ends

These rules apply to one-shot runs once the model has been set up. Errors before that, such as an invalid settings file, stay as they are.

- **A result, however the run ends.** With JSON and stream-JSON output, the last message is always a `result`. Today a run that reaches the turn limit or a budget, or is interrupted, can end without one: the reason is then only on stderr. The documentation of structured output describes this, and it will be updated. A program that reads the messages on stdout should not need a second channel to learn why they stop. The turn limit uses the subtype `error_max_turns`, which both SDKs already declare, and the terminal reason `max_turns`; a budget and an interruption use `error_during_execution` with `budget_exceeded` and `cancelled`. The messages on stderr stay.
- **Other results.** Two cases already write a `result` before the last one: in stream-JSON output, a message that a `SessionStart` hook puts before the prompt, and in both formats a subagent that fails. They carry no mark that tells them apart. So only the last message is the result of the run, and the documentation will say that a program must read to the end.
- **After the result.** The run may still wait for memory work once its result is written. The result is then final. A signal ends that wait and shows only in the exit code, as today. No second result follows.
- **No text at all.** If the model never returned any text, the run says so in one line on stderr. The exit code stays 0, because the work may have been done with tools.
- **Declined calls** do not change the exit code. Text output warns on stderr, and JSON output lists them in `permission_denials`, both as today. A model that repeats a declined call is not stopped; [automatic loop detection was removed on purpose](2026-11-25-remove-loop-detection.md), and `--max-session-turns` bounds such a run.

| Ending                                                          | Exit code      |
| --------------------------------------------------------------- | -------------- |
| Normal end, also with declined calls or a task that was stopped | 0              |
| API error and other failures                                    | 1              |
| No prompt                                                       | 42, today 1    |
| Turn limit                                                      | 53             |
| `--max-wall-time` or `--max-tool-calls` exceeded                | 55             |
| Ctrl-C (SIGINT)                                                 | 130            |
| SIGTERM                                                         | 143, today 130 |

- 42 is what the documentation already states for missing input. The message for it still names another product and will name `qwen` and `-p`.
- 143 is what an interactive session returns for SIGTERM, and it tells a script whether the user or something outside ended the run. The SDKs use stream-JSON input, which this change does not affect.
- A reply to the prompt that is still cut off at the output limit after all retries exits with 0 today (#15328). #19785 changes that to 1, so it is not part of this design. For a reply to a notice see [Which replies are printed](#which-replies-are-printed).
- A hang-up (SIGHUP) is left to #15823. An interactive session exits with 129 for it.
- The table of exit codes in the documentation lacks 55, 130 and 143 and will list them.

## Not covered

These are known and accepted. A review finding against the checks counts when a command outside this list runs without approval and reads an outside file.

- What an approved or allowed command reads, including scripts that open files themselves, and what it does to later steps. With a rule for `ln`, `ln -s ../x a && cat a` prints the outside file. Two separate calls would do the same.
- The user's own environment and shell startup files, such as `CDPATH`, `GREP_OPTIONS` or `RIPGREP_CONFIG_PATH`. A command that sets them asks.
- A subagent with its own folder: where a rule covers a part of its command, the other parts are checked against the workspace of the session.
- A wildcard that matches a link inside the workspace which leads outside (`cat *`).
- Git history and `:(top)` paths of the whole repository when the workspace is one of its subdirectories.
- Programs started by the repository's own Git settings. Today's check looks for `diff.external` and `core.fsmonitor` only; a `textconv` filter in `.git/config` runs on `git show` and `git log -p`. Cloning does not bring such settings along. This exists today in interactive sessions, and unattended runs will now share it wherever the folder counts as trusted, which is everywhere by default.
- File names and attributes, as opposed to contents, that a listing shows for `..` or for a link's target.
- A `Read(...)` allow rule for an outside folder does not release Shell commands there. A Shell rule does.

Known harmless commands that ask: `grep -nB3 foo src` (write `-n -B3`), `cat src/../a.txt`, `cd src && cat ../a.txt` from the workspace root, `cut -d / -f1` (write `-d/`), `echo $HOME`, `ls src/{a,b}`.

## Evidence

All measurements were made on 2026-12-23. The first two used a throwaway prototype of checks 1 to 3 (about 120 dense lines, option tables included).

- **Cost.** Of 12,390 distinct commands from one developer's agent sessions that count as read-only today, 10,682 (86%) still run. 1,668 (13.5%) name a place outside the project; 975 of these are under `/tmp`. About 40 (0.3%) stay inside and ask anyway: 23 use `..` after `cd`, 12 use an unknown option or a cluster with a value, 5 use a variable or braces. The measurement treated only the project as readable, so real sessions, where the product's own directories count too, will ask less. Interactive sessions in Ask Permissions mode get these prompts too.
- **Misses.** Of about 11,900 random commands, 9,245 count as read-only today. All were run under a system-call trace, which showed 2,662 of them opening something outside. For commands without an option table, listing and inspecting files counted as well. The prototype asked for 2,658; the other four are `ls -la`, which shows the attributes of `..`. This covers `grep`, `rg`, `git` (`grep`, `diff`, `log`, `show`, `blame`, `ls-files`), `sort`, `sed`, `awk`, `du`, `wc`, `cut`, `cat`, `head`, `tail`, `ls`, `find`, `stat`, `df`, `column` and `uniq` on Linux. Only three `git log` commands touched an outside file, so the evidence there is thin. `tree`, the remaining `git` subcommands and the macOS versions of the tools were not run.
- **Discarded output.** Of 12,000 distinct commands drawn at random from one developer's agent sessions, 4,401 count as read-only today. Accepting `/dev/null` as a target, with no words behind the redirection, adds 389. Adding eleven groups of harmless commands on top, among them `git tag`, `sleep`, `date`, `diff` and `jq`, would bring that to about 520, so they are left for later. Paths were not considered here.
- **Repository settings and input kinds.** Run on 2026-12-23 against `1984ee8da09`. `yolo`, `auto` and `auto-edit` in the repository's settings file each took effect, also over `default` in the user's settings, and `--approval-mode default` overrode them. With `yolo` the server in `.mcp.json` started; otherwise it did not, without a notice. Without a mode, `-p`, a positional prompt, a pipe and stream-JSON input all started in Auto. The behaviour of the SDKs was read in their source, not run.
- **Starting mode.** Run on 2026-12-23 against `f1133694f0c` with a stub model whose classifier approves everything. Without a mode, the model's calls to `skill`, `agent`, `web_fetch`, `cron_create` and both MCP servers went through. In Ask Permissions all of them were declined except the trusted MCP server. A skill named in the prompt was loaded in both. `web_search` was not run; its default permission is the same as that of `web_fetch`. What a real classifier would approve was not measured.
- **Auto and hooks.** Run on 2026-12-23 against `1984ee8da09` with the same kind of stub, in Auto with the rule `Shell(npm test)`. Creating a file, `touch x.txt`, `rm -rf build` and `read_file` outside the workspace were declined without a classifier call. After three blocks in a row, `web_fetch` and `node -p 43` were declined without one. A `PermissionRequest` hook that approves everything was not consulted, neither in Auto nor in Ask Permissions. In a trial build that asked the hook in every mode, the same hook approved a `web_fetch` after three blocks and edits of `.qwen/settings.json` and `.git/hooks/pre-commit` in Auto, none of them seen by the classifier. In Plan, with the rule `Shell(node *)`, it approved a `node -e` command that writes a file.
- **Replies and schedules.** Run on the same commit. With a background agent of 8 seconds, text output printed only the second reply, at the end; JSON output held both, with the second as `result`. In Ask Permissions without rules, `/loop 1m` with a prompt created its repeating task and the run was still alive when it was killed after 20 seconds, before the task first came due, while the model's own `cron_create` was declined.
- **Endings.** Run on the same commit, while the model was answering. The turn limit exited with 53, `--max-wall-time` with 55, and both SIGINT and SIGTERM with 130, all without a `result` in JSON and stream-JSON output. A model that returned only reasoning ended the run with 0 and an empty line, and an empty prompt ended it with 1.

## Delivery

Each item is one pull request.

1. Check 1: stop treating `git remote show`, `printenv`, `ps e` and `awk` with `ENVIRON` as read-only, ask when words follow a redirection, and accept `/dev/null`. This fixes #14359 and #16856. The open pull requests #14360 and #16870 already cover `git remote show` and the words behind a redirection, so this item adds the rest after them. `/dev/null` must not be accepted earlier, or `git 2>/dev/null push` would run without approval.
2. Checks 2 and 3.
3. Endings: a result for every ending, 143 for SIGTERM, 42 for a missing prompt, and the line for a run without text. #15358, #16525 and #16655 already work on the turn limit (#15325); this item builds on the one that lands.
4. Print every reply in text output unless `--json-schema` is set.
5. Wait for background Shell commands.
6. Ask the `PermissionRequest` hook in one-shot runs, except in Auto.
7. In one-shot runs, let in-process subagents inherit the run's mode and start without approval. Keep launch approval for external executors, definitions with MCP servers or hooks, and launches that create or switch to a Git worktree. Give executors the run's mode, allow text-only skills and limit Auto-Edit to file edits.
8. Start one-shot runs in Ask Permissions and show Shell in them.
9. In one-shot runs in Auto, allow file edits, send outside reads and writes to the classifier, judge every call on its own, and ask the `PermissionRequest` hook.
10. Show Monitor, also in YOLO, and wait for it.
11. Start sessions of the TypeScript and Python SDKs in Ask Permissions.
12. Start the repository's MCP servers and run its hooks in unattended runs outside the Docker and Podman whole-CLI sandboxes.

What must come first:

- 2 needs 1, since both change the same check.
- 5 needs 4. If the run waits for more tasks while only the last reply is printed, more answers are lost.
- 8 needs 2, 5 and 7. Shell must not be shown before the checks are tightened, and without Shell and subagents a plain run would only lose tools.
- 9 needs 6 and 8. If Auto is widened while a plain run still starts in it, such a run edits files that nobody released.
- 10 needs 5 and 8.

1, 3, 4, 6, 7, 11 and 12 can start at any time. 3, 4, 5 and 10 change the same file and should follow one another, after #19785, which changes it too.

Several items touch production files that are above the size limit: `coreToolScheduler.ts` (6, 9), `agent.ts` (7), `shell.ts` (2, 5) and the core `config.ts` (12). New logic there goes into modules of its own. Tests for `nonInteractiveCli.ts` go into new files.

The release notes must mention all items except 1: 3, 4, 7, 8 and 11 can break existing scripts, 2 adds prompts to interactive sessions, 5 and 10 let runs end later, and 6, 9 and 12 allow more than today. 7, 8 and 11 belong in the same release, so that programs adapt once. Each pull request updates the documentation it affects: headless runs for 3 to 5 and 7 to 10, approval modes and settings for 7 to 10, hooks for 6 and 12, the SDKs for 11, MCP and trusted folders for 12.

## Acceptance criteria

- `qwen -p` without a mode reports Ask Permissions, and `web_fetch` is declined. With `--approval-mode auto`, or `tools.approvalMode` set to `auto`, it reports Auto. A TypeScript or Python SDK program without a mode reports Ask Permissions as well, and without an approval callback its `web_fetch` is declined at once. An interactive session without a mode still starts in Auto, and ACP starts as before.
- `tools.approvalMode` in the repository's settings decides the mode of `qwen -p`, also over the user's settings. `tools.approvalMode` in the system settings overrides it, and so does `--approval-mode`.
- In a trusted folder, `qwen -p` starts a server from the repository's `.mcp.json` or `.qwen/settings.json` that nobody approved. Its tools are declined in Ask Permissions without a rule. A rejected server does not start, also after its entry changed. In an untrusted folder none starts, and an interactive session still asks first, also about a rejected server that changed. The repository's hooks follow the same pattern, with one difference: in a folder that the user trusted explicitly, an interactive session runs hooks that nobody decided about without asking, as today. With folder trust switched off it asks.
- In a trusted folder, with the tool execution sandbox off, `qwen -p` without rules runs `pwd`, `git status` and `cat README.md` in every mode. It declines `node -p 42` and `cat ../secret.txt` in every mode except Auto and YOLO, and the model can go on afterwards.
- In a one-shot run in Ask Permissions, an in-process subagent and a text-only skill start without a rule or hook. Inside the subagent `pwd` runs, while `web_fetch`, `node -p 42` and a file edit are declined, also when its definition names `yolo` or a rule allows `Agent`. A skill with `allowedTools` or hooks is declined.
- With `codex` installed in a trusted workspace and no rules or hooks, Ask Permissions declines the `Agent` call before spawning `codex`. In Auto the process starts only if the classifier approves the launch. When a rule allows `Agent`, `codex` starts in its read-only sandbox in both modes, also when its definition names `yolo`.
- `qwen -p --approval-mode auto-edit` edits a file in the workspace, and declines `web_fetch` and `read_file` outside the workspace. An interactive session in Auto-Edit asks before starting a subagent whose definition has an executor, MCP servers or hooks, before creating or switching to a Git worktree for a subagent, and before loading a user's skill with hooks or `allowedTools`. Otherwise it behaves as before.
- In Auto, `node -p 42` runs when the classifier approves it. When the classifier blocks it or is unavailable, that call is declined and the run continues.
- In a one-shot run in Auto without rules, a file edit in the workspace runs without a classifier call. `touch x.txt`, `read_file` and `write_file` outside the workspace run when the classifier approves them and are declined when it blocks them, and its request names the path. After 25 blocked calls in a row the next call still reaches the classifier. An interactive session in Auto still asks for outside reads and writes, and still turns to the user after three blocks in a row.
- With a `PermissionRequest` hook that approves everything, `qwen -p` in Ask Permissions runs `node -p 42` and `touch x.txt` and creates a file with `write_file`, also inside an in-process subagent. Without the hook `touch x.txt` is declined, also with the rule `Shell(touch *)`. In Auto the same hook approves a call that the classifier could not judge, but not one that it blocked, and not `git commit --amend`. In Plan it approves `web_fetch`, but not `write_file`, `touch x.txt` or `node -p 42`, also with matching Shell rules. A hook without a decision changes nothing, and neither does a native `PreToolUse` hook that answers `allow`. With a portable plugin's hook that answers `allow`, `web_fetch` runs in Ask Permissions, but not when an `ask` rule matches it.
- Outside reads ask through absolute, relative, home, linked, wildcard, redirected and option-carried paths, for Shell and Monitor, also next to an allowed command. Examples: `du ..`, `grep -nf../x a`, `grep --exclude-from=../x -r a .`, `git diff ../x a`, `cat ~root/x`, `ls -RL`.
- `git remote show origin`, `printenv` and `cat <<< "$TOKEN"` ask.
- `ls 2>/dev/null` runs; `ls > out.txt`, `git 2>/dev/null push`, `git < /dev/null push` and `cat 2>/dev/null ../secret.txt` ask.
- These still run: `cat *.txt`, `grep foo *.txt`, `wc -l src/*.ts`, `cd src && cat a.ts`, `git log -S'text'`, `sort -k2 a`, `grep -rn --include=*.ts foo src`.
- With a mode named, a matching Shell allow rule still covers what the command reads.
- With only `Shell(touch *)` and no hook, Auto runs `touch x.txt` in the workspace if the classifier approves it and declines it if the classifier blocks it. Ask Permissions declines the same command.
- The random-command comparison is repeated against the real implementation on Linux and macOS and finds no miss outside the list above.
- A Monitor that prints for 30 seconds is followed to the end, and the last reply is the result. A silent one ends at its silence timeout, and one that never stops ends after 10 minutes of waiting, also if it prints every second. The model gets exactly one final notice about it.
- A background command that writes a file after the model's answer finishes, and the model gets its notice.
- When a task is stopped at the limit, stderr names it. A background agent that needs longer than 10 minutes is not stopped.
- With text output and no `--json-schema`, a run whose model answers, waits for a background agent and answers again prints both replies, the first one before the wait ends. With JSON output `result` is the second reply, and both are among the messages. If the second reply is cut off at the output limit, the first one is the result and the run exits with 0.
- With `--json-schema` and text output, the model first says `Monitor launched.` and calls `structured_output` after a notification. On success stdout contains exactly the validated JSON value and a newline. If the run fails to produce a valid result, stdout is empty in spite of the first reply.
- `qwen -p "/loop 1m check the build"` without rules runs its prompt at two scheduled times and goes on until it is cancelled. A `cron_create` call of the model without `/loop` is declined in Ask Permissions.
- Ctrl-C and `--max-wall-time` end the wait at once and leave no process behind, also if a command ignores SIGTERM.
- With JSON and stream-JSON output, a run that reaches the turn limit or `--max-wall-time`, or receives SIGINT or SIGTERM, ends with exactly one `result` of its own with `is_error: true`, as the last message, and exits with 53, 55, 130 and 143. This holds while the model answers, while a tool runs and while the run waits for a task. It also holds after a `SessionStart` message or a failed subagent wrote a `result` of its own.
- A SIGINT or SIGTERM that arrives after a successful result was written, during the wait for memory work, leaves that one result as it is and exits with 130 or 143.
- `qwen -p ""` exits with 42 and a message that names `qwen`. A run whose model returns no text exits with 0 and prints one line on stderr. A run with a declined call exits with 0.
- An explicit Shell deny rule still disables the tool. Stream-JSON input, ACP and `--bare` offer the same built-in tools as before.
