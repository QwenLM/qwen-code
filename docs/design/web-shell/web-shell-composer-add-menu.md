# Web Shell Composer Add Menu

[English](web-shell-composer-add-menu.md) | [简体中文](web-shell-composer-add-menu.zh-CN.md)

## Problem

The composer can already do a lot of "add something to this message" work, but almost all of it has no visible entry point. Files must be dragged in or pasted. Referencing a workspace file requires knowing to type `@`. Invoking a skill requires knowing to type `/`. A user who does not know a capability exists has no way to discover it.

There is a related gap behind this one: the repository already contains a consolidated "more actions" surface in the composer, but it only renders on touch-like devices. On desktop it does not exist at all, so desktop users have no capability list of any kind.

## Goal

Give the composer a `+` button at the front of its toolbar that gathers the "add to this message" capabilities which currently lack a visible entry point.

The `+` is an **entry point, not a capability**. It surfaces what already exists.

## Design

### Positioning

- **Front-end only.** No new backend capability, no daemon route changes, no message-structure changes.
- **Additive.** Existing toolbar controls (model, approval mode, voice, workspace, git branch, context usage, width) keep their current position and behavior. Two later mode entries live in this menu: Plan, when the host also lists `plan` and supplies a toggle, whose permanent switch leaves the toolbar (see "Plan mode" below); and Shell, as a capability-gated Run command row when the daemon advertises `session_shell_command` (see "Run command" below and [Web Shell `!` shell-command composer UX](../web-shell-bang-composer-ux.md)).
- **Off by default, via the toolbar item list.** Web Shell already lets the host declare which built-in toolbar controls to render. `addMenu` joins that list as an opt-in identifier and is absent from the default list, so existing embedders see no change.
- The standalone host appends `addMenu`, alongside the `plan` it already listed, to the context-sensitive defaults so empty-state Git controls are preserved. Split-view panes opt in through their pane list, which omits the width control because pane sizing owns their width, and carries the workspace chip only when one is shown.
- **"Add to message", plus mode rows.** An earlier draft also carried a "this task's context" group (context usage, session recap, Goal, shell mode). It was removed as unrelated to what `+` means, and that group stays removed. Two narrow exceptions were admitted later as rows below a separator, widening `+` from "add to this message" to "add to this message, or choose how it is handled": Plan mode and Run command. Plan's reasons are specific to the toolbar switch it replaced: it is chosen rarely, yet its switch was the heaviest control on the toolbar and the only switch in the row; it must not return to the permission menu, because planning and execution permission are independent (see [DAC Chat Plan toggle](../dac-plan-toggle.md)); and chat composers such as Codex already put this kind of per-task mode behind `+`, so that is where people look for it. Run command had no quiet desktop entry either, and hiding it when the daemon does not advertise session shell commands keeps the menu honest; its full interaction is specified in [Web Shell `!` shell-command composer UX](../web-shell-bang-composer-ux.md). The rejected group's other items each have another home (the context ring, slash commands); Plan and Run command had none that was quiet. Management surfaces (MCP servers, tools, agents, settings) stay out deliberately — they already have sidebar entry points, and repeating them turns a discoverability fix into navigation redundancy.

### Menu contents

The "Add to message" group offers the following submenus.

| Item             | Description | Behavior                                                                            |
| ---------------- | ----------- | ----------------------------------------------------------------------------------- |
| Add file ▸       |             | Submenu; choose "Attach to message" or "Upload to workspace", then pick local files |
| Reference file ▸ |             | Submenu; searches workspace files by name; inserts a reference                      |
| Sessions ▸       |             | Search by title or ID and insert a session reference when supported                 |
| Extensions ▸     |             | Plain submenu list with descriptions; inserts an enabled extension reference        |
| MCP ▸            |             | Plain submenu list; no filter; inserts an MCP server reference                      |
| Skills ▸         |             | Submenu; lists skills; prepends the skill's invocation to the front of the input    |

**Why one file entry, not two.** Two adjacent top-level entries that both start with "pick a local file" are hard to distinguish. One "Add file" submenu keeps the main menu compact while making the destination explicit before the native picker opens.

The Sessions submenu uses the same [session search](../web-shell-session-references.md) as the `@` picker and the touch drawer. It appears only when the workspace supports session references.
Below the small-screen breakpoint, menus narrow and secondary descriptions hide so adjacent submenus fit without horizontal clipping.

### Plan mode

When the host lists `plan` as well as `addMenu` and supplies a Plan toggle, the menu adds a Plan row separated from the preceding rows by a menu separator. The non-submenu rows after the insert rows appear in this fixed order: BTW, Run command (capability-gated), Input history, Plan mode, and Workflow mode.

| Item      | Description                       | Behavior                                                                 |
| --------- | --------------------------------- | ------------------------------------------------------------------------ |
| Plan mode | Plan first, run after you approve | Checkbox row, not a submenu; checked while Plan is on; toggles Plan once |

- It is one of the non-submenu rows separated from the preceding rows by a menu separator, with a leading icon and a second line; it follows Input history and precedes Workflow mode. The description hides below the small-screen breakpoint like the other secondary descriptions.
- Choosing it closes the menu, toggles Plan exactly once, and returns focus to the composer input, like the insert rows.
- While mode controls are busy (a mode change or a plan-approval handoff) the row is disabled and states the reason, "Switching mode", in the place the other rows show "Unavailable".
- It does not depend on the workspace, so it still shows under the empty-state row when no add action is available.
- The trigger keeps its "Add to message" accessible name, so the row is not discoverable from the trigger alone. Plan stays reachable through `/plan`, and the toolbar chip reports its state; the toolbar side is specified in [DAC Chat Plan toggle](../dac-plan-toggle.md).
- A host that lists `addMenu` without `plan`, or passes no toggle, gets no Plan row.

### Run command

When the host lists `addMenu` and the daemon advertises `session_shell_command`, the menu also carries a capability-gated Run command row (desktop and the touch drawer share the terminal icon, action label, and one-line description; desktop shows the `!` shortcut hint). The row shows the selected exit state while shell mode is active, and active shell mode hides incompatible rows (attachments/upload, references, sessions, skills, extensions, MCP, BTW, Plan, Workflow, Live voice, and the mobile slash-command palette) while keeping the shell toggle and input history available. The composer shell-mode entry, visual state, chip, and input transitions are specified in [Web Shell `!` shell-command composer UX](../web-shell-bang-composer-ux.md). Without the capability the row is absent and `!` remains ordinary text.

### Layout and interaction

- The trigger is an icon-only button, first built-in control in the toolbar row, after the host's toolbar-start slot.
- **`+` visibility is decided by the host toolbar item list alone.** When `addMenu` is in the list, `+` is present; when not, it is absent. It does not disappear because all add actions are unavailable in the current workspace — that would make the entry point flicker across workspace switches and defeat discoverability precisely when it is needed most. If the host has opted in but every inner capability is unavailable, `+` opens to an empty-state row explaining that no add actions are available here.
- All "Add to message" items are one line. After the insert rows, the non-submenu rows appear in fixed order, each separated from the preceding rows by a menu separator: BTW, Run command (capability-gated), Input history, the two-line Plan row, and Workflow mode, each gated by its own capability.
- Submenus open as a **separate flyout to the right of the row on hover**, not as in-place expansion. Expanding in place makes the panel tall and hides the whole picture.
- Long lists inside a submenu scroll rather than growing past the viewport.
- **The menu must never lie.** An item either works when clicked or is not shown, or is shown disabled with a stated reason. Silent no-ops are the primary failure mode this design guards against.
- Searchable submenus distinguish loading, empty, and failed states. File and session searches have accessible names. Clicking a row focuses its search box. Hovering opens the submenu without moving focus into the search box.
- After a file attachment or reference is selected, focus returns to the composer input instead of the `+` trigger. A synchronous reference is appended to the draft and leaves the caret after the tag so subsequent typing follows it.
- Switching tasks or workspaces, or disabling the composer, closes the menu and discards any pending native file selection so stale results cannot cross composer owners.
- **Skills prepend, they do not replace.** Selecting a skill inserts its invocation at the very beginning of the input; anything the user has already typed, and any reference chips already inserted, are preserved and follow after the invocation. This holds whether the draft is empty or not, and removes the "disable Skills on non-empty draft" branch an earlier draft carried.
- Keep typed characters in the search box so menu typeahead cannot move focus to a matching result. The menu uses the existing keyboard navigation and focus restoration.

### Files

| Area                       | File                                                              |
| -------------------------- | ----------------------------------------------------------------- |
| Menu itself                | new `client/components/composer/AddMenu.tsx`                      |
| Wiring and enablement      | `client/components/ChatEditor.tsx`                                |
| Reusable reference sources | new `client/hooks/useAtMentionSources.ts`, consumed by both menus |
| Copy                       | `client/i18n.tsx`                                                 |

`ChatEditor.tsx` has grown large enough to be a signal, but this change does not restructure it — it only guarantees the new menu does not land inside it.

## Constraints established during investigation

These are facts about the current system that shape the design, and each one rules out an otherwise obvious implementation.

1. **References are text plus display metadata, and the kinds differ in what they actually do.** A referenced extension really does get its context injected into the turn. A referenced MCP server injects an advisory note. A reference to a specific MCP **resource** is not processed by the backend at all on the Web Shell path — it reaches the model as literal text.
   → MCP stops at the server level. That is not a simplification, it is the only form that works; offering resource drill-down would mean shipping a menu item that does nothing.
2. **A referenced workspace file is likewise not expanded into content** — the model still has to read it. Copy must not imply the file's contents were delivered.
3. **A skill invocation must sit at the very beginning of the input to take effect.** The insertion strategy owns this: selecting a skill prepends the invocation to the front of the input, leaving already-typed text and already-inserted reference chips intact after it. That is what makes disabling Skills on a non-empty draft unnecessary — the constraint is honored by where the insert lands, not by refusing to insert.
4. **Attachments and uploads are two existing lanes** with their own preconditions (host flag, daemon capability, workspace trust). The menu reads the results those checks already produce rather than re-deriving conditions, so the `+` menu and the `@` panel can never disagree about the same file.
5. **File referencing needs both browsing and workspace-wide search.** The submenu opens on the current directory and lets users enter folders, but directory browsing alone is not viable at real file counts. Name queries use the existing global search path and are treated as literals because file names can contain pattern metacharacters.
6. **Inserting must never clobber existing input.** Text already typed and chips already inserted survive every insert. This rules out the whole-input replacement approach that other features use safely only because their input is guaranteed empty.
7. **Sharing providers must not change the existing `@` panel.** Directory drill-in is enabled only for the `+` file submenu; `@` continues to use workspace glob search whenever that action exists.

## Touch

The mobile layout and its additional actions are now specified by
[Mobile composer actions](mobile-composer-actions.md). It replaces horizontal
flyouts with a bottom drawer with Back and Close controls, and adds explicit
photo/camera, command, history, Shell, and Live voice entries. The non-goals below
continue to describe the desktop dropdown; the linked design supersedes them
for touch. Attachment and reference insertion reuse their existing lanes; skill
and command prefixes preserve the native textarea draft.

## Non-goals

- Backend changes, new capabilities, message-structure changes.
- The "this task's context" group (context usage, session recap, Goal, shell mode). Plan mode and the capability-gated Run command row are the two narrow later exceptions, for the reasons under Positioning and "Run command".
- An "all commands" entry. Typing `/` already covers it, and dropping this row also removes the draft-state problem that came with it.
- Management pages.
- MCP resource-level references.
- **Subagent targeting.** There is no way to deterministically route a message to a named subagent: no agent kind exists among referenceable objects, agent selection is a model-side tool argument, the session request carries no related field, and no backend path maps user text to an agent. The only available form is natural language begging the model to comply, which guarantees nothing and violates the never-lie rule.
- A host-facing API for registering custom `+` items. Built-in add items plus the Plan and Run command rows, gated by the existing toolbar item list and daemon capability mechanisms.
- Restructuring the existing touch-only actions surface, or restructuring `ChatEditor`.

## Risks

- The Add file submenu carries a real semantic difference (message-scoped attachment vs workspace-persistent file). Its wording must make both outcomes explicit.
- A new leading control widens the toolbar's minimum width, squeezing the label-collapse budget on narrow split panes. Collapse behavior at small widths needs regression checking.
- The largest piece of work is not the menu: the built-in reference sources are private to one hook and must be lifted into a shared module so both the `@` panel and `+` consume the same source of truth.
- Prepending a skill invocation in front of existing text produces a message the user did not literally type ("/review foo" from a draft that read "foo"). Acceptable — it is exactly what typing `/` first would produce — but the transition must be visible enough that the user notices the shape of their message changed.

## Deferred (found here, not fixed here)

File separately; do not fold into this change.

- The `@` panel already offers MCP **resource** drill-down, which the Web Shell backend ignores. Users believe they referenced a resource; they did not.
- Choosing a row that moves state elsewhere in the composer, as the Plan row does, is not announced to a screen reader: the menu closes, focus goes to the input, and the chip appears in the toolbar. The switch this row replaced reported its own state because it was focused. Announcing correctly needs to distinguish a change the user asked for here from one that arrives with a session or from `/plan`, which the composer cannot tell from props alone; a live region driven from props alone announces a session switch as if the user had caused it.
- The never-lie rule has a gap around Plan, inherited from the control the Plan row replaced. A split pane does not fold write-blocked state into the composer's disabled prop, so while a pane is loading its transcript, or its connection is in error, choosing Plan mode is a silent no-op rather than a disabled row with a reason. The main composer does fold that state in, which disables this menu's trigger and so protects the row — but not the toolbar chip, which stays enabled and silently does nothing while that session is write-blocked. Closing either half means giving the composer the reason the host would decline for, which it is not told today.
- Extension names containing spaces or non-ASCII characters are escaped on write by the client but never unescaped by the backend matcher, so such references can fail silently.
- The file-upload design document claims inserted `@` references are consumed by an existing resolver. That describes the TUI path; the daemon path does not do it.
- Two different touch-detection helpers exist with different semantics, one of which is a re-implementation-and-widening of the other.

## Verification

Behavior-level, not tied to an implementation shape:

1. When `addMenu` is not in the host's toolbar item list, `+` never appears. When it is present, `+` sits at the front of the toolbar and no other control moves, except that the Plan switch gives way to the menu row and the toolbar chip when `plan` is also listed.
2. Add file lands on the message as an attachment when the user chooses "Attach to message", and lands on disk plus inserts a reference when the user chooses "Upload to workspace". The file, session, extension and MCP submenus insert the correct reference form. Skills prepends the invocation to the very front of the input.
3. File referencing finds a target anywhere in the workspace from a partial name.
4. The MCP submenu inserts a server-level reference for every server, including ones that expose resources, using the same syntax the `@` panel uses for servers without resources; it intentionally does not enter resource drill-down.
5. Selecting a skill with an empty draft yields the invocation followed by a space. Selecting a skill with a non-empty draft yields the invocation, a space, then the previous draft — with any reference chips intact.
6. No insert loses already-typed text or already-inserted references.
7. When an individual capability is unavailable, its item is hidden or disabled with a reason; `+` itself remains visible whenever `addMenu` is in the host's toolbar item list. If every inner item is unavailable, `+` opens to an empty-state row and does not silently vanish.
8. Desktop keeps the set described here. Touch uses the pages and additional editing actions defined in [Mobile composer actions](mobile-composer-actions.md); verify both surfaces against their respective designs.
9. A long submenu scrolls instead of overflowing the viewport.
10. Check that clicking Sessions focuses the search box and typing a matching title keeps focus there.
11. With `plan` listed and a toggle supplied, Plan mode sits below Input history and above Workflow mode, shows a check while Plan is on, toggles once per choice, returns focus to the composer, and is disabled with the reason "Switching mode" while mode controls are busy. Without `plan` or without a toggle the row is absent. It remains under the empty-state row.
