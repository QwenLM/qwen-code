# A command that checks a Mod

[English](2026-12-29-mod-validate-command.md) | [简体中文](2026-12-29-mod-validate-command.zh-CN.md)

Status: implemented. Tracked in #13749.

## Problem

Qwen Code supports part of the Mod API, and the part differs between the terminal, headless runs and the Web Shell. A Mod that uses more still loads: its other hooks are skipped and its other calls fail when they run. Before installing one, a person cannot tell what will work, and an author finds out one hook at a time.

## Goals and non-goals

Goals:

- One read-only command says whether a Mod loads and, for each hook and each `$` method, where it runs.
- Its answers come from the tables the runtime uses, so they cannot drift from what a session does.

Non-goals:

- Refusing anything. Installing and loading behave as before.
- Judging whether a Mod is safe.
- Checking dependencies, or an extension that has no Mod.
- Machine-readable output.

## Design

`qwen extensions validate <path>` checks the extension manifest before reading the hooks module. It reads the operator settings without writing migrations or recovering settings files. An installed marketplace Mod uses its `name@marketplace` settings. The command prints a table of hooks and a table of calls. Exit code 0 means the Mod can load on at least one listed host. Exit code 1 means no Mod was found, its module failed to load, or every listed host refuses it under the operator's policy.

**Hooks come from loading the module.** `register` can compute the names it registers, from options or in a loop, so reading them from the source would miss some. The module is loaded in the same QuickJS worker and with the same limits as in a session. There, `register` has no `$`, so it can reach nothing outside the sandbox. No event is raised, so no hook runs.

**Calls come from the source.** A call is made only when a hook runs, so the compiled modules are searched for `$.noun.method`. Calls through another name or in minified code are missed, and the report says so.

**One support table.** The rule that decides which events a host raises moves out of the worker into a shared function; a session and the report both use it. The report adds what each kind of host offers:

| Host                   | Draws                   | `prompt.submit` | Tool events | Invoke Mod commands |
| ---------------------- | ----------------------- | --------------- | ----------- | ------------------- |
| OpenTUI / Ink viewport | every site              | yes             | yes         | yes                 |
| Ink scrollback         | AbovePrompt             | yes             | yes         | yes                 |
| Headless               | nothing                 | yes             | yes         | yes                 |
| Web Shell (legacy ACP) | reply and thinking rows | no              | no          | no                  |

Ink screen-reader mode uses the scrollback row of this table. Qwen Next's ACP child does not load Mods. Legacy ACP accepts `$.command.register` during `session.start`. It has no entry point for invoking the registered command, and `$.prompt.submit` on this host returns a drop result.

A `ui.render` hook is listed with the components its matcher allows. The report also checks matcher fields determined by the host, including the surface and session interactivity. Other matcher fields are checked at runtime. An event name Qwen Code does not know is marked `unknown name`. If the person's settings refuse Mods with skipped hooks, the report names the hosts where that happens.

## Risks

- The host table is written by hand. When a host gains an ability, its row has to change with it.
- `yes` means the hook or call is supported, not that every option of it is.

## Acceptance

- A Mod with supported, unsupported and unknown hooks is listed with the right answer for each host, and a hook that throws does not affect the report.
- A Mod that does not load gives the reason a session gives, with exit code 1. If the operator policy refuses it in every listed host, the report names those hosts and exits 1.
- Options from the settings reach `register`.
- The command changes no file.
