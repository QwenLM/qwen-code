# Web Shell: recap and next steps

[English](web-shell-followup-recap.md) | [简体中文](web-shell-followup-recap.zh-CN.md)

## Problem and scope

The automatic recap gives no indication of existing suggestions. Settings describe Enter as accepting a suggestion and allow fractional counts. Managed has recap side queries but no automatic follow-up channel. This design changes presentation only, not manual recap history, generation, preferences, or submission.

## Decisions

- App passes the available list and visible inline state only to DaemonAutoRecapHint. It forwards ordinary recaps and actions to AutoRecapHint. Managed callers still need only recap and onDismiss. Show one short cue, not a second list. Suppress the cue when blocked and the inline cue when collapsed or when the input is nonempty. Refresh draft visibility only while the inline hint is visible so ordinary typing does not rerender App. Compare whole strings using followupKey; replace an identical recap with the cue, never remove a partial match. Preserve independent dismissal. Inline availability does not guarantee a matching draft prefix.
- SettingsMessage uses the existing select for counts 1 (default, inline), 2 and 3 (list). Keep the original editor for nonstandard values. Reuse user/workspace writes; explicit per-turn overrides take precedence. Copy targets the combined S1/S2 contract: normal send submits the draft; list text fills it and a separate button sends.
- ManagedSideQueryPanel explains the limitation only for recap. Keep its own capability checks. Share five translations via followup-recap-messages; no new requests or persistent state.

## Validation and acceptance

Check both layouts in Chromium and test transitions, duplicates, independent recap controls, localized scope and count selection, and Managed fallback. No duplicated action, false switch or change to defaults. Verify send behavior after S1/S2 integration; those changes are not part of this slice. No open protocol questions.
