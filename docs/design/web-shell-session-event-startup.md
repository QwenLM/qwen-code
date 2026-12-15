# Start Web Shell session events during metadata loading

[English](web-shell-session-event-startup.md) | [简体中文](web-shell-session-event-startup.zh-CN.md)

## Problem and scope

When a host selects a session, Web Shell can already display the restored
transcript while it reads providers, commands, context, Git branch and Goal.
The slowest read also holds up live events. A running answer may look frozen
even though the daemon is producing text. This change concerns the session
provider in `packages/web-shell/client/daemon/session/DaemonSessionProvider.tsx`.
It preserves the public API, host preparation before sending, workspace
selection, event protocol and replay cursor.

## Ordering and ownership

- Establish the session, apply the replay snapshot and initialize configuration
  ownership before subscribing. Respect suspension and resume as before.
- Run metadata reads alongside the event loop. Publish the connection and
  replay flags once. Keep Goal reconciliation independent and retain warnings
  for failed reads. Keep the post-subscription configuration check ordered
  after the initial snapshot and the stream's replay boundary.
- Check the attachment even on reconnects that reuse the client. Discard late
  results and warnings from retired attachments. Retry unfinished metadata
  when a stream restarts. Keep newer live fields and configuration writes.
- A new turn can invalidate an interrupted prompt before the first context
  arrives. Keep recovery ordering separate from configuration writes and
  accept terminal recovery only for the current session and generation.

## Acceptance

Hold metadata open and verify restored history and new text render in order.
Complete the reads and check that replay stays complete and live changes
survive. Cover attachment replacement, reconnect, recovery and failed reads
in provider tests. In a browser, switch sessions through host props and
verify the target answer appears while context is still pending.
