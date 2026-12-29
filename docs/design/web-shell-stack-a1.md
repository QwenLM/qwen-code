# Web Shell: single session dependency (A1)

[English](web-shell-stack-a1.md) | [简体中文](web-shell-stack-a1.zh-CN.md)

## Problem and scope

An explicit dependency identifies a session but loses its PR blockers. A creation SHA also survives a successful rebase. Neither a dependency nor this snapshot proves current Git ancestry. Keep PR ref and Git branch precedence. PR-level selection (A2), multiple upstream aggregation (A4) and daemon changes are out of scope.

## Decision

For one declared upstream in the same workspace, attach its sole delivery binding. Ignore review sources and review/verify roles; retain legacy bindings. Count before filtering by repository or state. Require a valid PR repository and agreement with every downstream delivery repository when present. Reject review-only downstream bindings. Before a downstream PR exists, the workspace is the only boundary: show blockers from the matched delivery without a sync action. Ambiguity may hide blockers but must not borrow another PR.

Dependency-only edges expose blockers, not branch freshness or retarget actions. For branch edges, retain the creation-relative signal but require a live ancestry check before rebasing. A PR on trunk needs no retarget.

## Acceptance

Exercise the pure lifecycle and sync queue with a failing delivery plus a review, multiple deliveries, missing siblings, invalid URLs, different repositories and a merged upstream with downstream on `main`. Only the unique eligible delivery contributes PR blockers. Verify a real branch match still offers sync and its prompt stops on included or unverifiable commits.
