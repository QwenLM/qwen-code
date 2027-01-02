# Show a new workspace session immediately

[English](sidebar-new-session.md) | [简体中文](sidebar-new-session.zh-CN.md)

## Problem

The Welcome chat shows the first prompt locally. The sidebar waits for the daemon catalog even after allocation.

## Design

In `App.tsx`, associate each Welcome submission with its original daemon workspace. Show a non-interactive title while creating. Replace it with a real row on allocation. Project the row into the sidebar without changing pagination or polling. Match by workspace and session ID, not title. Prefer authoritative catalog data and bound the lifetime of unconfirmed rows. Remove failed attempts. Keep drafts, standalone sessions and voice sessions unchanged.

## Acceptance

Delay creation and catalog responses separately. Check that the sidebar shows one matching row through both transitions, respects source filters and does not retain a failed placeholder. Measure first appearance relative to submission and allocation.
