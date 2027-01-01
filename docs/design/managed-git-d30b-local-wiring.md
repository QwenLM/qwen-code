# D30b-1: Supervised local Git command wiring

[English](managed-git-d30b-local-wiring.md) | [简体中文](managed-git-d30b-local-wiring.zh-CN.md)

## Boundary

D30b-1 wires the Spring beans, local checkout provider factory, service-level
admission and configuration documentation on top of D30a
(`WorkspaceGitCapabilities`), D28 (`WorkspaceGitMutations`), and D29
(`LocalGitSupervisor`, `WorkspaceGitWitness`, `WorkspaceGitLocalRunner`). It has
no dependency on Clone-specific classes, options, scheduled jobs, or network
relays. Without a separate job handler bean, Clone operations return
`409 workspace_git_unsupported`. No new routes, OpenAPI schemas, database
migrations or global write switches are added.

## Wiring and admission

`ManagedWorkspaceGitConfiguration` registers one `WorkspaceGitService`
implementing both `WorkspaceGitCapabilities` and `WorkspaceGitCommands`, and
keeps checkout stop verification null-safe and isolated from `cloneJob()`
journal entries. `ManagedLocalGitConfiguration` binds the selected
`local-process` factory (`LocalRuntimeProviderFactory`) via
`RuntimeProviderRegistry`.

Checkout commands require:

- Linux `local-process` with a Broker `cgroup-root` and a separate
  `git-cgroup-root` delegated exclusively to Git supervision. Both paths must
  be canonical, absolute and disjoint. Missing Git delegation or overlapping
  roots disable checkout commands and hints. The Broker keeps its own root.
- A whole-filesystem read-only
  `private-rootfs` (containing a non-symlink `/checkout` mountpoint), verified
  workspace recovery, `session` isolation, an exclusive creation root separate
  from the image, and no physical worker pool, companion, local import, extra
  mounts or SSH.
- Exact `git-index-context` (complete binding digest), `git-index-physical`
  (lowercase SHA-256 hex of the physical key), `git-index-actor`, and a unique,
  comma-separated `git-index-operations` allowlist containing `preview` (plus
  `refs` for any reference write; `switchBranch` only when explicitly opted in
  at workspace scope as described in
  [D76](managed-git-d76-switch-wiring.md), never `clone`).
- One shared `WorkspaceGitWitness` backing both runner and journal stop
  verification, refusing any self-verifying runner (`runner == verifier`), plus
  worker v1 capability proof for each enabled family.

Configuration, hints and checkout commands use the intersection of runner
operations and `WorkspaceGitCapabilities.ALLOWED_OPERATIONS`. Each workspace
gets an immutable hint snapshot, never an authorization token. The actor,
directory, binding digest and physical identity must still match at execution.
Discovery uses the default directory (`.` for eligible created workspaces).
A grant for a subdirectory such as `src` applies to direct requests there
and contributes no hints to the root summary.

The server reuses `WorkspaceGitLocalRunner.REF_WRITES` and `requireCapabilities`
so admission and execution share the same rules. The runner checks current and
legacy identities for both the checkout and `.git`. On pre-dispatch rejection,
the orchestrator calls `cancel` before requesting `notDispatched` evidence;
`proof` only observes the witness.

Discovery calls degrade transient failures to empty hints; direct command calls
recheck authorization and mount revision under the fence and preserve retryable
broker/transient refusals (`workspace_busy`, transient I/O 503) instead of
misclassifying them as unsupported or revoked. Session linked worktrees stay
disabled because the private LOCAL provider cannot isolate them.

## Extension seams for a separate Clone layer

To keep the Spring bean graph cycle-free and avoid duplicating isolation or
journal wiring, D30b-1 exposes three stable extension points consumed by the
follow-up **D30b-2** Clone assembly slice (branch `feat/managed-git-d30b-2`):

- `LocalRuntimeProviderFactory.requireGitIsolation(ManagedAgentSettings)`:
  package-private local-runtime isolation guard that returns the dedicated Git
  cgroup root for local factories to pass to the supervisor.
- `ManagedWorkspaceGitConfiguration.JobStopVerifier`: optional `@FunctionalInterface`
  wired into `WorkspaceGitJournal` exclusively for `entry.cloneJob()` rows
  (absent returns `false`; never falls back to checkout `StopVerifier`).
- `ManagedWorkspaceGitConfiguration.JobCommands`: optional `@FunctionalInterface`
  wired into `WorkspaceGitService` exclusively for `clone*` operations (absent
  returns `409 workspace_git_unsupported`; presence never enables checkout);
  D30b-2 supplies both this bean and `JobStopVerifier`.

## Verification

Verify `ManagedLocalGitConfigurationTest`, `ManagedWorkspaceGitConfigurationTest`,
`WorkspaceGitProjectionTest`, `ManagedWorkspaceGitControllerTest`,
`WorkspaceGitLocalRunnerTest`, `WorkspaceGitMutationsTest`,
`ModuleArchitectureTest`, `SurfaceRegistryGateTest`, `ClassSizeRatchetTest`,
`StarterHostTest`, both Checkstyle gates, SpotBugs, configuration reference
generation after Java compilation, and Linux real-isolation end-to-end
acceptance in the D36 window. On Linux, run a Git probe alongside a managed
Runtime for another workspace and verify their units reside under the two
configured roots. Check that Git cleanup leaves the Runtime running.
