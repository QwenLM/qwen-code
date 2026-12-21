# Cross-workspace session references

[English](cross-workspace-session-references.md) | [简体中文](cross-workspace-session-references.zh-CN.md)

## Scope

The [on-demand reader](session-reference-on-demand.md) resolves references in
the receiving workspace. This prevents a local Web Shell user who already knows
a session UUID from referring to work in another project on the same daemon.
Keep the picker, search, drag interactions, title lookup and terminal behavior
unchanged.

## Resolution and reading

- In the CLI's ACP session, try the local session first. Only a user-supplied
  `@session:<uuid>` without a local match can trigger a daemon lookup. The
  existing interactive prompt and accepted mid-turn message rules apply.
- The ACP bridge checks the caller and active prompt. The daemon probes the
  specified UUID in other active, trusted local workspaces using each workspace's
  own storage and project checks. Require one eligible match. Internal, remote
  and managed environments are outside the scope.
- Bind the match to its runtime generation for the turn. The model still sees
  only the session ID in the reference block. On `read_session`, the daemon
  checks both workspaces and reads a bounded page from that generation. Losing
  trust or removing or replacing the source invalidates the reference. Never
  redirect a page read to another workspace.
- Reuse the existing permission, cancellation and expiry rules. An unavailable
  lookup leaves the prompt intact. No project directory access is granted.

## Verification

Send a foreign UUID and a foreign title separately. Only the UUID should
authorize a read. Check local precedence, duplicate foreign IDs, paging, source
replacement and cancellation. Check that the first model request has no
transcript and the next turn cannot reuse the grant.
