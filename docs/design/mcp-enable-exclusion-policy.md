# MCP enable exclusion policy

[English](mcp-enable-exclusion-policy.md) | [简体中文](mcp-enable-exclusion-policy.zh-CN.md)

## Problem

Enabling one MCP server must not admit another server or override operator
policy. A glob covers other workspaces, extension and runtime servers, and
servers added later; a snapshot of current names cannot preserve that coverage.
A flattened runtime set also loses source identity when System, CLI and User
exclusions use the same literal. Vetoing every other scope deadlocks an exact
name excluded in both writable scopes.

## Decision

All six enable paths share one settings policy. Only exact names without
`*` or `?` can be removed from User and trusted, active Workspace settings.
Matching globs, System and SystemDefaults exclusions block the action before
writes. No inventory expansion or exception syntax is introduced.

Persisted-configuration REST ownership stays unchanged: `/workspace` writes
User; `/workspaces/:workspace` writes the selected Workspace. An exact name in
the other writable scope permits progress. The first response identifies its
`remainingExclusions`, so the client can sequence User and Workspace requests.
A 409 preserves `mcp_excluded_by_pattern` and `patterns`, adding `exclusions`
with each policy's owning scope. `activation` still reports asynchronous runtime
application separately from durable configuration success.

In-session actions preflight the selected workspace's live Configs before
changing exclusions or extension preferences. Each live Config supplies its
own LoadedSettings. Changes propagate only through shared settings-file paths,
so a different workspace neither inherits the selected workspace's policy nor
loses its own same-name exclusion. A still-disabled Config is not rediscovered.
An explicitly selected extension owner survives a same-name User-server
shadow.

Runtime-only exclusions and separately retained startup
`--disable-mcp-server` patterns survive recomputation. Config unions startup
patterns into every exclusion-set replacement; the watcher includes them in its
comparison to avoid repeated reconciliation for unchanged CLI policy. Discovery
and success follow the final disabled-state check.

## Scope and constraints

User exclusions remain global. Workspace exclusions remain bound to their
resolved runtime and trust boundary. Untrusted or inactive workspace settings
do not apply; bare/safe sessions do not apply ambient settings. Allow lists,
approval gates, disable operations and matcher syntax retain their roles.
Changing a glob requires an explicit policy edit; changing a CLI exclusion
requires restarting without that flag. Settings writes remain scoped; this
change does not introduce a cross-file transaction.

## Validation and acceptance

- Deny-all and family globs remain unchanged, including when no sibling is
  currently visible.
- Identical System/User and CLI/User literals remain denied without a success
  message or discovery.
- Two scoped REST calls clear exact User and Workspace exclusions, each writing
  only its own scope and identifying any remaining exclusion.
- Ordinary exact-name enabling works; untrusted workspace policy does not veto
  it.
- Separate live workspaces retain their own policy and receive only shared-file
  changes.
- Startup exclusions survive settings replacements and watcher updates,
  including bare mode.
- Real-Config OpenTUI, REST, ACP and watcher regressions exercise these outcomes.
  Final verification status is recorded separately; this design is not a claim
  that every validation gate has completed.
