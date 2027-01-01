# Node capability declarations

[English](node-declarations.md) | [简体中文](node-declarations.zh-CN.md)

## Problem and scope

Resource summaries do not explain which operations a node declares. A declaration is neither availability nor workspace or session authorization. Leave execution badges, status resolution, versions, recovery, permissions and protocols unchanged.

## Design

Below each node's resources in `LocalWorkersPage.tsx` and `compute-nodes/RemoteComputeNodesCard.tsx`, reuse `compute-nodes/NodeCapabilities.tsx` with the existing row state and `node.capabilities`. Use the shared collapsed disclosure and local six-language copy. Hide revoked rows' disclosures. Label offline and other disconnected snapshots as last reports to avoid implying live support; a draining node is still connected, so its declarations stay current and the authorization note covers its unavailable state.

Match `files/1`, `files/list-dir/1`, `workspace/files/1`, `workspace/git/1`, `fg-shell/1` and `terminal/1` exactly. With at least one match, show declared or not declared once per item in that order. Otherwise show not reported: missing, invalid or unknown-only data cannot establish negatives. The client normalizes missing or invalid values to an empty array before rendering. Never echo unknown values or request data on toggle.

## Acceptance

Exercise both views with fixture requests, including refresh, revocation, duplicates and malformed data. Check keyboard and touch toggles, focus, narrow wrapping, light and dark themes and unchanged request counts in Chromium. No open questions.
