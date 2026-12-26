# Channel event results

[English](channel-event-results.md) | [简体中文](channel-event-results.zh-CN.md)

## Problem and scope

Activity logs mix routine skips with delivery and polling problems. Users can narrow by workspace, channel and type but must interpret raw reasons. Change only `ChannelEventsPage`, its styles, `channelEvents.*` messages and dedicated tests. No changes to the daemon, Hub, Manager or pairing.

## Decisions

Filter individual events, not final task states. Keep the existing query and channel choices. Apply the result selector to each loaded window (at most 200 events); a read budget can truncate even smaller windows. Keep the truncation notice even with no matches and distinguish that state from an empty journal.

- All retains unfamiliar outcomes and neutral cancellations or retirements.
- Failed includes failed or ambiguous writes, degradation, repository poll failures, cursor data loss and dead letters. Both watch recovery reasons override degradation and count as successful.
- Filtered covers skips and suppressions, not failures. A skipped `github_api_error` is an API problem, not policy.
- Pending covers running, posting and pending replies. Successful includes acceptance, posting completed, delivery and OK polls. Acceptance does not imply delivery.

Keep raw markers. Give neutral, localized next steps only for recognized reasons, and advise checking the destination before retrying an ambiguous write. Never inspect message bodies for hints.

## Acceptance

Unit tests cover classification and unknowns. Desktop and phone browser tests exercise filtering, recovery, guidance and truncated empty results. Verify sender ID copying, session navigation and existing filters still work. No open questions.
