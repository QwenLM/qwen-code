# Showing failed Mod hooks

[English](2026-12-29-mod-hook-failures.md) | [简体中文](2026-12-29-mod-hook-failures.zh-CN.md)

Status: implemented. Tracked in #13749.

## Problem

A Mod hook that throws, runs out of time or answers in the wrong shape is skipped, and the chain goes on without it. That is the right recovery, but only the debug log says so. A person cannot tell which half of a Mod is not running, and an author who tries a Mod sees nothing happen and no reason why. Mods written for a larger API than Qwen Code supports meet this often: a hook that calls a missing `$` method fails each time it runs.

## Goals and non-goals

Goals:

- A person can look up, for each extension, whether its Mod runs, which of its hooks never run here and whether hooks fail.
- The author of a Mod under development sees each failure as it happens.
- A headless run, which has no place to look things up, reports failures in its output.

Non-goals:

- Showing the same status in the Web Shell's extension page.
- Turning off a Mod whose hooks keep failing, or restarting a stopped worker.
- Changing how a failed hook recovers.

## Design

### What counts

A failure is a hook that was skipped because it threw, timed out or answered in the wrong shape, and whose `.catch` did not answer for it. A hook that ends because the person cancelled is not a failure. The worker marks the log line it already writes for such a hook. At load it sends each Mod's skipped registrations separately from the result. That includes render hooks whose matchers cannot match any site the host draws.

A `ui.render` hook runs many times a second. It counts once per reason in each session, including when the same worker is reused across `/clear` or `/resume`.

### Where it shows

The terminal stays calm: a failure writes nothing into the conversation. The detail view of an extension gains up to three rows, in Ink and in OpenTUI:

| Row         | When                                    | Text                                                        |
| ----------- | --------------------------------------- | ----------------------------------------------------------- |
| `Mod:`      | the extension has a Mod and Mods are on | `running`, or `not running: <reason>`                       |
| `Skipped:`  | some hooks never run                    | `hooks for ui.key (unknown name), ui.scroll`                |
| `Failures:` | a hook failed in this session           | `3 in this session, last: tool.call hook skipped: Error: …` |

`not running` covers a Mod that did not load, a worker that stopped, a session where hooks were turned off, and a chain whose Mod was disabled or removed. In that state the other two rows are left out.

Two readers are told directly, on the path transcript logs use:

- the author of a linked extension (`qwen extensions link`), in every kind of session;
- a headless run, for every Mod, on stderr in text mode and as `system/ui_log` in JSON modes.

Each different failure is told once, and at most ten per Mod, because a message with a changing part would otherwise repeat forever. The count and the ten start again with a new session (`/clear`, `/resume`). The two headless turns share that allowance when a classic `SessionStart` hook supplies an initial message. Batch JSON includes the first turn's Mod logs along with the final answer. Failures are also recorded in the debug log.

## Risks

- A headless run that was silent about a failing hook now writes a line to stderr. The answer on stdout and the exit code do not change.
- The status is what the terminal session knows. A second Qwen Code process has its own.

## Acceptance

- In a terminal, an installed Mod whose hook throws leaves the transcript unchanged, and its detail view shows the count and the last failure in both renderers.
- The same Mod linked from a directory reports the failure once, and again after `/clear`.
- `qwen -p` reports it once, answers the prompt and exits 0.
- The detail view names skipped events, and gives the reason for a Mod that did not load.
