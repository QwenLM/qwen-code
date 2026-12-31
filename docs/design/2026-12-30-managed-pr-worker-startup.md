# Managed PR worker startup

[English](2026-12-30-managed-pr-worker-startup.md) | [简体中文](2026-12-30-managed-pr-worker-startup.zh-CN.md)

## Problem and decision

A fresh GitHub worker loaded the HTTP PR routes and PR watch observation graphs before its first Git probe because of two static imports in `managed-workspace-github.ts`: `sanitizeGitHubPrErrorMessage` from `routes/workspace-github-prs.ts` and `isAllowedPrSelectorHost` from `server/pr-watch-gh-hosts.ts`. Token-backed `preview` and `listVerified` use neither graph. In particular, `pr-watch-gh-hosts.ts` only imported `normalizeWatchHost` from the 3,600-line `pr-watch-observation.ts` module, which pulls thousands of unrelated modules.

An earlier revision of this PR deferred both imports with dynamic `await import()`. That reduced worker startup, but moved Vite's cold module transform into tests that exercise redaction and local-gh host selection, pushing five tests past the default 15s ceiling and making `scrubError` asynchronous.

Instead, the pure error-message sanitizer moves to `server/github-pr-error-message.ts` and the one-line `normalizeWatchHost` moves to `server/pr-watch-host.ts` (`pr-watch-observation.ts` re-exports it). `pr-watch-gh-hosts.ts` imports `normalizeWatchHost` from the small leaf, and `workspace-github-prs.ts` re-exports `sanitizeGitHubPrErrorMessage` so existing route imports are unchanged. `managed-workspace-github.ts` statically imports the lightweight helpers and keeps `scrubError` synchronous.

## Constraints and validation

Keep the same host checks and error redaction, including list, files and batch refresh errors. Regression tests across the preview, list, files, refresh and resolve suites fail if HTTP routes or `pr-watch-observation` are loaded statically or dynamically; redaction tests cover token, workspace, binary and absolute-path scrubbing on list, files and batch errors. Do not change authorization, identity probes, queries, pagination, CI, deadlines or caching. Run focused suites at the default 15s ceiling and compare cold reads and manual refreshes against the base bundle with identical synthetic gh latency. Accept only if median latency falls for both endpoints with unchanged results and process counts.

## Verification status

Verified: 398/398 focused tests pass at the default 15s ceiling across the 12 relevant files (including discussion, sanitizer, host-selection and observation suites), with no per-test timeout overrides. Static dependency closure of the GitHub worker chunk shrank from 546 files (~10.44 MB) to 30 files (~1.05 MB). Loopback HTTP A/B against base `4d23c38715` (base n=16, head n=3 measured at `9994304c`, synthetic 800 ms gh): preview cold 1597/1773 → 1116/1202 ms, preview refresh 1591/1777 → 1122/1155 ms, list cold 1588/1750 → 1125/1160 ms, list refresh 1588/1714 → 1121/1159 ms (median/nearest-rank max); main-worker time to first Git probe 575–585 → 110–114 ms, with unchanged results and Worker/Git/gh process counts. Root `npm run build` and `npm run typecheck` were run locally: root build fails in Harness usage-type test errors and root typecheck reports stale or missing declarations outside `serve`; CI on the PR's clean tree is authoritative. Not measured here: public GitHub network latency, concurrent load or UI rendering time.
