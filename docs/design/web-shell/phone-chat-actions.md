# Phone chat actions

[English](phone-chat-actions.md) | [简体中文](phone-chat-actions.zh-CN.md)

## Problem and scope

On phones, individual panel buttons leave little room for the session title. Change only the standard chat header. Keep the outline, environment activity, scheduled tasks and artifact counts directly accessible (new sessions start from the sidebar drawer's 44 px button rather than a duplicate session-header button). Do not change host headers or panel behavior.

## Design

At a shell width of 459 CSS px or less, group context usage, session usage and time, and the right panel under More actions. Use the existing availability checks and callbacks. Keep a single available action inline: an extra tap should buy title space. Use the shared dropdown with labeled items and 44 px minimum touch height. Wider layouts retain inline icons.

## Acceptance

Compare desktop, tablet and phone widths. Check that the phone title gains space without a taller header. Verify keyboard dismissal, touch selection, visibility settings and resizing. No open questions.
