# Web Shell environment panel: the session's sub-sessions

[English](web-shell-environment-sub-sessions.md) | [简体中文](web-shell-environment-sub-sessions.zh-CN.md)

## Problem and current state

A session delegates work by launching sub-sessions (`create_sub_session`, a
person's `/send`). The sidebar renders the parent/child lineage, and the chat
header of a child offers a breadcrumb back to its parent. The parent's own page
has no settled place to look at what it launched:

| Surface                                 | What it shows                                                                 | Gap                                                                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sidebar session tree                    | Children of a parent, one level deep                                          | Per workspace and per loaded page; a child in another workspace is not nested under its parent, and a child on a linked daemon is absent entirely |
| Composer chip row (`ComposerTaskChips`) | `N other sessions`, `N sessions need your answer`                             | Running only — `chipKindFor` returns a `session` chip just for `status === 'running'`, so a settled launch disappears                             |
| Transcript                              | `create_sub_session` tool cards; a completion notification card               | Scattered, and scrolls away                                                                                                                       |
| Environment panel (`EnvironmentPanel`)  | environment, sources, subagents, background tasks, scheduled tasks, artifacts | No sub-session section                                                                                                                            |

`utils/composerTasks.ts` states the intended contract: a finished task loses its
chip and "stays reachable from the transcript, the environment panel and the
tasks dialog". Subagents, shells, monitors, workflows and scheduled tasks all
honour that pairing. Sub-sessions did not: once a launch settled, the parent's
page had no list of it.

## Goals

- List the launches this session made in the environment panel, settled ones
  included, and open one in the right panel without leaving the parent chat.
- Name where a launch runs when it is not beside this session.
- Keep the header activity dot honest about running launches.

## Scope boundaries

In scope: a new `subSessions` section in `EnvironmentPanel`, its item key in
`WebShellEnvironmentPanelItem`, the App wiring that feeds and opens it, and the
section title in every shipped locale.

Out of scope:

- **A parent row inside a child session.** `ChatContextHeader` already renders a
  parent breadcrumb with the shared workspace-trust rules; duplicating it in the
  panel adds a second copy of those rules for no new reach.
- **Surviving a daemon restart.** The list comes from the daemon's in-memory
  outgoing registry (see Constraints). Merging it with the persisted
  `parentSessionId` catalog is a separate change; the sidebar tree already covers
  persisted children of the same workspace.
- **Managing a sub-session.** Rename, pin, archive and delete stay in the
  sidebar. The panel is an index and an inspection entry.
- Daemon, SDK, protocol and storage changes: none. The route already returns
  these records.

## Proposed solution

`EnvironmentPanel` gains a `subSessions` section between `subagents` and
`backgroundTasks`, rendered only when the list is non-empty, like the subagent
and background-task sections. Each row shows:

- a chat icon and the launch label (falling back to the short session id if blank);
- a location tag, only when the launch is not beside this session: the linked
  daemon's link name, or the directory name of another local workspace (truncated
  with ellipsis when long so it never pushes the status off the row);
- its status, reusing the panel's existing status icon and labels, with the
  neutral `sidebar.userInputNeeded` label while `status === 'running'` and
  `waitingForInput` is true; explicit live wait flags refine the reason in the
  progress line ([task activity](../fleet-progress.md)).

Clicking a row opens the session in the right panel. A launch on a linked daemon
goes through `useOpenRemoteSession`, which resolves the browser's own connection
to that daemon; a local launch goes through `openSessionPanel`. Both local and
resolved remote opens keep the environment panel open when the right panel was
closed and the environment panel is still open for that session, via
`useOpenRemoteSession`'s `beforeOpen` callback on the async remote path — so an
unreachable link that resolves to nothing never leaves a stale preservation
flag behind.

App wiring:

- `useEnvironmentSubSessions` owns the whole surface: it reads the launches,
  applies the locked-workspace filter once for both the composer chips and the
  panel, and returns the panel props, so the two surfaces cannot disagree.
- The badge's comparison base is `activeWorkspaceCwd ?? connection.workspaceCwd`,
  passed separately from the panel's display `workspaceCwd` (which points at the
  parent session's worktree when it runs inside one). Same-workspace launches are
  therefore never mislabeled, and a `live` or `standalone` session — which has no
  workspace context — still names launches in another workspace instead of
  rendering them indistinguishable from local ones.
- `environmentRunning` counts a running launch when the section is enabled.
- Row clicks go through `openSessionPanel` locally and `useOpenRemoteSession`
  remotely; App passes its own translator into that hook, because App builds it
  above the `I18nProvider` it returns and the context default would otherwise
  render the unreachable notice as a raw key.
- `main.tsx` lists `subSessions` among the standalone shell's panel items.

## Design decisions and rationale

**A separate section, not a row kind inside `subagents` or `backgroundTasks`.**
A subagent is an agent inside this session and opens `SubagentDetail`; a
sub-session is a top-level session with its own transcript and opens
`SessionPanel`. Folding them together would make one list carry two different
click targets and two different lifecycles.

**Reuse the list the page already fetches.** `useSubSessionTasks` already reads
`GET /session/:id/tasks?includeSubSessions=true&includeRemoteSubSessions=true`,
refreshes on the daemon's `session.sub_session_task.changed` event and after a
`/send`, and polls every 10s while a launch runs. The panel adds no request.

**Hide the section when empty.** Most sessions never launch one. An always-on
empty section would tax every session for a minority feature, and hosts can drop
the item entirely.

**Name only foreign locations.** A tag on every row would repeat the workspace
the reader is already in. The tag appears only for a linked daemon or another
workspace, and only when the panel knows its own `workspaceCwd`.

**Filter by the locked workspace before rendering.** `openSessionPanel` already
refuses a local session outside the lock; listing rows that cannot be opened
would promise a navigation the view then blocks.

## Constraints and risks

- The daemon keeps these records in memory (`MAX_OUTGOING_PER_CALLER = 20`,
  oldest settled evicted first) and forgets them on restart. The panel therefore
  shows this daemon's current view of the session's launches, not a durable
  history. The sidebar tree remains the durable, same-workspace lineage view.
- Managed Agent sessions have no `session_sub_session_send` capability, so the
  hook stays disabled and the section never renders there.
- A remote row depends on the browser having a connection to the linked daemon.
  Without one, `useOpenRemoteSession` reports that the daemon is unreachable
  instead of opening a local session with the same id.
- A `lostContact` settlement renders as Status unknown rather than claiming an
  end, matching the composer rows ([task activity](../fleet-progress.md)).

## Validation plan

Unit tests:

- `EnvironmentPanel.test.tsx`: a settled launch stays listed and opens on click;
  no section without launches or without the item; location tags for a remote
  and a foreign-workspace launch and none for a local one (including when the
  parent runs in a worktree via `subSessionWorkspaceCwd`); the neutral waiting
  label applies only while running, with explicit live wait flags adding
  reasons in the progress line; blank labels fall back to the short session
  id; rows are disabled without an opener.
- `AppSubSessions.test.tsx`: the panel keeps a settled launch that produces no
  composer chip; a click opens the session tab; a locked workspace leaves out
  foreign launches; a linked-daemon launch never opens a local tab; the header
  activity dot lights only for running launches when enabled; the environment
  panel stays open across a local launch and is not falsely preserved after an
  unreachable remote click.
- `AppSubSessions.test.tsx` also pins the notice an unreachable remote row
  raises (translated, naming the daemon — a silent no-op and a raw key both
  satisfy "no local tab"), the badge in `live` and `standalone` contexts, and
  that a badged foreign launch still opens from an unlocked standalone session.
- `AppSubSessions.props.test.tsx`: the panel receives the workspace context cwd
  as its comparison base, falling back to the session cwd in `live` and
  `standalone` contexts.
- `EnvironmentPanel.test.tsx` also pins that a panel with no workspace of its
  own names no local location.
- `use-open-remote-session.test.ts`: `beforeOpen` fires synchronously right
  before opening a resolved remote link and never fires when unreachable.
- `i18n.test.ts`: the section title is present and translated in every shipped
  catalog, so a dropped entry cannot silently fall back to English.

Each new assertion was checked against a mutated build (panel fed an empty list,
locked-workspace filter removed, remote branch reduced to a no-op, translator
injection removed, badge base fallback removed, no-workspace guard removed,
local opener removed, one catalog entry dropped) and failed as expected.

Browser test: `client/e2e/web-shell.environment-sub-sessions.spec.ts` drives the
repository's mock daemon in Chromium and covers five launches at once — local
running, local completed, local waiting, foreign-workspace failed, linked-daemon
running — plus the translated section title and the translated unreachable
notice. It writes panel screenshots to
`.qwen/e2e-tests/environment-sub-sessions/`. Its narrow-viewport `@smoke` case
also runs in the `webkit` project.

Commands: `npm run build`, then `npm run typecheck` and `npm run test:ci` in
`packages/web-shell`, and `npx playwright test web-shell.environment-sub-sessions.spec.ts --project=chromium`
(`--project=webkit` runs its `@smoke` case).

## Acceptance criteria

- A parent session's environment panel lists its launches, including completed,
  failed and cancelled ones, for as long as the daemon reports them.
- Clicking a local row opens that session in the right panel and keeps the
  environment panel open; clicking a remote row resolves the linked daemon or
  reports it unreachable.
- A launch in another workspace or on a linked daemon carries a location tag; a
  launch beside this session does not.
- A launch waiting on input keeps the neutral "User input needed" label; explicit live permission or question flags add the reason in the progress line beside the latest evidenced time (for example, "Waiting for approval · Latest turn started ..."; [task activity](../fleet-progress.md)).
- With the sidebar locked to a workspace, launches into other workspaces are
  absent from the panel.
- The header activity dot is lit while a listed launch runs.
- Sessions that never launched anything, and Managed Agent sessions, render no
  sub-session section.

## Open questions

None blocking. A durable, cross-restart listing would need the persisted
`parentSessionId` catalog merged with this live list; that is deliberately left
to a follow-up.
