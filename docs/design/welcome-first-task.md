# First task on the Web Shell welcome page

[English](welcome-first-task.md) | [简体中文](welcome-first-task.zh-CN.md)

## Problem and scope

Hosts can supply generated suggestions. The default shell offers no task example. An empty workspace list cannot rule out archived or unregistered projects. Do not change panels, the sidebar, model setup or host suggestions.

## Decision

The CLI capabilities route reports optional `firstTaskAvailable` to the SDK only for a trusted local primary workspace in the default runtime with no other project and no `projects` entry. Check the directory entry, not its contents. Stop checking after evidence of use or an unexpected error. Include the signal in the cache key. This describes the current home, not an account. Resetting the home can reset the signal. An empty existing directory deliberately suppresses examples.

`App` limits examples to the standalone default welcome composer with tips enabled. `ChatEditor` hides them during input or blocked states. Reuse `WelcomeSuggestions` for two short localized actions in one row. Recheck the editor at selection and fill only an empty draft. Never submit or generate content. Leaving for a session retires the examples even if capabilities are stale.

## Acceptance and open questions

Verify the first and returning visits, cache invalidation, restricted hosts, draft protection and no automatic submission. Compare desktop, tablet and phone in WebKit. No open questions.
