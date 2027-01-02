# Node capability declarations

[English](node-declarations.md) | [简体中文](node-declarations.zh-CN.md)

## Problem and scope

Resource summaries do not explain which operations a node declares. A declaration is neither availability nor workspace or session authorization. Leave execution badges, status resolution, versions, recovery, permissions and protocols unchanged.

## Design

Below each node's resources in `LocalWorkersPage.tsx` and `compute-nodes/RemoteComputeNodesCard.tsx`, reuse `compute-nodes/NodeCapabilities.tsx` with the existing row state, `node.online` and `node.capabilities`. Use the shared collapsed disclosure and local six-language copy. Hide revoked rows' disclosures. Label snapshots that are not connected (`node.online` is false) or whose row state is unknown as last reports to avoid implying live support; a snapshot with nothing reported shows not reported without that label; a draining node stays current only while it is still connected, and the authorization note covers its unavailable state. The remote card's row state has no unknown state. The compact fleet-only rendering inside the same card is out of scope. A row retained after a failed refresh keeps the row's existing freshness semantics; this disclosure adds no separate staleness signal.

Match `files/1`, `files/list-dir/1`, `workspace/files/1`, `workspace/git/1`, `fg-shell/1` and `terminal/1` exactly. With at least one match, show declared or not declared once per item in that order. Otherwise show not reported: missing, invalid or unknown-only data cannot establish negatives. The client normalizes missing or invalid values to an empty array before rendering. Never echo unknown values or request data on toggle.

## Acceptance

Exercise the shared disclosure through the Local Workers fixtures, including refresh, revocation, duplicates and malformed data, and the Remote Compute Nodes states (online, draining, disconnected, revoked). Check keyboard and touch toggles, focus, narrow wrapping, light and dark themes and unchanged request counts in Chromium. No open questions.
