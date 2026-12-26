# Batch local placement hints for Managed Session lists

[English](managed-session-list-placement.md) | [简体中文](managed-session-list-placement.zh-CN.md)

## Problem and scope

On `fdbef8eb6408`, a synthetic page of 20 local Shell Sessions in distinct created Workspaces executed 176 H2 prepared statements (32 for 2). Close, delete and terminal each read storage kind and SSH registration. Terminal also read the creation receipt and binding history: 160 executions in total. The existing query budget fixture does not wire the embedded Broker.

## Design

Only the WebShell list asks the embedded local Broker for page-local hints after authorization. Group storage kinds, creation receipts and binding history by tenant and page keys. Reuse receipt and binding validation, configured mounts and filesystem checks. Compare READY binding IDs in Java and share the close and terminal capability predicates with the scalar path, so list and detail cannot drift. A broken record must not promote an older binding. Keep the original path for nonlocal placements and other callers. Do not cache across requests, infer process liveness or change admission, grants, operation state, pagination, projection, provisioning or monitoring.

## Risks and acceptance

MySQL streams binding history. H2 reads at most 100 bindings per result across the page, continuing by unique binding ID. Longer histories can require additional executions; SQL count is not a latency guarantee. Remote placements retain their own checks. Compare 2 and default 20 rows on isolated H2 and MySQL 8.4 with terminal enabled: equal statement counts, at most 40, matching detail metadata, correct terminal isolation and no access for another actor. Run the focused list and capability tests, architecture and size gates and both Checkstyle configurations.
