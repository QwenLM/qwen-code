# Inbox PR review daemon

[English](inbox-pr-daemon.md) | [简体中文](inbox-pr-daemon.zh-CN.md)

## Activation and ownership

Only operator scopes can enable `serve.eventInbox.githubPrTasks`. Accept `review` only, with a `github.com/owner/repo` mapping. Skip hosted harness, disabled channels and execution sandbox. Read `github-pr-operator.json` in the global Qwen directory as a private owner-only regular file. Never take credentials from a repository.

## Flow and acceptance

Mount signed raw `POST /channels/github/webhooks/pull_request` before generic webhooks and JSON parsing. Reject boot when the configured review model is absent from the operator flash catalog. Apply pre-auth mutation limiting to both cold and warm webhook gates. Reconcile via `gh pr view` on delivery, before dispatch and every 60 seconds for queued/running PRs and `blocked`/`guard` rows; transient check failures retry with bounded backoff, and a `blocked`/`guard` row returns to queued when a 60-second poll still reads open at the same head, while a closed or merged PR cancels it permanently and is never revived. The scheduler owns `github-pr-tasks.json`; Docker meters `github-pr-usage/`. Only a checked report for an owned session, current trusted generation and still-open matching head may create `github-pr-reports/<sessionId>.json` exclusively at mode `0600`. Drain stops polling, aborts reads and waits for workers. Test with temporary homes, signed local requests, mocked upstream and private Docker. No publication, query/settings API, SDK or UI.
