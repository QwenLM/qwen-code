# Local Worker management

[English](local-workers-page.md) | [简体中文](local-workers-page.zh-CN.md)

## Design

The status card shows eight entries. Add a dedicated sidebar page in both local Web Shell modes, retaining the card. ManagedStandaloneApp supplies the authenticated requester only when boot advertises `localOpsAvailable`. Use the main shell custom page and the managed-only sidebar content pane. LocalWorkersPage reads the existing ops snapshot on demand; group live records by PID, separate historical records and report truncation. Records are not Workspace names or slot counts. No lifecycle writes or protocol changes.

Show My Workers above local diagnostics. Include revoked devices, and use the shared node-state resolver, dot class and six-language status labels. Share platform labels with the execution target picker. Read the node list independently on open and refresh with `includeRevoked=true`; an unsupported gateway (404/405/501) renders a neutral message, a refresh failure keeps the last loaded devices with an inline error, and refresh stays available while diagnostics are pending. Healthy local diagnostics stay collapsed by default with the pending-start count in the summary; failures render an alert outside the disclosure. Separate pending starts (INTENT, LAUNCHING) from history; lead with localized status and start time and keep identifiers in expandable details.

While the device request is in flight, ignore repeated refresh actions and retain keyboard focus. Use the shared 30-second Worker timeout so a stalled request can be retried. Keep previous devices only for the same requester. After a failed refresh, show the latest error even if the gateway previously reported no support. Hide stale counts and records when diagnostics fail or are still loading.

Keep the Worker entry inside the main navigation. In managed-only mode, hide the conversation pane and suspend its interactions while viewing Workers. Keeping the pane mounted preserves the new task's draft, working directory and Plan mode. Sidebar actions remain available.

## Acceptance

Check both modes, absence without capability, refresh, failure, empty data, shared PIDs, more than eight records and mobile navigation. After a refresh, Escape and Ctrl+Y must not cancel or retry a background turn. Returning to a new task must preserve the submitted text, working directory and Plan mode. No open questions.
