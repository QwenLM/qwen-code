# Session Menu P1

[English](session-menu-p1.md) | [简体中文](session-menu-p1.zh-CN.md)

## Problem and scope

P0 (#20186) unified session menu order across desktop, touch and Recent. Live WebKit review on `main` exposed four remaining issues:

1. Sessions bound to multiple open PRs expand every watch-and-fix entry at the top level. On desktop, the labels truncate at 288 px and grow the menu past 430 px. On a 390 px phone, the touch Action Sheet overflows by 314 px.
2. Desktop session details are reachable only through hover tooltips. Keyboard users and Recent rows have no explicit menu entry.
3. Disabled actions with multi-line reasons vertically center their icons against tall text blocks, and muted text inside `opacity-50` buttons washes out in light theme.
4. The trailing group color dot reuses the 14 px left-column dot next to 12 px text, and narrow sheet PR rows truncate the PR number behind the refresh and watch-and-fix controls.

This P1 change is frontend-only. It makes no daemon API or schema changes and keeps P2 items (mark unread, bulk actions, undo) out of scope.

## Design

### Pull requests submenu (`pullRequests`)

- Build PR actions once in `WebShellSidebar.tsx`.
- When a session has zero or one actionable autofix entry, keep the top-level items flat so single-PR sessions stay one click away and existing single-PR contracts remain unchanged.
- When a session has two or more actionable autofix entries, collapse them and `Bind PR` (when available) into a single Group 2 item (`id: 'pullRequests'`, trailing summary `#<first> +<rest>`).
- Desktop renders a Radix `DropdownMenuSub` (or a disabled `DropdownMenuItem` when the row is busy so the disabled reason stays visible).
- Touch extends `sidebar-core/SidebarActionSheet` with an additive `subpages` map and `subpageId` on items. The legacy `subpage` and `opensSubpage` props are kept as a shared-component compat surface, not a Managed dependency: no production caller passes them today (only `SidebarActionSheet.test.tsx` exercises that path), so a later removal is a cleanup rather than a breaking change for Managed hosts. Selecting `Pull requests` opens a synchronous subpage with the PR watch actions, a separator, and `Bind PR` (which hands off via `closeAndRun`).

### Desktop session details entry (`details`)

- When desktop renders a menu (`!useActionSheet`, `menuActions.length > 0`) and `sessionActionItems.has('details')` is true, prepend `Session details` (`id: 'details'`, Group 3 before `export`).
- Rows configured with only `items: ['details']` or with all actions inline still render no `More actions` trigger. Touch omits the menu item because the Action Sheet already embeds `SessionDetailsContent`.
- Selecting `Session details` opens `DialogShell` wrapping `SessionDetailsContent` (`variant="sheet"`), reusing the live catalog resolution helper shared with `actionSheetModel`. The dialog suppresses row hover tooltips, blocks collapsed-rail auto-close, closes if its owning workspace is removed, and restores focus to the menu trigger on close.

### Visual and density polish

- Align icons to the first line (`items-start` + `mt-0.5`) when a disabled reason is shown. Style the reason with `text-[11px] leading-snug text-popover-foreground/75` so it stays readable under `opacity-50` in both light and dark themes.
- Render trailing group color indicators at 8 px (`size-2 rounded-full`) while leaving the 14 px left-column swatch inside the group picker unchanged. Widen the desktop menu ceiling to `max-w-80` and trailing labels to `max-w-40`.
- Allow `.sessionDetailsPrRow` to wrap as a narrow-viewport fallback and hide the `Refresh` text label below `sm` (`max-sm:sr-only`, keeping the icon and `aria-label`) so the full `#<number>` link, refresh icon and watch-and-fix button fit on one row at 390 px without clipping digits or leaving wrap whitespace.

## Acceptance and verification

- Unit and mutation tests cover desktop and touch multi-PR submenus (including busy state, `Bind PR` dialog handoff, and single-PR flat retention), desktop `Session details` dialog (including `items: ['details']` non-regression, workspace removal, and PR refresh), visual/a11y regressions, and remaining P0 guard pins.
- Run `npm run typecheck`, `ts-file-size-ratchet`, `check-test-file-size`, Prettier, oxlint and ESLint.
- Verify in Playwright WebKit against an isolated built `dist/cli.js serve` across light and dark themes on desktop (1440×960) and phone (390×844), plus the P0 menu and split-picker probes. No open questions.
