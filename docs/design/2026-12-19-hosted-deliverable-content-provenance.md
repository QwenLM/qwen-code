# Hosted deliverable content provenance

[English](2026-12-19-hosted-deliverable-content-provenance.md) | [简体中文](2026-12-19-hosted-deliverable-content-provenance.zh-CN.md)

## Problem and scope

A Hosted workspace edit records metadata before uploading bytes. An unchanged metadata record is a reference, not a new revision; it may leave the previous producer on the deliverable, or skip a same-Turn attribution write altogether. Reusing the deliverable's current Turn or producer at upload time can therefore misattribute the bytes. Another reference can change the current Turn without changing the revision.

## Design

The internal content upload accepts optional provenance (`turnId`, `source`, `toolName`, `toolCallId`, `hookEventName`). The publisher sends the Turn resolved by the record response and the provenance of the tool or hook that produced the file. Before attaching content, persistence fences the same writer lease as before and checks that the Turn already has an attribution for this exact tenant, Session, and deliverable. The upload does not introduce a new authority or require a schema change.

When the digest changes, the transaction commits bytes metadata and producer provenance together and uses that producer in the public deliverable and event. A replacement increments the revision once. A same-Turn `created` attribution stays `created`; a cross-Turn reference that actually replaces bytes becomes `updated`. An unchanged digest does not transfer producer provenance, and uploads without the optional fields retain their legacy behavior. Metadata-only records still set reference membership without promoting it to a content update.

## Acceptance

- The same deliverable ID downloads the edited bytes and reports the edit call on its head and matching Turn attribution.
- An intervening metadata reference at the same revision retains its own attribution and does not take credit for the edit.
- Same-Turn creation followed by an edit keeps action `created` while updating the producer and revision. Replays and fenced writes do not emit extra changes.
