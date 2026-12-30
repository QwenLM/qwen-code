# A command that checks a Mod

[English](2026-12-29-mod-validate-command.md) | [简体中文](2026-12-29-mod-validate-command.zh-CN.md)

Status: implemented. Tracked in #13749.

## Problem

Qwen Code supports part of the Mod API, and the part differs between the terminal, headless runs and the Web Shell. A Mod that uses more still loads: its other hooks are skipped and its other calls fail when they run. Before installing one, a person cannot tell what will work, and an author finds out one hook at a time.

## Goals and non-goals

Goals:

- One read-only command says whether the Mod in a directory loads and, for each hook and each `$` method, where it runs.
- Use the runtime's event rules and state when a host's rendering mode affects the report.

Non-goals:

- Saying whether the extension installs, or whether a session on this computer would load the Mod. Both depend on more than the Mod; see [What it does not read](#what-it-does-not-read).
- Refusing anything. Installing and loading behave as before.
- Judging whether a Mod is safe.
- Checking dependencies, or an extension that has no Mod.
- Machine-readable output.

## Design

`qwen extensions validate <path>` finds the hooks module as a session does and prints a table of hooks and a table of calls. Exit code 0 means the command produced a report. It exits with 1 when there is no Mod, the Mod fails to load, or the report cannot be produced.

**Hooks come from loading the module.** `register` can compute the names it registers, from options or in a loop, so reading them from the source would miss some. The module is loaded in the same QuickJS worker and with the same limits as in a session. There, `register` has no `$`, so it can reach nothing outside the sandbox. No event is raised, so no hook runs.

**Calls come from the source.** A call is made only when a hook runs, so the compiled modules are searched for `$.noun.method`. Calls through another name or in minified code are missed, and the report says so.

**One support table.** The rule that decides which events a host raises moves out of the worker into a shared function; a session and the report both use it. The report adds what each kind of host offers:

| Host      | Draws                   | `prompt.submit` | Tool events | Runs Mod commands |
| --------- | ----------------------- | --------------- | ----------- | ----------------- |
| Terminal  | every site              | yes             | yes         | yes               |
| Headless  | nothing                 | yes             | yes         | yes               |
| Web Shell | reply and thinking rows | no              | no          | no                |

The terminal column includes all rendering sites available in OpenTUI. In Ink, the virtual history viewport is required for reply and thinking rows. The report mentions this condition.

The Web Shell accepts `$.command.register` but never runs the command, so the call is a `yes` and a `command.run` hook a `no`.

A `ui.render` hook is listed with the components its matcher allows, and a hook that matches on `component` counts only where an event carries one. The report distinguishes hooks for the same event with and without a component matcher. A `yes` means that the host supports the event. A matcher can still keep the hook from running. An event name outside Claude Code's list is marked `unknown name`.

### What it does not read

**Settings.** The command answers for the Mod, not for one computer, so two people who check the same directory get the same report. It follows that nothing on the path can migrate, reset or write a settings file, and that no rule for merging settings or resolving their variables has to be repeated here. What this leaves open is stated where it matters:

- `register` gets the default options. A required option without a default is left out and named in the report. If the Mod then does not load, the reason names the option too.
- The report says that Mods run only in a trusted workspace with `experimental.mods` on.
- `unsupportedEvents: "reject"` refuses a Mod on a host that never raises the event of one of its hooks. The guide says that a `no` in the hooks table can have that effect.

**The rest of the extension.** Installing also checks and converts MCP servers, skills, commands and settings. Repeating those checks here would need a second copy of the installer's rules, or changes to the installer. The command reads the manifests that Mod discovery reads, `qwen-extension.json` and `.claude-plugin/plugin.json`. An extension in another format gets them when it is installed, so its installed copy can be checked. An Agent Plugins package is refused, because a session runs no Mods from one.

## Risks

- The host table is written by hand. When a host gains an ability, its row has to change with it.
- `yes` means the hook or call is supported, not that every option of it is.
- `Mod "…" loads.` can be read as "this extension works". The report and the guide say what was left out.

## Acceptance

- A Mod with supported, unsupported and unknown hooks is listed with the right answer for each host, and a hook that throws does not affect the report.
- A Mod that does not load gives the reason a session gives, with exit code 1.
- A Mod with a required option is still checked, and the report names the option.
- Text from the Mod cannot start a line of its own in the report.
- A long report reaches a slow reader whole.
- The command changes no file, whatever state the settings files are in.
