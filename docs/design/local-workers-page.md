# Local Worker management

[English](local-workers-page.md) | [简体中文](local-workers-page.zh-CN.md)

## Design

The status card shows eight entries. Add a dedicated sidebar page in both local Web Shell modes, retaining the card. ManagedStandaloneApp supplies the authenticated requester only when boot advertises `localOpsAvailable`. Use the main shell custom page and the managed-only sidebar content pane. LocalWorkersPage reads the existing ops snapshot on demand; group live records by PID, separate historical records and report truncation. Records are not Workspace names or slot counts. No lifecycle writes or protocol changes.

Show paired devices by name and connection state above local diagnostics. Read the gateway node list independently on open and refresh so a diagnostics failure cannot hide devices. Lead with My Workers. Pair status text with a dot and show the platform and existing WorkerResourceSummary, which suppresses offline or expired usage. Collapse local diagnostics by default. Separate pending launches (INTENT, LAUNCHING) from history; lead with status and start time and keep identifiers in expandable details.

Keep the Worker entry inside the main navigation. In managed-only mode, hide the conversation pane and suspend its interactions while viewing Workers. Keeping the pane mounted preserves the new task's draft, working directory and Plan mode. Sidebar actions remain available.

## Acceptance

Check both modes, absence without capability, refresh, failure, empty data, shared PIDs, more than eight records and mobile navigation. After a refresh, Escape and Ctrl+Y must not cancel or retry a background turn. Returning to a new task must preserve the submitted text, working directory and Plan mode. No open questions.
