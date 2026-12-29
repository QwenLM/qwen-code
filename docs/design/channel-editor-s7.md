# Channels S7: progressive configuration

[English](channel-editor-s7.md) | [简体中文](channel-editor-s7.zh-CN.md)

## Problem and scope

The create dialog gives session tuning and PR delivery the same weight as credentials. Editing requires scrolling between policies. Validation scrolls via the document without focusing, missing shadow hosts. Change only ChannelEditorDialog, its local presentation and draft validation, translations and tests. No picker, daemon, protocol, permission, pairing or QR changes.

## Decisions

- Keep identity, credentials, destinations and access visible. Use keyboard disclosures for optional session and PR-bound panels on creation; keep settings needing required input visible (a preselected session scope needs no input), preserve mounted controls and existing Advanced defaults. Editing starts expanded for those panels.
- Show a wrapping edit-only draft preview near Save. Translate only recognized policy and isolation choices; omit unsupported settings and outbound channels. Never interpolate credentials, lists, descriptor text or arbitrary values. Policies are selections, not authorization guarantees or live status. If Named tasks conflicts with a non-user isolation, keep the selected value and mark the conflict explicitly.
- Mirror GitHub's dependency check: non-empty action templates require bound delivery, with the error on that switch so the panel opens and focuses it. Removing or clearing the last template retires the shown error.
- Reveal invalid sections, then focus and center the control within this form, including grouped inputs. For required record rows, focus the first editable row before the picker. Preserve Advanced error priority, draft, request construction, revision checks and dismissal guards.

## Acceptance and risks

Test keyboard, hidden errors, sensitive inputs, locale coverage and identical requests. Inspect desktop light and narrow dark Chromium for clipping and reachable actions. A collapsed panel must not reset values or hide permissions. No open questions.
