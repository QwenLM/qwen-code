# Web Shell: draft a side task before creating it

[English](web-shell-side-task-draft.md) | [简体中文](web-shell-side-task-draft.zh-CN.md)

## Problem and scope

Opening a manual side task currently allocates a daemon session on mount, even if dismissed, and snapshots the parent too early. Change only manual creation. Keep prompted `/btw side` and question details eager, history attached by ID, and the catalog, status, references and daemon protocol unchanged.

## Design

- `App.tsx` focuses a parent-local draft tab on repeated opens. `ArtifactPanel` carries its transient state in memory, not in serialized tabs. `SideTaskPanel` explains that the first send inherits the parent context and shares its working directory.
- Use `ChatEditor` with a separate draft scope. Model and approval choices are local until a child connects. Do not upload attachments to the parent. A rejected create leaves the editor intact; concurrent submissions share one allocation.
- Bind the child ID before delivery. Pass the submission once to the connected child’s `ChatPane` so command policy, media, naming, admission and explicit retry use the normal pane path. Never turn a manual submission into a replayable `initialPrompt`. A failed delivery must not cause another allocation or automatic retry.

## Risks and acceptance

Exercise duplicate opens, close without sending (zero requests), parent switches during creation, text and attachments across create failure, child-only settings, failed admission and explicit retry. Check desktop and narrow layouts and existing eager paths in Chromium. A reload cannot recover a transient handoff; an ambiguous create response remains subject to the existing daemon contract. No open protocol questions.
