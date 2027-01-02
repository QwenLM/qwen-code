# Web Shell Sidebar Navigation Consolidation and Information Architecture

[English](2026-12-17-web-shell-sidebar-navigation-consolidation.md) | [简体中文](2026-12-17-web-shell-sidebar-navigation-consolidation.zh-CN.md)

- **Status:** Phase 1 implemented (Phases 2–3 proposed, pending sign-off)
- **Date:** 2026-12-17
- **Code baseline:** `origin/main` @ `3745ddcc197a`
- **Scope:** `packages/web-shell` (primary navigation information architecture, route mapping, and page containers), plus a small pre-auth document route alignment check in `packages/cli/src/serve/web-shell-preauth.ts`

## Problem Statement

As Web Shell evolved to support high-concurrency Daemon workloads, the left sidebar (both the 56px desktop `SidebarRail` and the mobile `SidebarNavigationSheet`) accumulated 12–13 flat top-level entries. Several entries now overlap in naming, responsibility, and attention signals:

1. **Overlapping labels and mental models:** `Event Inbox`, `Channel events`, and `PR watches` sit side by side as top-level navigation items. Users cannot immediately tell what each entry covers or where to go first to handle pending work.
2. **Fragmented attention surfaces:** Answering "what needs my attention or decision right now?" is split across three places — the secondary-column header bell `ActivityView` (`⌥⌘U`, unread/approval/question/error sessions), the primary rail `Event Inbox` (cross-workspace triage queue with right-side interactive chat, but no sidebar badge), and the primary rail `PR watches` (the only primary rail icon carrying a red/blue numeric attention badge).
3. **Domain diagnostic logs promoted to top-level navigation:** `ChannelEventsPage` is a read-only operational diagnostic log for Channel adapters (`*-channel-events.jsonl`, showing `inbound`/`outbound`/`task`/`poll` filtering and polling records), yet it occupies a permanent primary navigation slot (gated only by `projectFeaturesEnabled && primaryNavItems.has('channelEvents')`, so it appears even when no channels are configured), while `ChannelsManagerPage` itself provides no direct link to these logs.
4. **Frequency inversion and rail overflow:** Each `SidebarRail` slot takes `46px` (`RAIL_ITEM_HEIGHT = 40` + `RAIL_ITEM_GAP = 6`). At common `720–900px` viewport heights, 12+ primary icons routinely overflow into the `More` menu. Meanwhile, high-frequency `Session Overview` is tucked inside the bottom `More` popover on desktop, while low-frequency diagnostics and configuration pages occupy top-level rail slots.

## Current State (as of `adb04b348954`)

### 1. Full Inventory of Navigation Surfaces

- **Default primary navigation list** (`DEFAULT_PRIMARY_NAV_ITEMS` in `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`):
  `newTask`, `liveMonitor`, `eventInbox`, `agents`, `plugins`, `channels`, `channelEvents`, `live`, `scheduledTasks`, `prWatches`, `workflows`, `goals`, `artifacts`, `managed`.
- **Desktop bottom `More` menu:** Holds overflowed primary entries plus `Session Overview`, `Manage Workspaces`, `Split View`, `Daemon Status`, `Theme`, `Local Files`, `Desktop Relay`, `Update`, and `Version`.
- **Mobile navigation drawer** (`SidebarNavigationSheet` in `packages/web-shell/client/sidebar-core/SidebarRail.tsx`): Organized into four paired groups — Work (`home`, `sessions`, `event-inbox`, `monitor`, `goals`, `artifacts`), Automation (`scheduledTasks`, `prWatches`, `workflows`), Tools/Integrations (`channels`, `channel-events`, `live`, `plugins`, `agents`), and System (`daemonStatus`, `settings`, etc.).
- **Secondary-column top header actions:** Renders the `ActivityView` bell button when `!sectionView` (`activityEnabled = organizationEnabled && !sectionView`).
- **Existing sidebar visibility settings** (`packages/web-shell/client/settings.ts`): `ui.sidebar.showPrWatches` (default `true`), `ui.sidebar.showGoals` (default `true`), `ui.sidebar.showArtifacts` (default `true`), and `ui.sidebar.showResourceStrip` (default `false`).

### 2. Actual Responsibilities and Couplings of the Three Focal Entries

| Entry                                  | Actual component & data                                                                                                                                                                                                                                             | Key interaction constraints                                                                                                                                             | Overlap with sibling entries                                                                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Event Inbox** (`/event-inbox`)       | `EventInboxPanel` + `event-inbox-model.ts` (cross-workspace session edge transitions P0/P1/P2 + Daemon issues; in-flight PR #21057 adds restart recovery, PR Watch alerts, and read-only Inbox Agent)                                                               | Wide split pane (left queue + right interactive `ChatPane`); narrow in-panel overlay                                                                                    | Overlaps with `ActivityView` on sessions needing attention; overlaps with `PR watches` on PR attention / Watch `needsHuman` items                                           |
| **Channel events** (`/channel-events`) | `ChannelEventsPage` (`useChannelEvents` reading the latest 200 read-only `inbound/outbound/task/poll` records, gated on `channel_management`)                                                                                                                       | Read-only filter view; opening it currently exits `channelView` and switches the secondary sidebar back to ordinary sessions                                            | Belongs entirely to the `Channels` domain, yet is absent from `ChannelsManagerPage`; name collides with `Event Inbox`                                                       |
| **PR watches** (`/pr-watches`)         | `AutofixPrWatchesDialog` + `AutofixPrFleetBar` (cross-workspace Open PR inventory, decision buckets `Ready to Merge / Needs Human / Auditing / Fixing / Queued / Watching / Unwatched`, batch `Watch all`, `Pause/Resume all`, Post-fix Audit, and Verify controls) | Evolved into a **PR-centric high-frequency fleet control plane**, mobile-first with 44px touch targets; currently the only primary nav item with a red/blue count badge | Reuses `ScheduledTasks` plumbing and `AutofixPrWatchSummary`, but its mental model and frequency far exceed cron schedules; shares "needs human" signals with `Event Inbox` |

### 3. Parallel Workstreams and Hard Constraints

- **PR #20879** folds `Live Monitor` into a view toggle inside `Session Overview`, naturally retiring `liveMonitor` from the primary rail once merged.
- **PR #21057** adds restart recovery, PR Watch decision items, and read-only Inbox Agent into `EventInboxPanel`; **Session Supervisor** is adding AI triage into `SessionOverviewPanel`.
- **TS file size ratchet:** `packages/web-shell/client/App.tsx` and `WebShellSidebar.tsx` are guarded by the repository's diff-scoped TS file size ratchet (strict net line growth cap). Any navigation consolidation must place new container logic in dedicated modules.
- **Public contract surface:** `WebShellSidebarPrimaryNavItem`, embedded host `sidebar.primaryNav.items`, `WEB_SHELL_PAGES` (`navigationUrl.ts`), `WEB_SHELL_PAGE_PATHS` (`packages/cli/src/serve/web-shell-preauth.ts` — note: `/event-inbox` is not yet listed there, leaving a cold-start document-navigation gap), and `ui.sidebar.*` setting keys are all compatibility contracts.

## Goals

1. **Establish a clear sidebar admission taxonomy:** Reserve the primary rail for high-frequency workbenches and dedicated session sections; place domain diagnostic logs and secondary configuration inside domain tabs or opt-in visibility controls so new features do not keep expanding the primary rail.
2. **Eliminate conceptual duplication and attention fragmentation across `Event Inbox`, `Channel events`, and `PR watches`:**
   - Remove `Channel events` from the primary sidebar and fold it into a `Channels` "Activity logs" tab while preserving the `channelView` secondary column and deep-link compatibility;
   - Establish `Event Inbox` as the **single global triage and attention hub** (with a unified sidebar badge) and define a clean boundary with the header bell `ActivityView`;
   - Keep `PR watches` as an independent **PR fleet control plane** (neither demoted into `Scheduled Tasks` nor crammed into `Event Inbox` tabs that break the split-pane layout), while clarifying its positioning and making its sidebar presence demand-driven so non-PR users see zero idle chrome.
3. **Deliver in low-conflict phases:** Each phase must be independently shippable and verifiable, sequenced around #20879 and #21057 to avoid large merge conflicts.

## Non-Goals

- This Phase 0 design step **does not modify any production or test code**.
- No changes to the Daemon channel-events JSONL format, `/autofix-pr/watches` or `/autofix-pr/fleet` backend APIs, or the existing multi-tab layout of `PluginManagerPage`.
- No removal of existing page capabilities or breakage of existing deep-link URLs (`/channel-events`, `/pr-watches`, `/event-inbox`, `/channels`).
- No breaking changes to embedded hosts that explicitly configure `sidebar.primaryNav.items` and `sidebar.footer.items`.

## Target Information Architecture

### 1. Target Rail Taxonomy

Both the desktop `SidebarRail` and mobile `SidebarNavigationSheet` follow a four-tier hierarchy. Every future entry must fit one tier and pass its admission rule:

| Tier                                                          | Responsibility                                                                                        | Target primary entries                                                                                                                                | Notes / Changes                                                                                                                                                                                    |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1: Daily Workbenches** (high-frequency core)               | Cross-workspace session browsing, overview/monitoring, unified triage, PR fleet batch control         | `Home`, `Session Overview` (includes Live Monitor), `Event Inbox` (single global attention badge), `PR Fleet` (formerly `PR watches`, on-demand)      | `Live Monitor` folded into `Session Overview` via #20879; promote `Session Overview` out of desktop `More` into the primary rail; unify pending-action badge on `Event Inbox`                      |
| **L2: Dedicated Session Sections** (`sectionView`)            | Domains owning both a dedicated secondary session column and a right-hand management view             | `Channels` (right pane: `Configuration` \| `Activity logs` tabs), `Live`                                                                              | `Channel events` moves into the second tab of `Channels`, freeing one top-level slot                                                                                                               |
| **L3: Extensions & Automation** (medium/low-frequency config) | Rules, workflows, extensions, and goal management                                                     | `Plugins` (already houses Extensions/MCP/Skills/Agents), `Scheduled Tasks`, `Workflows` (kept); `Goals`, `Artifacts` (remain gated by `ui.sidebar.*`) | `Agents` appears only when `collaborationAvailable` is true; future consolidation of `Scheduled Tasks` + `Workflows` into an `Automation` shell can be evaluated later (not coupled to Phases 1–2) |
| **L4: System & Global Utilities** (fixed footer / `More`)     | Settings, Daemon Status, Workspaces management, Split View, Theme, Update, Local Files, Desktop Relay | `Settings`, `More`, collapse/expand                                                                                                                   | Preserves existing rail footer contract and `webshell-minimal-navigation` behavior                                                                                                                 |

**Admission rules for future features:**

- Read-only operational/diagnostic logs **must not** claim a top-level rail icon; they belong inside a tab or diagnostic drawer of their owning domain.
- With a unified triage hub (`Event Inbox`), sub-domains must not introduce parallel top-level pending-action count badges (lightweight object-level running indicators remain allowed where justified).
- Specialized fleet consoles that apply only to specific workflows (such as `PR watches`) should default to **zero standing footprint** for users not running that workflow (auto-surfacing when relevant data exists or when explicitly pinned).

### 2. Concrete Boundaries for the Three Focal Domains

#### A. `Channels` Domain: Fold `Channel events` into an "Activity logs" Tab

- **Container structure:** Add a thin wrapper `ChannelsHubPage` (under `packages/web-shell/client/components/channels/`), following the `PluginManagerPage` `Tabs` pattern with two sub-views:
  1. `settings` (default): renders the existing `ChannelsManagerPage` (channel setup and runtime lifecycle controls);
  2. `logs`: renders the existing `ChannelEventsPage` (read-only operational logs, titled "Activity logs" / 「运行日志」 rather than "Channel events" / 「频道事件」 to eliminate terminology collision with `Event Inbox`).
- **Shared workspace & channel context:**
  - `ChannelsHubPage` owns a shared `selectedWorkspaceCwd` state so switching between "Configuration" and "Activity logs" preserves the selected workspace;
  - Add a lightweight "View logs" action (`onInspectChannelLogs(channelName, workspaceCwd)`) on each configured channel card in `ChannelsManagerPage` that switches directly to the `logs` tab pre-filtered to that channel (`ChannelEventsPage` gains optional `initialChannelFilter` / workspace synchronization props);
  - Preserve the `Channels` `sectionView` behavior: in desktop rail mode, clicking `Channels` keeps the secondary column on channel sessions while the right pane switches cleanly between Configuration and Activity logs without losing channel-session context; clicking "Open session" on a log entry keeps its existing session navigation behavior.
- **Mobile and single-column adaptation:**
  - In the mobile drawer (`phoneNav`), navigating to `Channels` opens `ChannelsHubPage` (or transitions from the channel-session section header) with top-level "Configuration | Activity logs" tabs immediately reachable;
  - In single-column mode (`!railLayout`) or when `channelNavigationEnabled === false`, clicking `Channels` opens `ChannelsHubPage` directly with both tabs and a back button.
- **Route and host backward compatibility:**
  - Remove `'channelEvents'` from the default standalone Web Shell primary navigation list;
  - Keep `/channel-events` in `WEB_SHELL_PAGES` and `WEB_SHELL_PAGE_PATHS`: visiting `/channel-events` directly opens `Channels` pre-selected to the `logs` tab (no 404, preserving bookmarks and links);
  - If an embedded host explicitly passes `'channelEvents'` in `sidebar.primaryNav.items`, preserve compatibility by routing its callback to `Channels` on the `logs` tab (deprecation can be considered in a future major version).

#### B. `Event Inbox` and `ActivityView` (Header Bell): Unified Attention Surface

- **Single global triage hub:**
  - `Event Inbox` owns all cross-workspace actionable transitions and alerts: permission approvals, user questions, main/sub-session turn errors, recently completed turns, PR attention, merged-PR cleanup, PR Watch `needsHuman`/overdue items (#21057 S4), restart recovery (#21057 S4), and Daemon issues.
- **Lightweight sidebar attention badge (respecting footprint and alert-color rules):**
  - Add a compact badge to the `Event Inbox` primary entry counting only **actionable/blocking** items (P0 + PR Watch `needsHuman` + unacknowledged errors); render nothing when the count is zero;
  - Compute the count from existing lightweight summaries (session catalog live-state blocking counts + Daemon issues + `prWatchSummary.needsHumanCount`) without mounting `EventInboxPanel` or adding new polling loops;
  - Render a compact dot overlay in the narrow desktop rail (distinguishing urgent/blocking from routine attention) and a numeric pill in expanded lists and the mobile sheet, with exact counts in the accessible label.
- **Boundary with the header bell `ActivityView`:**
  - When `Event Inbox` is enabled in the host, `ActivityView` overlaps heavily on approval/question/error/unread sessions;
  - Two convergence options (to be finalized before Phase 2):
    - **Recommended (converge):** Hide the redundant secondary-header bell when `eventInbox` primary navigation is enabled and route `⌥⌘U` to `Event Inbox`; keep the bell for minimal embedded hosts that do not enable `eventInbox`.
    - **Conservative (narrow):** Keep the bell, but narrow it strictly to a quick filter ("unread/active only") over the current sidebar session list, removing the parallel priority-inbox framing.

#### C. `PR watches`: Retain Independent Fleet Console, Fix Naming and Zero-Data Footprint

- **Explicitly keep it out of `Scheduled Tasks` and out of `Event Inbox` tabs** (see Design Decisions below).
- **Two changes to remove perceived duplication:**
  1. **Decouple alerts from fleet control:** Actionable Watch alerts (`needsHuman`, overdue, merged-watch cleanup) flow into `Event Inbox` and its unified badge, while `PR watches` focuses on PR fleet visibility and batch operations (label can be evaluated toward "PR Fleet" / 「PR 监视」 to avoid reading like another event feed).
  2. **Demand-driven default visibility (zero footprint for non-PR users):**
     - Evolve `ui.sidebar.showPrWatches` to support an `'auto'` default while remaining backward-compatible with boolean values:
       - Explicit `false`: always hidden from the sidebar (still reachable from session PR menus, `Event Inbox` Watch cards, and `/pr-watches`);
       - Explicit `true`: always shown;
       - Unset / `'auto'` (new default): **automatically appears in the primary sidebar whenever at least one active/needs-human Watch or at least one Open PR binding is observed**, and takes zero sidebar space otherwise.
     - Heavy PR users keep 1-click access and mobile 44px fleet controls with zero extra clicks; users without PR workflows gain back a primary rail slot.
- **Close the `/event-inbox` pre-auth document route gap:**
  - Add `'/event-inbox'` to `WEB_SHELL_PAGE_PATHS` in `packages/cli/src/serve/web-shell-preauth.ts` (matching `/channels`, `/channel-events`, and `/pr-watches`) so hard refreshes and cold-start navigations to `/event-inbox` follow the same SPA document allowlist.

## Design Decisions and Trade-offs

### Decision 1: Why not fold `PR watches` into a tab inside `Scheduled Tasks`?

- **Wrong mental model:** After Watch & Fix Slice 4, `AutofixPrWatchesDialog` manages cross-workspace Open PR decision buckets (including `Unwatched` PRs), batch `Watch all`, `Pause/Resume all`, Post-fix Audit, and Verify lifecycle controls. It is a **PR fleet console**, not a cron schedule editor.
- **Extra click cost on mobile:** Heavy users open PR fleet controls frequently on phones; burying it under a secondary tab in `Scheduled Tasks` doubles navigation cost and breaks discoverability.
- **Unnecessary state coupling:** `ScheduledTasksDialog` and `AutofixPrWatchesDialog` have separate polling lifecycles and state models that gain nothing from sharing one page shell.

### Decision 2: Why not place `PR watches` as a second tab inside `Event Inbox`?

- **Incompatible layouts:** `EventInboxPanel` uses a full-height, zero-padding master-detail split pane (`App.module.css` switches the panel body via `:has([data-web-shell-event-inbox="true"])`) with an embedded interactive `ChatPane`. `AutofixPrWatchesDialog` is a full-width card list headed by `AutofixPrFleetBar`. Putting both behind top tabs causes jarring layout shifts and stacks too many header bars on mobile (page tabs + fleet bar + filter pills).
- **Different axes and lifecycles:** `Event Inbox` is an inbox-zero queue driven by edge transitions (and evolving toward Inbox Agent triage); `PR watches` is a persistent entity-centric dashboard that remains useful even when every PR is green and zero inbox items exist.
- **Conclusion:** Keeping both as distinct workbenches while consolidating alerts into `Event Inbox` and making `PR watches` demand-driven resolves the overlap without degrading either workflow.

### Decision 3: Why fold `Channel events` into `Channels` rather than merging it into `Event Inbox`?

- `ChannelEventsPage` displays low-level adapter diagnostics (`poll` durations, `reason_filter` skips, API budgets, dedup drops) for debugging, which directly contradicts `Event Inbox`'s non-goal of avoiding raw operational log noise.
- Hosting it as a second tab inside `Channels` keeps the left `channelView` channel-session list intact and allows 1-click "View logs" navigation directly from any configured channel card with channel filtering pre-applied.

## Phased Rollout Plan (Sequenced Around Parallel PRs)

| Phase                 | Scope                                                                                                                                                                                                          | Dependencies / Timing                                                                                                           | Blast Radius & Conflict Profile                                                                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Phase 0 (Current)** | Author and approve this bilingual design doc; freeze taxonomy and compatibility contracts                                                                                                                      | None                                                                                                                            | `docs/design/` only; 0 code conflict                                                                                                       |
| **Phase 1**           | **Fold `Channel events` into `Channels` (`ChannelsHubPage`: `Configuration \| Activity logs` tabs + per-channel quick link + `/channel-events` deep-link mapping)** + add `/event-inbox` to pre-auth allowlist | Ready to start immediately on latest `main`                                                                                     | **Small–medium**; concentrated in `components/channels/`, keeping `App.tsx` / `WebShellSidebar.tsx` net delta `<= 25` lines (ratchet-safe) |
| **Phase 2**           | **Consolidate attention surfaces:** `Event Inbox` sidebar badge + `ActivityView` bell deduplication/narrowing + promote `Session Overview` to desktop primary rail                                             | Start after **PR #20879** (Live Monitor in Session Overview) and **PR #21057** (Event Inbox S1–S5 + Inbox Agent) land on `main` | **Medium**; avoids repeated rebase conflicts in `WebShellSidebar.tsx`, `SidebarRail.tsx`, and `App.tsx`                                    |
| **Phase 3**           | **Demand-driven `PR watches` visibility (`auto` default) and final rail polish** (mobile drawer pairing refinements, settings copy, visual snapshot updates)                                                   | After Phase 2                                                                                                                   | **Medium**; touches `settings`, `AppPresentation.test.tsx`, `pr-watches*.spec.ts`, and 5-locale i18n                                       |

## Constraints, Risks, and Mitigations

1. **TS file size ratchet:** `App.tsx` and `WebShellSidebar.tsx` sit near ratchet limits. **Mitigation:** Encapsulate Phase 1 tab/workspace/channel-filter coordination in a new `ChannelsHubPage.tsx`; encapsulate Phase 2 inbox attention aggregation in a dedicated hook (e.g., `use-event-inbox-attention-count.ts`) so core host files stay within diff limits.
2. **Mobile `Channels` reachability:** In `phoneNav` drawer mode, users must be able to reach both "Configuration" and "Activity logs" without dead ends. **Mitigation:** Verify the `mobileOpen` + `channelView` flow explicitly during Phase 1 and cover both drawer navigation and per-channel "View logs" filtering in 390×844 Chromium E2E tests.
3. **Layout and embedded-host regressions:** Desktop rail, desktop single-column, `webshell-minimal-navigation` (home-only hosts), and legacy hosts explicitly passing `primaryNav.items: ['channelEvents']`. **Mitigation:** Cover all four modes in unit tests (`AppPresentation.test.tsx`, `SidebarRail.test.tsx`, `WebShellSidebar` suites) and route explicit legacy `channelEvents` entries to `ChannelsHubPage` on the `logs` tab.
4. **Sidebar flicker with demand-driven `PR watches`:** Cold-start loading must not cause the `PR watches` icon to flash in and out. **Mitigation:** In Phase 3, keep the entry absent until loaded data confirms an active Watch or Open PR binding, latch visibility stably for the session once shown, and always honor explicit `true`/`false` overrides in `ui.sidebar.showPrWatches`.
5. **Localization and visual snapshots:** Any label, tab title, or setting copy change must update all 5 Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) plus transcript stubs, and refresh affected scenarios in `visuals/screenshots.spec.ts`.

## Validation Plan and Acceptance Criteria

### Phase 0 (This Design Document)

- Both `docs/design/2026-12-17-web-shell-sidebar-navigation-consolidation.md` and `.zh-CN.md` exist with working reciprocal links, aligned headings, and identical technical identifiers.
- Markdown formatting is clean and unrelated existing working-tree changes remain untouched.

### Phase 1 (`Channel events` Folded into `Channels`)

- Desktop rail and mobile drawer no longer display a standalone `Channel events` primary navigation button by default.
- Opening `Channels` offers `Configuration` and `Activity logs` tabs that share the selected workspace and preserve the desktop `channelView` channel-session column.
- Clicking "View logs" on a channel card switches to the `Activity logs` tab pre-filtered to that channel.
- Visiting `/channel-events` directly (including cold-start refresh) opens `Channels` on the `Activity logs` tab.
- Visiting `/event-inbox` directly is allowed by `WEB_SHELL_PAGE_PATHS`.
- Unit tests (`ChannelsManagerPage`, `ChannelEventsPage`, `ChannelsHubPage`, `SidebarRail`, `AppPresentation`, `navigationUrl`, `web-shell-preauth`), `npm run build`, `npm run typecheck`, and real Chromium desktop/mobile (1280×720 and 390×844) E2E tests pass.

### Phase 2 (Attention Consolidation & `Session Overview` Promotion)

- `Event Inbox` renders an accurate badge when actionable/blocking items exist, renders nothing at zero, and adds zero new background polling requests.
- The `ActivityView` header bell follows the chosen decision (removed when Inbox is active, or narrowed to a local list filter) with no duplicate alert noise on desktop or mobile.
- `Session Overview` is reachable directly from the desktop primary rail alongside #20879's view toggle.

### Phase 3 (Demand-Driven `PR watches` & Final Rail Consolidation)

- With no active Watches and no Open PR bindings, the default sidebar shows no `PR watches` placeholder; when active/needs-human Watches or Open PR bindings exist, the entry appears for 1-click access; explicit `ui.sidebar.showPrWatches` `true`/`false` overrides always win.
- All existing `pr-watches*.spec.ts` E2E specs and 5-locale i18n checks pass.

## Open Questions (For Sign-Off Before Implementation)

1. **Final disposition of the header bell `ActivityView` (before Phase 2):** When `Event Inbox` is enabled, should we hide the secondary-header bell (mapping `⌥⌘U` to `Event Inbox`), or keep the bell narrowed to an in-place "unread/active only" filter on the session list?
2. **Default visibility and naming of `PR watches` (before Phase 3):** Should we adopt `'auto'` visibility (auto-show when active Watches or Open PR bindings exist, hidden otherwise), or keep it always visible under a clearer entity name such as `PR Fleet` / `Pull Requests`?
3. **Approval to start Phase 1 now:** Phase 1 (folding `Channel events` into `Channels` as an "Activity logs" tab) has zero dependency on #20879 or #21057 — should we proceed to implement Phase 1 on top of latest `origin/main`?
