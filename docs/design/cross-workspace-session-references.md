# Cross-workspace session references

[English](cross-workspace-session-references.md) | [简体中文](cross-workspace-session-references.zh-CN.md)

## Scope

The [on-demand reader](session-reference-on-demand.md) accepts a UUID from
another project on the same daemon. Web Shell's desktop `@` picker and touch
Add menu previously filtered just 20 recent sessions in the receiving workspace.
Users should be able to find a session without knowing its UUID. Manual title
resolution, terminal behavior, drag interactions and sidebar search stay unchanged.

## Finding a reference

- The daemon advertises cross-workspace references per eligible local workspace.
  Older daemons and single-workspace composers keep the local catalog path.
- The picker uses the SDK search stream in a references-only mode. An empty
  query returns recent candidates. Typing searches active session titles and
  UUIDs across catalog pages, with up to 20 matches per workspace. Skip
  transcript scanning and cancel superseded searches.
- The first requested workspace is the receiver. Collect active session IDs
  before filtering by title or limiting results, so a differently named local
  session with the same ID takes precedence. Omit ambiguous foreign results.
- Label results by workspace and short ID. Show the receiving workspace first,
  then alternate among the other workspaces up to 50 results in total.
  Selecting an item inserts the existing `@session:<uuid>` tag. Searching
  grants no read access.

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

Find an older session from another workspace by title and by partial ID on
desktop and touch. Verify its workspace label and the submitted UUID. Check
that a transcript-only match stays out of the picker, an untrusted workspace
is excluded and an older daemon still offers local results.

Send a foreign UUID and a foreign title separately. Only the UUID should
authorize a read. Check local precedence, duplicate foreign IDs, paging, source
replacement and cancellation. Check that the first model request has no
transcript and the next turn cannot reuse the grant.
