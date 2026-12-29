# Sidebar family activity

[English](2026-12-17-sidebar-family-activity.md) | [简体中文](2026-12-17-sidebar-family-activity.zh-CN.md)

## Problem and scope

The sidebar nests children after paging individual sessions. A recent child can disappear under an old root or arrive without its parent. Change active sidebar lists only, not stored timestamps, overview, archive order or creation order.

## Design

For each eligible family take the maximum selected sort stamp over the parent and its descendants. Use the existing recency, update or last prompt semantics, not poll time. Respect workspace and filter boundaries; missing parents must not hide rows. Keep pinned priority, sibling stack order and existing display depth; pinned rows do not promote an unpinned ancestor. Views that apply their own row filtering beyond the server query, such as local search results, derive family time from their visible rows.

The sidebar opts in via the SDK. The daemon promotes ancestors before pagination and returns a derived group timestamp so even a boundary parent can show its rank. Keep the page size and individual identities. For older servers derive the same rank from loaded rows, mirroring the daemon’s cycle handling and family-height tie-breaking. The activity-date view requests the selected sort and source so server pagination matches its grouping; flat raw lists without family links retain their legacy creation-time fallback. Use the existing time slot; expansion does not change rank. Do not add a user setting.

## Acceptance

With an old parent, a middle peer and a recent child, the collapsed parent precedes the peer and shows the recent time. Expansion keeps both roots in place. Check a small page and its continuation for omissions and duplicates, plus archived children, grandchildren, cycles, ties, creation order and requests without opt-in.
