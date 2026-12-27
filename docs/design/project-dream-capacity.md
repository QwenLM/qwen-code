# Project Dream capacity scheduling

[English](project-dream-capacity.md) | [简体中文](project-dream-capacity.zh-CN.md)

## Problem and scope

A long session can fill the project index before the usual five other sessions accumulate. The [compaction planner](2026-12-19-dream-compaction-priority-reporting.md) used to rank those files only after scheduling. This change adds an early opportunity for Project Dream. Manual Dream, User Dream, archiving and general failure backoff are outside its scope.

## Scheduling

Keep the existing opt-out, migration, memory pressure, same-session, cooldown (24 hours by default), scan throttle (10 minutes) and consolidation lock. Prefer the ordinary run when enough sessions exist. Otherwise use the project index scan and its actual budget. A writable body over 1,200 characters or a writable topic omitted from the index qualifies. With no such candidates, a project with at least 120 writable topics qualifies for duplicate review. This starting threshold matches the private library size signal but is independent of User Dream. Exclude pinned and archived paths.

Use the existing priority order and at most 12 paths. For count alone select the newest writable topics. Give the agent just those topics as incremental inputs, even with an empty session delta. The list guides the agent, which may also inspect related duplicates. The existing turn budget and write protections still apply. This adds a throttled library scan to below-threshold checks.

## Progress and retries

Record a digest of the batch in owner-scoped project metadata under the consolidation lock before calling the planner. The digest covers paths and content hashes in stable order. Recheck that no other Dream has advanced the scheduling state during the scan. Identical work gets one early attempt, including after a failure or process restart. Cancellation releases the claim. A regular incremental run only marks priority targets it actually included. Ordinary and manual runs remain available. A successful capacity run observes the same cooldown without moving the normal transcript watermark or committing a baseline for unseen files. General retry timing remains separate (#15169).

If the parent session denies both editing and writing files outright, automatic Project Dream skips the run without consuming any work. An unfinished capacity claim also stores up to 12 digests of path and content pairs. A changed batch that still includes an unchanged input waits for the existing capacity interval from the start of that attempt. A disjoint batch and ordinary transcript processing remain eligible. Completion drops the per-input digests, and cancellation restores the prior claim.

## Acceptance

With one session, exercise oversized, omitted and count-only inputs. Verify that the planner sees a bounded list, protected files stay out, unchanged attempts stop, edits can qualify again after cooldown, and ordinary sessions remain available for the next regular Dream. A scan error should leave the session gate in force.
