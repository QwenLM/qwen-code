# Session PR Refresh: a Repository Derived from the Bindings

[English](2026-12-02-session-pr-refresh-fallback-repo.md) | [简体中文](2026-12-02-session-pr-refresh-fallback-repo.zh-CN.md)

Date: 2026-12-02
Status: Implemented

## Problem

The daemon's PR-state sweep (`refreshWorkspaceSessionPrStates` in
`packages/cli/src/serve/server/session-pr-refresh.ts`) resolves the repository
it queries from the workspace's own checkout: `fetchGitHubPullRequests` and
`fetchGitHubPullRequestIssues` run `gh` at `findGitRoot(workspaceCwd)`.

A workspace that is not a checkout — an operations or documentation directory
that holds plans and notes rather than source — resolves no usable GitHub
remote. `gh` answers `no git remotes found`, the sweep's result is a failure,
and it writes nothing. Every binding in that workspace stays frozen at the
state it had when it was bound: a merged PR keeps rendering `open` forever.
The failure is silent — no log line, no wire error — so the badge merely looks
stale and nothing names the cause.

The nearest ancestor repository makes this easier to miss than a plain
non-git directory: a home directory that happens to be a git repository with
no remotes satisfies `findGitRoot`, so the sweep spawns `gh` and only then
fails, once per workspace per tick.

## Current state

- The sweep runs every `QWEN_SESSION_PR_REFRESH_MINUTES` (default 5) over
  trusted workspaces, reads each session's PR sidecar, and rewrites `state`
  and the closing-issue snapshot.
- Its GitHub leg issues one slim `gh pr list --state all --limit 500`
  (`number,url,headRefName,state`) plus one aliased `gh api graphql` lookup for
  closing issues, both addressed to the repository the workspace resolves.
- `updateSessionPrStates` applies a fetched state only to a binding whose
  canonical URL matches, and `isForeign` keeps bindings of another repository
  out of the closing-issue lookup.
- `fetchGitHubPullRequestFiles` already accepts an explicit `repo`
  (`[HOST/]OWNER/REPO`) for a bound PR of another repository, gated by an argv
  shape check. The list and issues wrappers had no such parameter.
- The PR watch (`pr-watch-deps.ts`) already refuses URL-derived hosts outside
  an allowed set, and the PR resolve route (`workspace-github-prs.ts`) gates a
  URL-supplied host through `github.com`, `GH_HOST`, gh's configured hosts and
  the workspace's own remote.

## Goals

1. A workspace that resolves no repository refreshes its bindings instead of
   freezing them.
2. The repository addressed on that path is one `gh` may legitimately serve —
   never an arbitrary host named by stored text.
3. A healthy workspace is unchanged: same argv, same call count, same result
   shape.
4. Every failure that leaves a badge stale is either reported once or is a
   transient failure that the next tick retries.

## Non-goals

- Bindings of another repository in a workspace that **does** resolve a GitHub
  repository stay out of scope, under the existing `isForeign` rule. The
  trigger is "resolves no _GitHub_ repository", so a checkout whose only remote
  is a GitLab or Gitea remote does take the fallback path and does refresh its
  bindings — that case is in scope, not excluded by this bullet.
- No new result kind is added to the fetch unions, so no route's exhaustive
  switch moves. The Aone path is untouched.
- Two surfaces do change, and are stated here rather than claimed unchanged:
  the PR-files route (below), and the PR watch's listing feed — a derived
  listing reaches `recordListedPrStates` and `listedKeys` for workspaces that
  previously had neither, so a listed closed PR there leaves the reopen
  rotation exactly as it does in a checkout.
- The closing-issue snapshot of a port-bearing Enterprise host (below).

## Design

### Repository selector derived from the bindings

`pullRequestRepoSelector(url)` (`session-pr-url.ts`) returns
`host/owner/repo` for a PR-shaped URL, with a non-default port **kept**. It is
deliberately not the identity key: `pullRequestKey` drops the port because the
repository-identity comparisons (`samePullRequest`, the watch file key, the
sweep's `isForeign`) must treat `host:8443/o/r` and `host/o/r` as one
repository. The selector only ever addresses a query.
`canonicalSessionPrUrl` is **not** one of them: it keeps `URL.origin`, port
included, and it is the gate every snapshot write passes (see Constraints).

`bindingRepoWindow` collects the distinct selectors of the bindings that need
refresh (pending states and merged bindings without an issue snapshot), sorts
them, and keeps only those whose host passes the trust gate.

### Host trust gate

`isAllowedPrSelectorHost(host, cwd, env, options?)` (`pr-watch-gh-hosts.ts`)
allows `github.com`, the `GH_HOST` override, a host gh's own configuration
lists (`readGhConfiguredHosts(..., { keepPort: true })`), and — unless
`allowWorkspaceRemote: false` — the workspace's own remote host; everything
else is refused, fail-closed. It is shared by the resolve route, the PR-files
route, and the refresh sweep so they cannot drift.

Both the trust gate and every `gh` selector builder compare **endpoint** host
spellings (`canonicalGhRepoHost`): lowercased, default `:443` elided,
non-default port kept, and `www.` folded **only** for `www.github.com`.
Keeping `www.` distinct on enterprise hosts prevents an apex trust entry
(`ghe.corp.example` in `GH_HOST`, `hosts.yml`, or the workspace remote) from
authorising a `www.ghe.corp.example` binding or slug — and symmetrically
prevents a `www.` trust entry from authorising the apex. Because `gh api
--hostname` does not fold `www.`, allowing the apex to authorise the `www.`
host would present `GH_ENTERPRISE_TOKEN` to an endpoint no trust source names.
Identity comparisons (`pullRequestKey` / `selectorRepoKey`) still fold `www.`
and drop the port.

The sweep passes `allowWorkspaceRemote: false`. The route serves a live
request and keeps the remote as a trust source; the sweep acts on stored text
with no request in flight, and a checkout whose remote names a non-GitHub
host would otherwise have `gh` present its enterprise credential to that host
every tick. Such a workspace resolves no GitHub repository anyway, so its
remote contributes nothing the sweep can use.

This gate is mandatory, not an optimisation: `gh` sends the credential it
holds for whatever host a selector names, and an env-supplied
`GH_ENTERPRISE_TOKEN` travels to **any** host. A binding URL is stored text —
a wrong or hostile bind is enough — so without the gate every sweep would
present that credential to the host the URL names, from stored state, with no
live request in flight. The gate does not depend on the optional `prWatch`
seam: it applies whether or not any watch event is subscribed.

### Structural versus transient failure

Only a structural repository-resolution failure triggers the fallback:
`not_a_repo`, `repo_unresolved`, or a `failed` message matching the existing
`GH_REPO_UNRESOLVED_PATTERN` (exported as `isGhRepoUnresolvedMessage` so the
list and issues legs classify identically). A timeout, an HTTP 5xx, or a
`GH_HOST` mismatch keeps the last snapshot and retries the workspace's own
repository on the next tick — a transient failure must never redirect the
query.

### One repository per sweep, on a rotating window

The sweep addresses one selector per sweep, chosen by
`repoSweepStart % window.length`. It reports `fallbackRepoConsumed: 1` and the
timer advances that workspace's own offset, exactly as the Aone view window
does; the offset is pruned when the workspace leaves the registry. A fixed
prefix would starve every repository but the first.

### The two legs

- **Listing**: on a structural failure, retry once with
  `gh pr list --repo <selector>` (forwarding the sweep's `AbortSignal` and
  bailing on abort before recording outcomes). With an explicit repository the
  wrapper runs in `cwd` even when no git root exists, so a workspace outside
  any repository is served too.
- **Closing issues**: `gh api` takes no `--repo`, and its `{owner}`/`{repo}`
  placeholders only resolve from a checkout's remotes, so an explicit
  repository travels as literal `-f owner=… -f name=…` variables plus
  `--hostname` for an Enterprise host. `-f` rather than `-F`: a numeric
  repository name must stay a GraphQL `String!`. When the listing leg already
  named a repository, that selector is passed into the **first** issues call,
  so a workspace that resolves nothing does not pay a second doomed
  placeholder spawn every tick.

`gh api --hostname` rejects a port. A port-bearing selector therefore serves
the listing leg only. On the closing-issue leg such a slot is **skipped** and
counted as consumed, so the rotation moves past it instead of picking it every
sweep; and because no issue lookup addressed that repository, its merged
bindings are **not** converged — an empty snapshot is final, so it may only be
written for a repository whose issues this sweep actually looked up. Such a
window is not reported as unresolvable, because the listing still serves it.

### Convergence is scoped to the repository addressed

An empty issue snapshot retires a merged binding from the sweep and from the
window for good. Under the rotation it is therefore written only for the
repository the **closing-issue leg** addressed this sweep — never for another
repository whose turn has not come, and never for a port-bearing repository
whose issues cannot be looked up at all. Those bindings keep `issues`
undefined, so a later sweep still reaches them. The comparison uses the
**port-kept** selector, not the port-stripped identity key: `host/o/r` and
`host:8443/o/r` are one repository for identity but two endpoints for a query,
and the numbers sent to the issue leg are scoped the same way. The same holds
when the window was consulted but yielded nothing addressable at all — every host refused, or
every entry port-bearing: no lookup answered for any repository, so nothing is
converged. A merged binding that failed its named lookup is also kept pending
(`lookupAnswered` is required). On the fallback path, a merged binding carrying
the `issuesDropped` marker attests against `selectorRepoKey(issuesSelector)`
and the scoped numbers actually sent to that lookup rather than calling
`fetchAttributionRepoKeys(workspaceCwd)` (which returns `{}` outside a git
checkout and would veto retirement forever). A workspace that resolves its own
GitHub repository never consults the window and keeps the pre-existing
convergence and workspace-remote attestation rules unchanged.

### The PR-files route

`fetchGitHubPullRequestFiles` accepts an explicit repository without a
checkout, like its two siblings. That removes the old hard `not_a_repo`
refusal a non-checkout workspace gave before any spawn, so the route now
applies the host trust gate itself: a host-qualified `repo` query slug passes
`isAllowedPrSelectorHost` (with the workspace remote allowed — this is a live
request) before the helper is called, and is refused with the same
`invalid_pr_reference` 400 as the resolve route. A hostless `owner/repo` needs
no gate, since gh resolves it against github.com or `GH_HOST`; a malformed
slug is left to the argv gate so it keeps its own `invalid_repo` answer.

The host is compared in endpoint spelling (`ghRepoArgHost` →
`canonicalGhRepoHost`), so an explicit default port names the same endpoint as
the bare host instead of being refused, while an enterprise `www.` prefix stays
distinct from its apex. A slug the argv gate accepts but `new URL` rejects (an
invalid punycode label, a port above 65535) still names a host: the helper
returns the raw lowercased token so the gate compares it and refuses. Answering
`undefined` there would read as "hostless" and skip the gate, forwarding the
raw host to gh. The slug handed to the helper is canonicalised with the exact
same endpoint spelling (`canonicalGhRepoArg`), so gate and spawn cannot
diverge: gh builds its API base from the selector's host verbatim, so
`host:443` would reach `https://host:443/api/graphql` and GitHub answers 422.
A non-default port and an enterprise `www.` prefix survive both steps, since
each names a distinct endpoint.

### Diagnostics

Three conditions are reported, each with its own latch:

- `repoUnresolved` — the workspace resolves no repository and no binding URL
  names one gh may serve. Once per workspace, re-armed by a sweep that resolves
  one:
  `[serve] PR state refresh: <cwd> resolves no GitHub repository and no bound PR URL names one gh may serve; bound PR states stay at their last snapshot.`
- `fallbackRepoFailed` — the selector **and leg** whose fallback query did not
  succeed (renamed, deleted, unreachable, access revoked). Once per
  selector-and-leg, and only that same selector-and-leg's success re-arms it: a
  rotation that succeeds against a different repository says nothing about this
  one, and the other leg of the same repository is a separate fact — an
  issue-leg success must not make a failing listing re-loggable, nor claim the
  states are stale when the listing just refreshed them.
  Listing leg: `[serve] PR state refresh: <selector>, derived from <cwd>'s bindings, could not be queried; its bound PR states stay at their last snapshot.`
  Issue leg: `[serve] PR state refresh: the closing-issue snapshot for <selector>, derived from <cwd>'s bindings, could not be refreshed; its bound PRs keep their last issue snapshot.`
- `ignoredHosts` — hosts the trust gate refused while deriving the window.
  Reported even when another binding yielded a selector, because those
  bindings otherwise freeze with no query and no log line. Once per host set,
  re-armed when the set changes:
  `[serve] PR state refresh: <cwd> binds PRs on <hosts>, which gh is not configured to serve; those bindings get no query and stay at their last snapshot.`

Without these, a doomed selector is indistinguishable from a rate limit:
nothing written, nothing logged, rotation slot spent.

## Design decisions and rationale

- **Derive from the bindings, not from a new setting.** The bindings already
  name the repository, and the workspace that needs this has no checkout to
  consult. An operator-supplied setting would be one more thing to configure
  for a directory whose whole purpose is not to be a checkout.
- **Reuse the resolve route's host gate.** Two consumers of URL-derived hosts
  with two different trust rules is how one of them ends up leaking a
  credential. The watch's `allowedHosts` was not reused because it is an
  optional seam that exists only when watch events are subscribed.
- **Keep the port out of the identity key.** Changing `pullRequestKey` would
  split one repository in two across re-binds, the sidecar write gate and the
  watch file key. A separate selector spelling confines the port to the query.
- **One repository per sweep.** A multi-repo fan-out would collide in the
  sweep's number-keyed fetch map and multiply platform cost; rotation reaches
  every repository at the cost of one extra call per tick.

## Constraints

- `isSafeGhRepoArg` stays host-agnostic: it is the argv-shape gate (no leading
  `-`, no URL, no whitespace, a dotted or port-bearing host prefix), not the
  trust gate. Both gates apply wherever a selector can name a host: the sweep
  (remote dropped), the resolve route and the PR-files route (remote allowed).
- The fallback must not change the call shape of a healthy workspace: the
  issues wrapper is called with three arguments when no repository is named.
- `updateSessionPrStates`' canonical-URL guard is untouched, so another
  repository's same-numbered PR can never supply a state. Note that
  `canonicalSessionPrUrl` keeps `URL.origin`, **including a non-default port**:
  it is `pullRequestKey`, `samePullRequest` and the watch file key that drop
  the port. A port-bearing binding therefore only accepts an answer spelled
  with the same port.

## Risks and stated boundaries

- A workspace bound to several repositories refreshes one per tick, so a
  binding may wait ⌈n⌉ ticks for its repository's turn. The window is sorted
  and the offset advances only when a fallback ran, so no repository starves.
- A port-bearing Enterprise host refreshes `state` but not its closing-issue
  snapshot. Its merged bindings are **not** converged: the issue leg declines
  the slot, `issues` stays undefined, and those bindings remain in the rotation
  (see Convergence). The same holds when the window yields nothing addressable
  at all.
- The host gate reads gh's configuration from the workspace's effective
  environment. An unreadable or absent `hosts.yml` yields an empty configured
  set, never an empty allowed set: `github.com` and `GH_HOST` still apply.

## Validation

- `packages/cli`: `session-pr-refresh`, `pr-watch-gh-hosts`, `session-pr-url`,
  `workspace-github-prs` suites, plus the adjacent `pr-watch-observation`,
  `session-pr-backfill`, `aone-mrs`, `pr-watch-deps`, `process-env-guard` and
  `run-qwen-serve` suites. Cases pin: the fallback for each structural class;
  the transient negative arm; rotation across two repositories, its advance
  and its prune on workspace removal; the issues-only fallback; a single
  issues call when the listing already named the repository; a non-allowed
  host contributing no selector, both alone and beside an allowed one; a
  port-bearing selector serving the listing only, its slot skipped and counted
  on the issue leg, and its merged bindings never converged; convergence
  scoped to the repository the issue leg addressed; the files route refusing
  an unconfigured host-qualified slug while still serving a github.com one;
  all three diagnostics, their warn-once and their re-arm.
- `packages/core`: `github-prs`, `github-pr-issues`, `session-pr-service`
  suites. Cases pin the explicit-repository argv, the no-checkout path, the
  argv shape gate, `ghRepoArgHost`, and the shared structural classification.
- `tsc --build` in both packages (CI's own command, tests included), eslint and
  prettier on every changed file.

## Acceptance criteria

1. A non-checkout workspace's merged bindings become `merged` on the next
   sweep, and a second sweep writes nothing.
2. A binding on a host gh does not serve produces no `--repo` call and reports
   `repoUnresolved`.
3. A healthy workspace's calls are byte-identical to the pre-change ones.
4. Each diagnostic appears once per workspace and re-arms after a sweep that
   resolves the condition.

## Open questions

- Whether the closing-issue leg should serve a port-bearing Enterprise host
  through a mechanism other than `--hostname` is follow-up scope; today it
  declines, and the boundary is stated above.
