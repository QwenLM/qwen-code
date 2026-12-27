# A10: Read-only analysis history

[English](web-shell-a10-trail.md) | [简体中文](web-shell-a10-trail.zh-CN.md)

## Gap and scope

W6 has one session shelf but no host or query history. Mount it in the live `DaemonTranscriptViewport` only for a matching session, outside virtual rows. Hide the shelf while older pages remain because scrolling to the top can fetch history. Use loaded interactive ACP tool groups before folding, never historical navigation, managed detail loaders, exports or nested calls. Managed previews lack a shared authorized list and exact jump contract; leave them unwired.

## Decisions

`AcpResultShelf` projects only `acpDataResult` successes from current props. Require a message ID and a nonblank call ID unique across loaded tools including children: `MessageList` matches calls first. Jump directly through the list ref, not a history fallback; report a rejected jump. On acceptance also request the matching tool to expand, cancelling pending reveals on withdrawal or session change. Session changes reset local UI. No second result store, requests, execution, drafts, persistence or changes to cards and analysis panels.

`ResultShelf` switches its single list between W6 controls and read-only transcript order independent of pins. Show the tool name and use W7 `SqlResultPreview` without draft actions only for the same result's `displaySql`; otherwise show counts. Never infer dependencies from order, names, arguments or optional provider IDs. History covers loaded results only, not every query in the session.

## Acceptance

Test identical names, absent IDs, collisions, removal, session reuse, folded jumps and comparison regression. Inspect desktop keyboard and narrow touch in light and dark with local fixtures. A queued jump is not proof of final scroll position. Live server replay remains unverified.
