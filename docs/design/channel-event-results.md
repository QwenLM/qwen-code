# Channel event results

[English](channel-event-results.md) | [简体中文](channel-event-results.zh-CN.md)

## Problem and scope

Activity logs mix routine skips with delivery and polling problems. Users can narrow by workspace, channel and type but must interpret raw reasons. Change only `ChannelEventsPage`, its styles, `channelEvents.*` messages and dedicated tests. No changes to the daemon, Hub, Manager or pairing.

## Decisions

Filter individual events, not final task states. A completed task's earlier `running` or `posting` rows remain in Pending and its earlier `accepted` rows remain in Successful because the loaded window carries no durable event lineage; labels describe each row's outcome. Keep the existing query and channel choices. Apply the result selector to each loaded window (at most 200 events); a read budget can truncate even smaller windows. Keep the truncation notice even with no matches, show a loaded-window message instead of the empty-journal state when a truncated window has no events, and retain these window messages when stale events remain after a refresh error. Do not show the loaded-window caption for a genuinely empty journal unless a result filter is active.

- All retains unfamiliar outcomes and neutral cancellations or retirements.
- Failed includes failed or ambiguous writes, degradation, repository poll failures, cursor data loss and exhausted dead-letter retirements. Retired bound events whose recorded cause is duplicate suppression, authorship, watch or role eligibility, or legacy watch cleanup count as Filtered. Watch recovery reasons only override a degraded outcome and count as successful.
- Filtered covers skips, suppressions, policy-rejected or ineligible retirements, and dead-letter retirements whose cause is expected suppression rather than exhaustion, not failures. A skipped `github_api_error` is an API problem, not policy.
- Pending covers running, posting and pending replies. Successful includes acceptance, posting completed, delivery and OK polls. Acceptance does not imply delivery.

Keep raw markers. Give neutral, localized next steps only for recognized reasons across base, GitHub, Aone and DWS channels, including group mention or pairing, sender policy and channel or group-member allowlists, group and direct-message policies, message routes, GitHub API, PR bindings, bound session roles or watches, dead-letter exhaustion, repository poll or cursor failures, local state errors, and low quota. Advise checking the destination before retrying an ambiguous write. Never inspect message bodies for hints. Wrap long outcomes and markers, truncate long sender IDs without squeezing out targets, keep channel badges clear of type badges on narrow panels, and preserve clickable target links in wider panels.

## Acceptance

Unit tests cover classification, guidance mappings, truncation states and unknowns. Desktop and phone browser tests exercise filtering, recovery, guidance, sender ID copying, session navigation and truncated empty results. Existing filters still work. No open questions.
