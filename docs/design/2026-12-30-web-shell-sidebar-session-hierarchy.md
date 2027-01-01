# Web Shell sidebar: session hierarchy inside a workspace

[English](2026-12-30-web-shell-sidebar-session-hierarchy.md) | [简体中文](2026-12-30-web-shell-sidebar-session-hierarchy.zh-CN.md)

## Problem and current state

Each run of a scheduled task is a session of its own. A daily task therefore
adds a row to its workspace every day, and the sidebar presents those rows
ahead of the work the user started:

- Sections are ordered color, named group, scheduled task, Ungrouped. A single
  scheduled run is enough to push every ordinary session into an "Ungrouped"
  section at the bottom, even when the user has never created a group.
- Scheduled-task sections start expanded, so a task with 41 runs takes five
  rows plus a "Show more" button before the first session of the user.
- Every run repeats the task name and a calendar icon. The part that differs,
  the run time, is at the end and gets cut off.
- Indentation contradicts the nesting. A scheduled-task title starts at 40px,
  an Ungrouped title at 34px, and the sessions inside both at 30px, so children
  sit to the left of their parent. Group titles are also bolder (600) than the
  workspace name above them (500).

## Goals

- Show the sessions the user started first, without a header they did not ask
  for.
- Reduce each scheduled task to one row that still says when a run needs the
  user.
- Make nesting readable from indentation alone.

## Scope boundaries

In scope: the session list inside a workspace, for the primary workspace,
secondary workspaces, and workspaces on other hosts.

Out of scope: the Recent, Pinned, and Archived lists, which keep the full run
name and the calendar icon; the daemon, SDK, and storage of sessions; and how
sessions are assigned to colors, groups, or tasks.

## Proposed solution

### Order and the Ungrouped header

Sections are ordered color, named group, Ungrouped, scheduled task. The
Ungrouped header is rendered only when at least one color or named group exists,
because it only means something next to them. Without them the same sessions are
listed directly under the workspace, and a collapsed state stored for Ungrouped
is ignored while its header is hidden.

A sub-session created by a scheduled run is listed with that run, nested under
it. That holds in the task's section and in a color or named group the run was
placed in. In any other section it would appear as a top-level session, and
without the Ungrouped header it would be indistinguishable from a session the
user started. A sub-session with a color or group of its own stays there.

### Scheduled tasks start collapsed

The sidebar already stores collapsed section ids in
`qwen-code-web-shell-collapsed-session-groups`. For scheduled tasks the default
is reversed, so the exception to store is the opened one: `expanded:` followed
by the section id, in the same list. Opening a task is remembered across reloads
in both the primary and the per-workspace namespaces. An id stored by an earlier
version for a task the user had collapsed has no effect, and the task remains
collapsed.

While a search is active, matching runs are shown regardless of that state, and
the stored state does not change. A task being collapsed never hides a rename in
progress. A collapsed task that contains the open session stays collapsed, as
collapsed groups and workspaces already do.

### What the header says

The header shows the task title, the sessions that need the user, the number of
runs, and a chevron. A run's sub-sessions are hidden along with it, so the hint
counts them too; the number of runs does not. The hint reuses the tags of the
rows, with a count: for example "1 Approval" and "2 Continue". It covers
approvals, questions, and interrupted sessions. Its accessible name and tooltip
are the existing "N sessions waiting for you". Failed sessions are not counted:
the state persists until the next turn, so one old failure would keep the hint
on forever.

### Run titles

Inside its task a run is titled with its time only, such as "12-30 09:00", and
has no calendar icon. The shortened title applies when the run name is exactly
the section title followed by the generated time suffix. Renamed runs, and runs
created before the task was retitled, keep their full name. The full name
remains in the accessible text, the details popover, search, rename, and copy.

### One indentation rule

The text of a child starts where the title of its parent starts. Sessions
directly under a workspace start at 30px, like the workspace name. Group icons
and dots also start at 30px, in a 14px slot, so every group title starts at
50px, and the sessions and "Show more" button inside start at 50px as well. The
offset is applied to the list, so tree, touch, and selection rows move together,
and it uses logical properties for right-to-left languages. Group titles use the
weight and color of session rows.

Rows on other hosts use the same compact tree geometry as the focused host.

The Working fold and the date groups of the activity view use the same header
and follow the same rule.

## Constraints and risks

- Users who relied on seeing runs at a glance now need one click, once per task.
- "Select all" acts on visible rows, so runs in a collapsed task are no longer
  included by default.
- The run time is recognized by the shape of the name, as grouping already does.
  A manual rename ending in the same shape is treated as a generated name.
- A workspace whose first page contains only runs shows a collapsed task and the
  existing "Load more" control; older sessions are loaded from there.

## Validation plan

- Unit tests: section order and header rule, sub-session placement, run titles,
  default and persisted fold state.
- Component tests: the primary list, secondary workspaces, and other hosts,
  including search and a remount.
- Stylesheet test: header start, icon slot, gap, and list offset add up to the
  same text position.
- Browser check: positions and screenshots before and after in light, dark,
  touch, and right-to-left layouts.

## Acceptance criteria

- With no color or named group, a workspace shows its own sessions first, with
  no Ungrouped header, followed by one row per scheduled task.
- With a color or named group, the Ungrouped header is present and comes before
  scheduled tasks.
- A task opened by the user is still open after a reload.
- The header of a collapsed task shows how many of its runs and their
  sub-sessions need the user.
- Runs inside a task show their time only; a renamed run shows its name.
- Group titles, the sessions inside them, and their "Show more" button start at
  the same position.
