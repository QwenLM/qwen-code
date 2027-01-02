# Web Shell side task alerts

[English](web-shell-side-task-alerts.md) | [简体中文](web-shell-side-task-alerts.zh-CN.md)

## Problem and scope

The side-task status shown in the menu and tabs (`sideTaskStatusLabels`; see [side task status](web-shell-side-task-status.md)) is only visible while the panel is open, but users can miss changes while the panel is closed. Notify only for known active children of the current parent and workspace, excluding the visible selected task. Do not change menus, search, catalog requests, polling, connections, persistence or OS notifications.

## Design

- `App.tsx` supplies the current active list, selection, connection readiness and existing open action to `useSideTaskAlerts` outside the panel. Observe the same workspace live store as the side-task status feature, not transcript history or catalog flags. Ignore requests started before observation. First observations after mount, reconnect, lost coverage, focus or owner changes silently establish a baseline. Opening another sidebar page or main view for the same parent does not reset observation or dismiss alerts.
- Reuse the sidebar resolver and the side-task status labels (`sideTaskStatusLabels`). Report changes into approval or question. Require an observed foreground prompt before reporting error or explicit idle with no error or background work. Finished means the turn ended, not that the task succeeded. Disappearance is never completion.
- Reuse `ToastHost` deadlines, capped stack, polite announcements and dismissal. Keep task alerts local, remove obsolete actions, and open the current list item only on explicit activation. Do not steal focus. Render actionable alerts below the app header when no panel is open, and left of and below a docked panel. In a floating drawer (including its fullscreen mode), render toasts in the panel banner flow below its header so they stay inside the drawer and never overlay the tab strip or content controls. In a docked fullscreen panel, render actionable side-task alerts in the panel banner flow and keep other toasts on the elevated app-level host above modals. Embeds replacing the host with the text-only `onToast` callback do not receive actionable alerts.

## Risks and acceptance

Sparse observations, short turns and tasks outside the loaded list may be missed by design. The side-task list is loaded only through the existing panel catalog request; alerts do not start an unopened-panel fetch, so a reload with the panel closed may not alert until that catalog has loaded. Alerts auto-dismiss after the shared ToastHost deadline (5 seconds); an unchanged pending state does not re-alert until a new state transition. Panel banner toasts participate in panel layout, so an open modal dialog may cover them until it closes or their deadline expires. Ordinary toasts kept on the elevated app-level host in a docked fullscreen panel stay above modals and may overlay panel content until their deadline expires. Verify transitions, duplicates, stale responses, focus and scope resets in unit tests. In Chromium check desktop/light and narrow/dark presentation, dismissal, panel-header controls, empty-action controls, fullscreen Tab containment and navigation without creation. No open protocol questions.
