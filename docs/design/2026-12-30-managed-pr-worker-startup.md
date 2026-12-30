# Managed PR worker startup

[English](2026-12-30-managed-pr-worker-startup.md) | [简体中文](2026-12-30-managed-pr-worker-startup.zh-CN.md)

## Problem and decision

A fresh GitHub worker loaded the HTTP PR routes and PR watch observation graphs before its first Git probe because of two static imports in `managed-workspace-github.ts`: `sanitizeGitHubPrErrorMessage` from `routes/workspace-github-prs.ts` and `isAllowedPrSelectorHost` from `server/pr-watch-gh-hosts.ts`. Token-backed `preview` and `listVerified` use neither graph. In particular, `pr-watch-gh-hosts.ts` only imported `normalizeWatchHost` from the 3,600-line `pr-watch-observation.ts` module, which pulls thousands of unrelated modules.

An earlier revision of this PR deferred both imports with dynamic `await import()`. That reduced worker startup, but moved Vite's cold module transform into tests that exercise redaction and local-gh host selection, pushing five tests past the default 15s ceiling and making `scrubError` asynchronous.

Instead, the pure error-message sanitizer moves to `server/github-pr-error-message.ts` and the one-line `normalizeWatchHost` moves to `server/pr-watch-host.ts` (`pr-watch-observation.ts` re-exports it). `pr-watch-gh-hosts.ts` imports `normalizeWatchHost` from the small leaf, and `workspace-github-prs.ts` re-exports `sanitizeGitHubPrErrorMessage` so existing route imports are unchanged. `managed-workspace-github.ts` statically imports the lightweight helpers and keeps `scrubError` synchronous.

## Constraints and validation

Keep the same host checks and error redaction, including list, files and batch refresh errors. Regression tests across the preview, list, files, refresh and resolve suites fail if HTTP routes or `pr-watch-observation` are loaded statically or dynamically; redaction tests cover token, workspace, binary and absolute-path scrubbing on list, files and batch errors. Do not change authorization, identity probes, queries, pagination, CI, deadlines or caching. Run focused suites at the default 15s ceiling and compare cold reads and manual refreshes against the base bundle with identical synthetic gh latency. Accept only if median latency falls for both endpoints with unchanged results and process counts.

## Verification status

Verified: 370/370 focused tests pass at the default 15s ceiling (including the sanitizer, host-selection and observation suites), with no per-test timeout overrides. Static dependency closure of the GitHub worker chunk shrank from 546 files (~10.44 MB) to 30 files (~1.05 MB). Root `npm run build` and `npm run typecheck` were run locally: root build fails in Harness usage-type test errors and root typecheck reports stale or missing declarations outside `serve`; CI on the PR's clean tree is authoritative. Not measured here: public GitHub network latency, concurrent load or UI rendering time.
