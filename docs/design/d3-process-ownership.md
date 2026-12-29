# Legacy daemon process ownership (D3)

[English](d3-process-ownership.md) | [简体中文](d3-process-ownership.zh-CN.md)

## Gap and scope

Aggregate child RSS and task probes cannot establish ownership: an ACP worker can be shared, persisted task PIDs can be recycled and per-task tree scans overlap. Show only observed Legacy ACP and `run_shell_command` roots in Daemon Status diagnostics. No control, new endpoint, Managed host changes, task list or worktree dependency.

## Data flow and limits

- Core Shell execution captures the session Config, agent context and optional call ID at launch. On Linux pin the child via procfs at spawn, release on exit, and read only status for up to 32 roots per worker. No command, environment, transcript, process table or descendant scan. Missing identity means omission; missing RSS is not zero. Other platforms retain ACP only.
- CLI maps Config identity to live ACP session IDs. Extend the existing `workspaceResource` sample. ACP bridge validates bounded fields against live public channel membership, excludes managed channels and expires observations after 30 seconds. The worker PID comes from its channel; worker memory is never allocated to sessions.
- Serve adds optional `full.processOwnership` alongside all visible sessions, excluding internal workspaces and conflicting PIDs. SDK mirrors it. Web Shell diagnostics shows timestamped samples, observed count and per-root RSS; snapshots are not live totals. No health or summary expansion.

## Acceptance and open questions

Verify real child exit and PID identity, missing metrics, shared and private channels, stale samples, duplicate PIDs, field allowlisting and old reports. Check isolated CLI and Web Shell, including managed-host boundary. Short jobs may fall between samples. Non-Linux tool identity and descendant coverage remain out of scope.
