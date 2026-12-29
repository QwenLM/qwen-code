# Channels S7: progressive configuration

[English](channel-editor-s7.md) | [简体中文](channel-editor-s7.zh-CN.md)

## Problem and scope

The create dialog gives session tuning and PR delivery the same weight as credentials. Editing requires scrolling between policies. Validation scrolls via the document without focusing, missing shadow hosts. Changes cover the dialog, local draft validation, translations and tests. No picker, daemon, protocol, permission, pairing or QR changes.

## Decisions

- Keep identity, credentials, destinations and access visible. Use keyboard disclosures for optional session and PR-bound panels on creation; keep settings needing required input visible (a preselected session scope needs no input), preserve mounted controls and existing Advanced defaults. Editing starts expanded for those panels.
- Show a wrapping edit-only draft preview near Save. Translate only recognized policy and isolation choices; omit unsupported settings and outbound channels. Never interpolate credentials, lists, descriptor text or arbitrary values. Policies are selections, not authorization guarantees or live status. Mark a non-user isolation as conflicting with Named tasks when both are selected.
- Before sending, check that nonblank GitHub action templates require bound delivery and Named tasks use per-user isolation; reveal and focus the relevant switch or isolation options without changing the draft. Turning Named tasks off restores an isolation changed only by that toggle. Removing or clearing the last template retires the shown error. Focus the form alert when the server rejects a save. Preserve Advanced error priority, draft, request construction, revision checks and dismissal guards.
- Reveal invalid sections, then focus and center the control within this form, including grouped inputs. For a required GitLab template record, focus the first editable row or the add picker when there are no rows.

## Acceptance and risks

Test keyboard, hidden errors, sensitive inputs, locale coverage and identical requests. Inspect desktop light and narrow dark Chromium for clipping and reachable actions. A collapsed panel must not reset values or hide permissions. No open questions.
