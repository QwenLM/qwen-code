# Event Inbox numbers in Web Shell (S2)

[English](inbox-number-s2.md) | [简体中文](inbox-number-s2.zh-CN.md)

## Problem and scope

Local cards reuse session slots and have browser fingerprints, not daemon versions. Even a unique workspace, session and kind can identify an earlier occurrence. S2 changes Web Shell only. S1 owns numbering, persistence and the SDK lookup.

## Design

- In `EventInboxPanel` expose a collapsible read-only list from `GET /daemon/inbox` via `requestRest`. Fetch once on expansion or manual refresh, never per card. Show numbers directly on daemon records and analysis sources in `InboxAgent` and `InboxAskDrawer`. Never join local cards, resolved snapshots or actions by approximate identity. When the host locks a workspace (`workspaceCwd`), limit the numbered list, exact lookup, analysis source previews and share links to trusted workspace IDs matching that path. Changing the lock immediately hides stale results, while unlocking keeps cross-workspace browsing.
- `InboxNumber` accepts only positive safe integers. A full `E123` search (case insensitive) bypasses local filters and uses `getInboxEvent(123)` after a short debounce. Require the returned number to match and respect any locked workspace filter. Isolate responses by client, scope and query. Current and historical results have copy controls but no mutations or session attachment. Copy uses the shared clipboard fallback for non-secure HTTP.
- Share `/event-inbox?inboxEvent=E123` under the current mount path, excluding other parameters and fragments. Allow link copying only when URL navigation is enabled and `isPageOriginDaemon(workspace.baseUrl)` proves the daemon is on the page origin; otherwise show only the number copy control, never infer from `?daemon=` alone. Sync the number for reload and history only when URL navigation is enabled and the URL matches the inbox under the current mount. Remove only that parameter on leaving exact search and never carry it across mounts or daemon targets. Do not generate links for daemon overrides. Deep links take precedence over automatic decisions and start with filters expanded. In Assist mode, clearing search (including from an `E123` deep link) keeps the filters section expanded and preserves keyboard focus. Users can always toggle filters by mouse or keyboard. Keep `#123` as ordinary search. Localize controls and errors in `event-inbox-messages`.

## Acceptance and risks

Test mobile and desktop access, copy success/failure, missing SDK or numbers, stale responses, mismatches, safe integer boundaries, workspace-lock filtering and immediate lock switching, embedded host link gating, real keyboard search clearing/focus and historical links. Older daemons must retain local search. Numbers are daemon-local; sharing requires access to the same daemon. Verify the S1 response shape and history retention on the stacked branch; no fallback reconstruction.
