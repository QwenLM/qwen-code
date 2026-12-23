# Approval for shell reads outside the workspace

[English](2026-12-22-shell-read-scope.md) | [简体中文](2026-12-22-shell-read-scope.zh-CN.md)

## Problem

The file tools ask before reading outside the workspace. The shell tools do not: a command classified as read-only runs without approval whatever path it names, so `cat ~/.ssh/config` returns what `read_file` would have asked about.

## Goal and scope

A read-only command run through Shell or Monitor needs approval unless every path it names could be read by `read_file` without approval. The result is `ask`, never `deny`, so each approval mode keeps its own handling: Ask Permissions prompts, Auto consults the classifier, YOLO runs the command, and a non-interactive run refuses it.

This is a permission default, not a sandbox. Out of scope: commands that are not read-only (they already ask), what an approved command reads, and internal memory agents and follow-up speculation, which have their own policies.

## Design

`packages/core/src/permissions/shell-read-scope.ts` answers one question for a command that is already classified as read-only: does every path it names pass a given check? Shell and Monitor use it for their default permission and to choose which parts of a compound command the prompt lists. The permission manager uses it when it resolves the default for a command no rule matched; otherwise an allowed command could carry an outside read with it (`npm test && cat /etc/passwd`).

- **Allowed locations** are those of `read_file`: the workspace and the product's own temporary, skill, plan and similar directories. In the permission manager, a `Read(...)` allow rule also permits the path as written, as it does for `read_file`. Such a rule therefore sends a shell command through the full rule evaluation, because this check knows more commands than the rule prefilter does.
- **The check only turns `allow` into `ask`.** It takes any word for a path, so a wrong guess may cost a prompt but must never refuse a command. `Read(...)` deny and ask rules therefore stay out of it. They act, as before, on the file operations that the rule engine extracts from a command. An operand the engine does not know, such as the files of `git diff --no-index`, is to be added there, not here.
- **A matching Shell allow rule covers its command**, whatever it reads, also as one part of a compound command. The other parts are still checked.
- **Every word is a path unless known otherwise.** Search patterns, `sed` and `awk` programs, field separators, `/dev/null`, and the arguments of commands that open no files, such as `echo`, are exempt, unless the word has an unquoted wildcard: the shell may turn `grep /etc/* x` into a pattern and several files. A value attached to a short option can start after any letter (`-fx`, `-nfx`), so every reading is checked.
- **Search commands get a table of the short options that take a value** (`grep`, `rg`, `sed`, `git grep`, and the text and order-file options of `git log`, `diff` and `show`). It tells search text such as `-e '/api/'` from a file such as `-f x`, and where an attached value starts. A value is exempt only when the word before it is certainly an option: after a long option without `=`, or after the first operand, words are checked as usual. Leaving an option out of the table costs a prompt, so the table does not have to be complete.
- **What cannot be resolved asks**: variables, brace lists, patterns that can match `..`, `cd` without a target, and options that read file names from a file.
- **The current directory counts as a path**, since commands such as `ls` read it.
- **`cd` is followed**, even when a rule allows it. After `cd x && ...`, paths are resolved from `x`. Where a later command could run although `cd` failed, paths must be allowed from both directories.
- **Links are followed** before the check, in both the way `cd` and the way opening a file treats `..`.

## Limits

- A pattern that reaches a link inside the workspace (`cat src/*/file`), and recursive commands that follow links, are not expanded.
- Git commands can show history of the whole repository even when the workspace is a subdirectory.
- `Read(...)` deny and ask rules do not see operands that the rule engine does not extract. This is unchanged.
- Some harmless commands ask, for example `cd src; cat ../a.txt` from the workspace root, `git log -L1,5:src/a.ts`, or a search text that starts with `/` and follows a long option (`grep --regexp '/api/' src`).
- If the shell parser fails, no path can be checked, so every command asks.

## Acceptance criteria

- Outside reads through absolute, relative, home, variable, redirected, wrapped, linked and option-carried paths return `ask` for Shell and Monitor, including next to an allowed command.
- Ordinary commands inside the workspace still return `allow`.
- Compared with the decision without this check, the only change is from `allow` to `ask`. The compared commands that stay inside the workspace are decided the same under every compared rule set.
- `Read(...)` and Shell allow rules for the location still avoid the prompt.
