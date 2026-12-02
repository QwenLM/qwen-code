# Reference past sessions in Web Shell

[English](web-shell-session-references.md) | [简体中文](web-shell-session-references.zh-CN.md)

## Problem

The Qwen Code terminal can include an earlier session as context for a new prompt. Web Shell needs the same workflow in its composer so users can reuse a previous investigation or decision while continuing the current session.

## Design

Web Shell adds a Sessions category to its desktop `@` picker and to the touch composer's Add menu. It loads a page of 20 recent active tasks from the existing catalog for the composer's workspace and searches tasks with recorded user input by title or ID. Selecting a result displays its title and submits `@session:<uuid>`. Users can also type an ID or an exact, unique session title. Spaces in a manually entered title use the terminal's backslash escaping.

The daemon advertises `session_references`. Web Shell exposes the category when the capability is present and the composer resolves to a trusted local workspace. The main composer and split panes use their respective workspace identities. Managed, SSH, Live, and standalone composers are outside this feature's scope.

The ACP backend reads references under the receiving session's workspace identity and runtime storage. This identity also applies when the receiving session runs from a Git worktree or changes its working directory. Each active workspace task resolves at most once per submitted message. The existing transcript projection keeps visible conversation text and one-line tool statuses. Its default budget of 8,000 estimated tokens per reference favors recent messages. The projection is escaped and labeled as untrusted reference material inside a system reminder sent to the model. The user-facing message retains the submitted text. Cancelling a reference read during a queued message preserves the submitted message.

Manual title resolution scans the active workspace catalog up to the existing title lookup limit to detect ambiguous titles. Picking a session uses a direct UUID lookup.

References to the current, archived, hidden, missing, or foreign sessions and ambiguous titles stay as literal prompt text. Channel-delivered prompts and automatic Goal prompts keep their existing resolution behavior.

## Verification

In a local workspace with a saved conversation, choose the session from the picker and check the submitted text and the recipient's model request. Repeat with a typed ID and a title, then switch between two registered workspaces and verify that both picker results and prompt context follow the recipient. A missing or ineligible reference should leave the turn able to complete. An older daemon should expose the existing picker categories.
