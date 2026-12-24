# Overnight macOS CI on main

[English](2026-12-21-overnight-platform-ci.md) | [简体中文](2026-12-21-overnight-platform-ci.zh-CN.md)

## Policy and schedule

[#15783](https://github.com/QwenLM/qwen-code/issues/15783) replaces repeated routine platform validation with nightly snapshots of `main`. Preserve immediate Linux validation on eligible PRs, qualifying Managed Agent approvals, and pushes, including E2E's independent runs per main push SHA. The full Managed Agent approval tier is Linux-only: it still runs the full Linux suite, including the separate Linux integration jobs. Keep its check name and approved-head reuse scoped to the same PR and approval tier; the result is not evidence of cross-platform validation. The Java reusable workflow still defaults to all platforms at full depth, including for its release caller and manual or scheduled runs. Windows follows the same policy for Java and worktree smoke. Live Host's unsigned application packaging is macOS-specific; the existing build and assertions move intact, without adding a Linux substitute. Release workflows are unchanged. In particular, the path-filtered Live Host release dry run can still allocate macOS on a PR that changes Live Host itself or its release workflow; it validates the release pipeline, not general Live Host CI.

| Asia/Shanghai | Workflow                                | Native allocation at this slot |
| ------------- | --------------------------------------- | ------------------------------ |
| 00:00         | Desktop Checks (unchanged)              | Existing packaging matrix      |
| 00:29         | pnpm Worktree Smoke                     | 1 macOS, 1 Windows             |
| 01:43         | Qwen Live Host CI                       | 1 macOS                        |
| 02:23         | E2E Tests                               | 2 macOS shards                 |
| 03:17         | Qwen Code CI and tui-parity (unchanged) | Existing native jobs           |
| 03:47         | SDK Java (unchanged)                    | 1 macOS, 1 Windows             |
| 06:13         | Nightly Platform Health                 | Linux-only observer            |

Each newly scheduled native slot admits at most two Mac jobs per run. This staggers requests; it does not bound overlap between workflows if runners queue or a prior job runs long. Trigger types have independent concurrency groups, and the run's `head_sha` records exactly what it validated. For urgent validation, use Actions `workflow_dispatch` on the selected branch or tag (for a specific commit, select a ref pointing at it and verify the resulting SHA). No job sleeps for the window and no automatic backlog is replayed at night.

## Failure visibility and rollout checks

Completion events for Live Host and worktree smoke join the existing main CI reporter and resolver. A green Linux-only push cannot retire a failure naming a native job the push didn't run. The separate health workflow checks for each scheduled main run in the overnight window and fails visibly in Actions when no run exists or the API cannot be checked. A queued run is present, not a successful execution. The health workflow itself uses best-effort GitHub cron; no scheduled workflow can guarantee an alert during a scheduler-wide outage, so check for the health run itself during rollout.

After merge, observe seven consecutive Asia/Shanghai dates. For each lane, record scheduled versus actual run, exact SHA, job status and platform, completed test steps, runner-minutes, queue waits, failures and missing starts. Count execution and timing only for allocated jobs with the relevant timestamps; report skipped, unallocated, and missing runs separately. Verify a bad scheduled run files or updates the existing failure issue and that a later green only retires failures for jobs it actually ran. Check ordinary PRs, approval and main push runs for Linux coverage and no migrated macOS allocations, and confirm manual and release coverage from a selected ref. Do not attribute queue savings from a historical screenshot or close the tracking issue before the observation and hosted checks are complete.
