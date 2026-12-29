# Web Shell session menus

[English](session-menu-p0.md) | [简体中文](session-menu-p0.zh-CN.md)

## Problem and scope

Desktop and touch order commands differently. Recent only offers pin and archive. Unify active session menus without changing daemon routes. Exclude PR submenus, branches and new tabs.

## Design

WebShellSidebar.tsx builds commands for the target row. RecentSessions.tsx supplies the workspace identity. Never substitute another workspace by session ID. Use standalone handlers only for standalone rows. Omit commands without a reliable target or capability.

The dropdown and SessionActionSheet.tsx render nonempty groups in order: copy link and split; rename, pin, group and move; bind PR and Autofix; export; archive and delete. Show the group or color and disabled reasons. Preserve inline settings, Recent shortcuts, focus, hybrid pointers, desktop inline editing, touch dialogs and destructive confirmation.

Build links from the trusted application location and explicit session and workspace selectors. Do not forward credentials, fragments or unrelated parameters. Report clipboard success and failure in each locale.

## Acceptance and verification

Check ordering, visibility, running sessions and duplicate IDs with component tests. Run both pointer modes against an isolated daemon in WebKit. A copied link must reopen the intended session. Recent must not mutate another workspace or expose unavailable actions. No open questions.
