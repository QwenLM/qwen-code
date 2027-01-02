# Event Inbox: isolated PR review

[English](inbox-pr-docker.md) | [简体中文](inbox-pr-docker.zh-CN.md)

## Boundary

The Flash relay alone cannot isolate untrusted PR files. `packages/serve/src/inbox/github-pr-isolation.ts` leases a private ACP bridge per review (60 s initialization). Reject `verify-pr` and publication before fetching. The caller must authorize the origin, image, CLI bundle and Flash route and recheck freshness before accepting results.

## Execution

Pin the open PR's head and target (`baseRefName`, `baseRefOid`) via `gh pr view`. Before fetching, probe `GIT_NO_LAZY_FETCH` with a synthetic local partial clone and fail closed (naming the found git) when unsupported or unverifiable. Use `git ls-remote` to check the origin's protocol v2 `fetch` capabilities before any pack transfer. Require an explicit `filter` advertisement in the packet trace. Missing or unreadable capabilities stop the review. Atomically fetch both refs into a temporary bare repo at depths 32/128/512/2048 with a 1 MiB blob filter, checking both tips each time; reject any changed blob omitted by the filter, any reported blob larger than the filter limit, or a total exceeding the snapshot cap. Require a unique merge-base with no shallow boundary outside its ancestry; otherwise fail closed. Generate the 4 MiB-bounded diff from that `baseSha` to `headSha`. Check the report against those endpoints and changed lines, recheck the open PR, head and target before writing, and retain both target fields and `patchSha256` (computed over the exact bytes written to `review.diff`) in the private receipt. Reject binary-classified diffs. Materialize ordinary blobs only for paths touched by the diff, using batch blob reads, and write an injectively escaped tree listing to `/trusted/tree.txt`; decode each path with `ignoreBOM` so a leading BOM is escaped rather than stripped, keeping distinct names distinct and stopping a BOM-prefixed config name from masquerading as an excluded one. Exclude project and agent configuration paths (`.qwen`, `.claude`, `.agents`, `.env`, `AGENTS.md`, `QWEN.md`, `.mcp.json`) by their raw bytes. `github-pr-docker.ts` passes the daemon Docker client environment with all file-sourced keys removed and mounts the snapshot, trusted directory (diff and tree listing), CLI and short-path Unix socket read-only in a non-root, network-disabled container with temporary home. Expose only `read_file`, `grep_search` and `glob`; cap output at 4096 tokens and disable follow-ups. Only the host holds upstream credentials.

## Acceptance

`end_turn` is not evidence of success. The caller collects the report and must await host validation against the patch and pinned SHAs. Always dispose the lease; budget denial aborts the channel and surfaces the injected error after cleanup. Keep usage outside the temporary tree. Executor, report schema, storage and publication are out of scope.

Run the adjacent tests with local Git refs and `PR_DOCKER_TEST_IMAGE` set to the full `sha256:<64 hex>` image digest from `docker inspect --format '{{.Id}}'` (the container guard accepts only that digest form). With a trusted CLI bundle and mocked upstream, verify actual diff and source tool results, request limits, no trailing request, refusal and cleanup. This does not establish model quality.
