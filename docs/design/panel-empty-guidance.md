# Web Shell empty panels

[English](panel-empty-guidance.md) | [简体中文](panel-empty-guidance.zh-CN.md)

## Problem and scope

Before the first chat, Session overview reports an empty table. Change overview reports an empty scope even on the Uncommitted tab. Neither tells users what will appear. Scheduled tasks, goals, PR watches and channel events already explain their purpose. Leave those pages, the session sidebar, welcome screen and model settings alone.

## Decisions

In `SessionOverviewPanel.tsx`, explain that sending a message starts a session whose status appears here. Allow the hint to wrap inside the existing cell. Keep loading and failure distinct. Use the existing no-data state for filters, not first-use guidance.

In `ChangeOverviewPanel.tsx`, suggest refreshing after editing a workspace file only for an empty, settled Uncommitted tab. Do not imply that editing changes a commit or PR. Reuse the existing refresh control. Change only empty content and the five translations. Add no requests, buttons or persistent layout.

## Acceptance

Check both panels in a fresh workspace in desktop, tablet and phone WebKit. Verify wrapping, search, refresh and a real file change. Unit tests distinguish empty, unavailable, loading, error and populated states. No open questions.
