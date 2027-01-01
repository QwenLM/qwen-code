# Worker version visibility in Local Managed Agent

[English](worker-version-visibility.md) | [简体中文](worker-version-visibility.zh-CN.md)

Status: implemented in this PR.

## Problem

A Local Managed Agent deployment runs Workers in three shapes: the personal
Worker on the same machine, paired Workers on other machines, and durable
Runtime Workers that outlive a control-plane restart. None of them exposed their
version anywhere. When a capability was missing, the only way to tell whether a
Worker was behind the control plane, or speaking an older protocol, was to probe
behaviour. Durable Runtime Workers make this worse: they survive restarts, so a
running pool can silently keep executing an older build after an upgrade.

A second problem was misreading: the durable Worker diagnostics rendered a bare
`v1`/`v2` for the registration record format, which looks like a software
version.

## Goals

- Show the version of every Worker shape where an operator already looks: the
  CLI, the local-ops card, the worker management page, the remote node list, and
  the workspace target picker.
- Make "this Worker is older than the CLI that would run it" actionable, without
  a hover: a badge plus one inline sentence naming the target version and the
  action.
- Never invent a version. A placeholder (`unknown`, `dev`, `test`), a
  control/BiDi character, or an arbitrary token must not render as a version.

## Non-goals

- No auto-upgrade, no remote version negotiation, no gate that blocks execution
  on an outdated Worker.
- No change to the durable runtime record format; only its label changes.

## Design

### Where the version comes from

Each Worker shape reports its own version rather than having one inferred for it:

| Shape                           | Source                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Paired Worker                   | `clientVersion` + `protocolVersion` reported by the Worker CLI over the gateway handshake/heartbeat, stored by the gateway                  |
| Personal Worker on this machine | the running child reports its own version over the existing IPC channel; the server also reads the CLI package version it would launch next |
| Durable Runtime Worker          | not a software version: the record's `version` is a registration format (1 = plain process, 2 = Linux cgroup)                               |

The IPC report matters: assuming the child runs the version on disk would hide
the exact drift the restart hint exists to surface.

### The version a Worker is compared against

Resolution order, first hit wins:

1. the CLI package version read from the manifest next to the resolved CLI entry
   (the build that would run next),
2. the serving process's own version,
3. the Java runtime manifest's recorded version.

Step 1 first is what makes the restart hint expressible: after an upgrade the
disk moves ahead of the live child, and the difference is the signal. Falling
back to the runtime manifest keeps the comparison alive in decoupled or cached
runtime layouts, where it describes the runtime rather than the host CLI.

### Normalisation at each trust boundary

Three policies, deliberately different:

- **Worker/gateway ingress and host baseline: reject.** A version containing a
  control or BiDi character, exceeding the length cap, or equal to a placeholder
  is discarded. The value is a claim from another process.
- **Serving-side host baseline: strip, then bound.** The value describes a build
  we produced; trailing junk should not erase an otherwise good version.
- **UI: strip, then require a version-shaped token.** A truncated ANSI escape
  such as `0.35.1[31m` must not masquerade as a version.

UI display always goes through one formatter that strips leading `v`, rejects
placeholders, and returns `<bdi dir="ltr">`-wrapped text so a version never
reorders Arabic or Hebrew copy.

### Display rules

- Version text wraps (`[overflow-wrap:anywhere]`) instead of being truncated;
  `truncate` on an `inline-flex` badge does not produce an ellipsis and instead
  clips both ends, which hid the prefix.
- The upgrade badge is informational and always paired with an inline sentence,
  so touch and keyboard users get the target version and the action.
- A revoked node shows its version but never the upgrade badge: telling an
  operator to upgrade a revoked device is misleading.
- The durable record format renders as "record format v1" / "cgroup v2 format".

### CLI shape

Both status commands describe _the querying CLI_, not the Worker configuration:
`worker status` and `worker service status` report
`queryingCli: { clientVersion, protocolVersion }`. Neither command talks to a
running Worker, so attributing that version to the configured Worker would be
wrong exactly when it matters (an installed service pinned to an older build).

## Constraints

- The comparison is advisory; nothing blocks execution on a version mismatch.
- `qwen worker status` keeps its existing "not connected" plain-text path.
- No new REST surface; the version rides on existing status payloads.

## Risks

- A layout where neither a package manifest next to the CLI entry nor a runtime
  manifest exists leaves the baseline unknown, and the badge silently does not
  appear. Chosen over guessing.
- Adopting the on-disk version as the baseline means a freshly upgraded CLI
  marks every still-running Worker as outdated until it restarts. That is the
  intended meaning of the hint.
- Version strings are attacker-influenced on the gateway path; the sanitiser is
  therefore the security boundary, and it must use a stateless regex for
  validation (a `g`-flagged `.test()` would carry `lastIndex` across requests).

## Validation

- Unit tests pin: IPC ordering (a stale event still reports the version but does
  not move gateway state), placeholder/format-character rejection, package-name
  allowlist and symlink resolution, revoked nodes omitting the badge, six-locale
  parity, and the semver prerelease equality fix.
- Real Chromium renders the real components at 900px and 340px and measures the
  version element (`versionClipped=false`, `scrollOverflow=false`, no page-level
  horizontal overflow) with a long nightly version.
- The bundled CLI is exercised for both status commands, including a
  BiDi-hostile `CLI_VERSION` producing no BiDi bytes.

## Acceptance criteria

- Each of the five surfaces shows a normalised version for a normal Worker.
- An outdated active Worker shows badge plus inline action; a revoked one does
  not.
- A placeholder or malformed version renders nothing rather than a bogus label.
- The local Worker card shows the running version and asks for a restart when it
  differs from the on-disk version.

## Open questions

- Should the workspace target picker also show the outdated badge? It currently
  shows the version only, because it has no access to the baseline.
- Should the ops polling path cache the CLI manifest read (mtime-keyed) instead
  of reading it per request?
