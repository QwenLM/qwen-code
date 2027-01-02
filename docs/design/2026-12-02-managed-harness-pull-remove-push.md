# Managed Harness Pull: Remove Push and Unify on Pull (P6)

[English](2026-12-02-managed-harness-pull-remove-push.md) | [简体中文](2026-12-02-managed-harness-pull-remove-push.zh-CN.md)

Status: proposed design, 2026-12-02. This is phase P6 of the pull-scheduling proposal in #18514. It follows [Managed Harness Pull: Zero-Push Launch (P5)](2026-11-30-managed-harness-pull-zero-push-launch.md), which established pull-only operation across the control plane and reference Kubernetes chart. P6 deletes all Push-side scheduling, the static Harness pool, standalone single-Harness direct HTTP mode, transitional rollout switches, and—in its final slice—the private Harness TCP listener for pull-mode Harnesses. Slices P6.1 through P6.3 land together on the control plane, distribution, local launchers, and test suites; slice P6.4 (listener-less Harness pull execution) is the follow-up slice.

## 1. Problem and current state

After P5 (`main` at `e421c3e80a3`), the reference Kubernetes deployment already runs with zero Push members and routes every Session operation over outbound Harness polls and the holder channel. However, the codebase still carries three distinct Harness control-plane paths and their transitional guards:

1. **Static Push pool (`qwen.managed-agent.harness.pool.enabled=true` with non-empty `instances`).** `HarnessConfiguration` constructs a `HarnessDiscovery` snapshot of up to 256 static URLs and mTLS `SSLContext` (`HarnessTls`). `HarnessPoolConnector` polls each member every 5 seconds, runs `reapDepartedPlacements` (`findExpiredSuspensions`), falls back from Pull to Push after `CLAIM_FALLBACK_MILLIS` (30 s), checks `placesNew` liveness before recording first-placement demand, assigns and takes over placements directly (`assign`, `takeover`, `assignForLifecycle`, `takeoverForLifecycle`, `quiesce`), serves round-robin `memberSideQuery`, `packagePreparationMember`, and `drainInstance`.
2. **Transitional rollout switches.** Pull-only mode requires setting four separate switches together (`qwen.managed-agent.harness.pool.enabled=true` with empty `instances`, `qwen.managed-agent.harness-pull.enabled=true`, `qwen.managed-agent.harness-pull.first-placement.enabled=true`, and `qwen.managed-agent.event-ingest.enabled=true`). `HarnessWorkPoll` still handles P1.1 non-holder-channel pollers (`findClaimCandidates`) and `pullEnabled=false` drain-only responses.
3. **Standalone single-Harness direct HTTP mode (`qwen.managed-agent.harness.pool.enabled=false`).** `HarnessConfiguration` still wires `QwenHostedHarnessConnector` directly against `qwen.managed-agent.harness.base-url` (default `http://127.0.0.1:4170`), with `adoptGeneration` and direct Java-to-Harness HTTP/SSE calls. Local development (`scripts/managed-agent-dev.js`), single-machine packaging (`managed-local-serve.ts`, `ManagedLocalConfiguration`), systemd (`distribution/systemd/`, `qwen-managed-agent-bootstrap.mjs`, `qwen-managed-agent-upgrade.mjs`, `ManagedAgentPreflight`), E2E (`scripts/run-managed-agent-server-e2e.ts`), and ~30 `Hosted*IT` / `Hosted*Gate` fixtures still boot through `harness.base-url`.
4. **Private Harness loopback listener.** Even in pull-only mode, `qwen serve --profile hosted-harness` still binds a loopback TCP port (`127.0.0.1:4170` / `4172`), because `hosted-harness-work-poll.ts` sends local `fetch` requests to `selfUrl()`, and the Kubernetes chart probes `http://127.0.0.1:<port>/health`.

Keeping these three paths duplicates routing, configuration, preflight, security checks, and test fixtures, and forces every new control-plane feature to reason about Push vs. Pull vs. standalone combinations.

## 2. Goals and non-goals

### Goals

- **One Harness architecture:** Whenever `qwen.managed-agent.harness.enabled=true`, the control plane runs Pull-only with the holder channel, first-placement claims, and event ingest.
- **Delete Push pool infrastructure:** Remove `HarnessDiscovery`, `HarnessTls`, `HarnessPool` / `HarnessInstance` configuration, member refresh polling, the member-based departed-placement reaper (`reapDepartedPlacements` and `findExpiredSuspensions`), the 30-second fallback (`CLAIM_FALLBACK_MILLIS`), `placesNew`, Push `assign` / `takeover` / `assignForLifecycle` / `takeoverForLifecycle` / `quiesce`, `memberSideQuery`, `drainInstance`, and non-holder-channel work-poll claims (`findClaimCandidates`).
- **Delete standalone direct-HTTP mode and transitional switches:** Remove `qwen.managed-agent.harness.base-url`, `qwen.managed-agent.harness.pool.*`, `qwen.managed-agent.harness-pull.enabled`, `qwen.managed-agent.harness-pull.first-placement.enabled`, and `qwen.managed-agent.event-ingest.enabled`. Consolidate the capacity wait bound under `qwen.managed-agent.harness.claim-deadline` (env `QWEN_MANAGED_AGENT_HARNESS_CLAIM_DEADLINE`, default `120s`).
- **Migrate all callers onto Pull:** Update `managed-local-serve.ts` / `ManagedLocalConfiguration` / `application-managed-local.yml`, `scripts/managed-agent-dev.js`, `distribution/systemd/` + bootstrap/upgrade/preflight, `deploy/kubernetes/chart/`, `scripts/run-managed-agent-server-e2e.ts`, configuration reference docs, and the `Hosted*IT` / `Hosted*Gate` suites.
- **Preserve schema compatibility:** Keep `V1__managed_schema.sql` intact so existing pull-only schemas remain compatible without recreating databases.
- **Follow-up listener removal (P6.4):** Define the clean boundary for removing the loopback TCP listener from pull-mode `qwen serve --profile hosted-harness` and switching the chart probes and drain path.

### Non-goals

- **Changing linked package preparation semantics.** Linked package preparation over object storage (`LinkedPackagePreparation` and `managed-package-preparation-link/1`, added in #18930) is preserved as the sole package preparation path under unified Pull, using `qwen.managed-agent.harness.claim-deadline` as its unclaimed deadline; Push member fallback (`packagePreparationMember`) is removed. Without configured object storage or the `managed-package-preparation-link/1` capability, `supportsPackagePreparation()` answers `false` and `preparePackage` / `inspectPackage` / `previewPackage` fail closed with `503 package_preparation_unavailable`.
- **Independently scheduled Harness Pods and per-instance poller identity (mTLS).** Remains a separate milestone; all pollers stay within the shared Harness token trust boundary.
- **Removing `HostedHarnessClient` from `sdk-java` or the `QwenHostedHarnessConnector` leaf translator.** `HarnessPoolConnector` still constructs one `HostedHarnessClient` per holder over `HarnessRequestChannel` and wraps it in a `QwenHostedHarnessConnector` leaf to reuse the full protocol serialization and recovery logic.
- **Removing `SourceStream` / `consumeStream` from `HarnessCoordinator` unit-test hooks.** `HarnessPoolConnector` never streams (`stream()` and `observeStream()` throw `UnsupportedOperationException`), and `HarnessCoordinator` always requests event ingest when `harness.supportsEventIngest()` is true and always hands off to the pull holder (`pullHolderBoot`) without reading any `event-ingest.enabled` flag. Retaining the mockable `SourceStream` hook on `HarnessConnector` preserves 50+ existing `HarnessCoordinatorTest` state-machine tests without unrelated churn; full removal of `SourceStream` can follow when those unit tests are migrated to ingest fixtures.
- **Implementing P6.4 in this branch.** Removing the Harness loopback TCP listener (`hosted-harness-work-poll.ts` in-process Express dispatch, listener-less `--profile hosted-harness`, SIGTERM ownership drain, and chart probe changes) is tracked as slice P6.4.

## 3. Design decisions

| Decision                                      | Choice                                                                                                                                                                                                                            | Rationale                                                                                                                                                                                       |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Single mode                                   | `qwen.managed-agent.harness.enabled=true` always creates the pull-only `HarnessPoolConnector` wrapped in `SdkHarnessBoundary`                                                                                                     | Eliminates all Push-vs-Pull and single-vs-pool branches across startup, routing, preflight, and deployments                                                                                     |
| Removed configuration keys                    | Delete `harness.base-url`, `harness.pool.*`, `harness-pull.enabled`, `harness-pull.first-placement.enabled`, `event-ingest.enabled`                                                                                               | No Push or non-ingest path exists anymore; keeping dead switches invites misconfiguration                                                                                                       |
| Capacity deadline key                         | Move `claim-deadline` to `qwen.managed-agent.harness.claim-deadline` (`QWEN_MANAGED_AGENT_HARNESS_CLAIM_DEADLINE`, default `120s`)                                                                                                | Pull capacity timeout is still operationally required for cluster autoscaling and fast-timeout tests; grouping under `harness.*` removes the single-key `harness-pull` group                    |
| Work-route & gauge gating                     | Gate `HarnessWorkController` and `HarnessWorkPoll` on `qwen.managed-agent.session-store.enabled=true`; gate `HarnessClaimDemandGauges` on `qwen.managed-agent.harness.enabled=true`                                               | Matches `ManagedSessionStoreController` (allows surface-registry gates with `harness.enabled=false` while rejecting polls without a configured Harness token); gauges follow Harness enablement |
| Poller admission                              | `HarnessWorkPoll` requires `work-pull/1`, `harness-pool-owner/1`, `harness-instance-lifecycle/1`, `holder-channel/1`, `event-ingest/1`, `first-placement/1`, and a valid capabilities JSON object on every poll                   | No P1.1 non-holder-channel poller or non-first-placement poller remains; every claim is pull-held (`is_harness_pull_held=1`) and lifecycle-capable                                              |
| Leaf connector (`QwenHostedHarnessConnector`) | Drop `baseUrl` validation, `createClient()` direct HTTP creation, `sslContext`, and `adoptGeneration`; keep `configureHolder(instanceId, client, skills)` for channel leaves and `clientFilesProfile(session)` for profile checks | Reuses battle-tested request building and recovery state mapping without direct-HTTP dead code                                                                                                  |
| Channel cleanup                               | Replace the 5 s member-discovery refresh loop with a lightweight 5 s cleanup timer that prunes stale `holderPollers` and idle `channels` with no unreleased ownership                                                             | Keeps channel lifecycle bounded without `HarnessDiscovery`, `members`, or `reapDepartedPlacements`                                                                                              |
| `attachedSessions()`                          | Iterate active `channels` (matching current placement and epoch) instead of deleted `members`                                                                                                                                     | Preserves `OwnerSubscriptions` and attachment diagnostics under Pull                                                                                                                            |
| Schema (`V1__managed_schema.sql`)             | Keep schema unchanged (`is_harness_pull_held`, `harness_placement_state`, demand/reservation columns stay)                                                                                                                        | `QUIESCING` is still written by `JournalWriterLifecycle` during clean release; keeping columns preserves rollback compatibility with earlier Pull-only builds                                   |
| Credentials file (`harness.env`)              | Allow `QWEN_HOSTED_HARNESS_INSTANCE_ID` and `QWEN_MANAGED_HARNESS_WORK_URL` in `STRICT_HARNESS_KEYS` (with URL bracket validation for `WORK_URL`)                                                                                 | Systemd units share `harness.env` between the Harness process and Java's `harness.credentials-file` parser                                                                                      |
| Local & systemd readiness                     | Add `harnessContract` to `application-managed-local.yml` readiness group; `ManagedAgentPreflight` validates token, digest, enabled Session Store, and binding key without dialing a Harness URL                                   | Local and systemd startups wait for real Harness contract negotiation without any Java-to-Harness probe                                                                                         |

## 4. Control-plane changes (P6.1 and P6.3)

### Configuration and startup

- `ManagedAgentSettings.Harness` and `ManagedAgentProperties.Harness`:
  - Remove `pool` (`HarnessPool`, `HarnessInstance`) and `baseUrl`.
  - Add `claimDeadline` (`Duration`, default `120s`, bound to `qwen.managed-agent.harness.claim-deadline` / `QWEN_MANAGED_AGENT_HARNESS_CLAIM_DEADLINE`).
  - Add `QWEN_HOSTED_HARNESS_INSTANCE_ID` and `QWEN_MANAGED_HARNESS_WORK_URL` to `STRICT_HARNESS_KEYS` in `ManagedAgentProperties`.
- `application.yml` and `configuration-descriptions.json`:
  - Remove `event-ingest`, `harness-pull`, `harness.base-url`, and `harness.pool.*`.
  - Add `qwen.managed-agent.harness.claim-deadline`.
  - Regenerate `docs/users/managed-agent-configuration-reference.md` and `.zh-CN.md`.
- `HarnessConfiguration`:
  - Remove `HarnessDiscovery`, `workPull`, `firstPlacement`, `eventIngest`, and the single-Harness `QwenHostedHarnessConnector` branch.
  - When `qwen.managed-agent.harness.enabled=true`, validate transport via `BrokerSecurity.checkHarnessTransport`, create `HarnessPoolConnector` wired with `HarnessRequestStore`, and return `new SdkHarnessBoundary(pooled)`.
  - `ClaimDemandGauges` activates on `@ConditionalOnProperty(prefix = "qwen.managed-agent.harness", name = "enabled", havingValue = "true")`.
- `BrokerSecurity`:
  - `checkHarnessTransport` checks only that an enabled Harness has an enabled Session Store and a non-blank `session-store.binding-key`; remove `harness.base-url` plaintext checks and `pool.instances` checks.
- `ManagedLocalConfiguration`:
  - Remove `requireLoopbackUrl(properties.getHarness().getBaseUrl())`; keep loopback checks on `server.address`, `internal-server.address`, and `session-store.base-url`.

### Placement store and work poll

- `HarnessPlacementStore` and `JdbcHarnessPlacementStore`:
  - Delete `findExpiredSuspensions`, `assign`, `assignForLifecycle`, `takeover`, `takeoverForLifecycle`, `quiesce`, and `findClaimCandidates`.
  - Simplify `claim(tenant, session, expected, instance, boot)` (always reserves and sets `is_harness_pull_held = 1`).
  - Simplify `findClaimCandidates(int limit)` (replacing `findFirstPlacementCandidates(limit, lifecycle)`): always admits unplaced active Sessions, released/lapsed active Sessions, and Sessions pending `CLOSING` / `ARCHIVING` / `DELETING` while their operation's claim is live.
- `HarnessWorkPoll`:
  - Gate bean on `qwen.managed-agent.session-store.enabled=true`.
  - Remove `pullEnabled` and `ingestEnabled` constructor parameters and `harness_work_pull_disabled` branch.
  - Require `REQUIRED_FEATURES` including `work-pull/1`, `harness-pool-owner/1`, `harness-instance-lifecycle/1`, `holder-channel/1`, `event-ingest/1`, and `first-placement/1`, plus a valid capabilities JSON object within `MAX_CAPABILITIES_BYTES`. Refuse non-conforming pollers with `403 harness_work_poller_refused`.
  - Call `harness.recordHolderPoller(instanceId, bootId, capabilities)` (no `placesNew` argument).
  - Always query `placements.findClaimCandidates(MAX_SLOTS)` and claim with `placements.claim(...)` / `placements.claimForLifecycle(...)`.

### Connector and coordinator

- Delete `HarnessDiscovery.java`, `HarnessTls.java`, and `HarnessNegotiation.java`.
- `HarnessConnector`:
  - Remove `drainInstance`, `pullOnly()`, and the `placesNew` parameter of `recordHolderPoller`.
  - Keep `awaitsContract()`, `unclaimedDemandAgeMillis()`, `acceptsWorkPullClaims()`, `acceptsWorkPullReoffers()`, `claimLoad()`, `onClaimDemand()`, `requestAnswered()`, `pullHolderBoot()`, `pushEvents()`.
- `HarnessPoolConnector`:
  - Remove `discovery`, `clients`, `tls`, `members`, `accepting`, `next`, `REAPER_BATCH_SIZE`, `REAPER_DEFER_CODES`, `CLAIM_FALLBACK_MILLIS`, `workPullEnabled`, `holderChannelClaims`, `firstPlacement`, `pullOnly`, `connect()`, `validateEndpoint()`, `refresh()` member loop, `reapDepartedPlacements()`, `placesNew()`, `memberSideQuery()`, `packagePreparationMember()`, `drainInstance()`.
  - `select()` checks live pull holder -> returns channel; otherwise if `mayAcquire`, records demand, notifies `demandListener`, awaits claim on virtual threads or synchronous HTTP callers marked with `HarnessClaimWait.awaiting(...)`, and throws `HarnessClaimWait` if unclaimed; if `!mayAcquire`, returns `null`.
  - `closeSession(OperationRecord)` contacts only a live holder (`select(..., false)`), returning `null` when none exists.
  - `rename` contacts only a live holder and is skipped when none exists or its first attachment is not finished.
  - `prepareSideQuery` always uses `holderSideQuery`; `supportsSideQueries` checks `feature(SIDE_QUERY)`.
  - `supportsClientFiles(SessionRecord)` checks `feature(CLIENT_FILES) && sessionProfiles.clientFilesProfile(session)`; `clientFilesOperation` acquires only on `"register"`.
  - `supportsPackagePreparation()` checks `linkedPreparation != null && feature(PACKAGE_PREPARATION_LINK)`; `preparePackage`, `inspectPackage`, and `previewPackage` delegate to `LinkedPackagePreparation` (wired by `HarnessConfiguration` when `ToolPublicationObjectStore` is present, bounded by `qwen.managed-agent.harness.claim-deadline`) and otherwise fail closed with `503 package_preparation_unavailable`.
  - `attachedSessions()` collects attachments across `channels` whose placement matches the current placement and epoch.
  - `stream()` and `observeStream()` throw `UnsupportedOperationException("Hosted Harness event streaming is unavailable in pull mode")`.
  - Background cleanup timer prunes expired `holderPollers` and idle `channels` without unreleased ownership.
- Synchronous HTTP callers (`ManagedAutomationService`, `ManagedMcpManagementService`, `ManagedChannelService`, `ManagedPrWatchService`, `ManagedExtensionManagementService`, `SessionRecoveryService.recheckCleanup`):
  - Wrap claim-acquiring Harness calls in `HarnessClaimWait.awaiting(...)` and map unclaimed `HarnessClaimWait` exceptions to their existing transient/unavailable service contracts.
- `QwenHostedHarnessConnector`:
  - Remove `baseUrl` validation, `sslContext`, `createClient()` direct HTTP builder, and `adoptGeneration()`.
  - Replace `configurePool(Endpoint, HostedHarnessClient, SSLContext, ManagedSessionSkills)` with `configureHolder(String instanceId, HostedHarnessClient negotiated, ManagedSessionSkills skills)`.
- `HarnessCoordinator`:
  - Remove `@Value("${qwen.managed-agent.event-ingest.enabled:false}") private boolean eventIngestEnabled`.
  - Read `claimDeadline` from `properties.getHarness().getClaimDeadline()`.
  - Fresh admission always submits with `ingestTurn` when `harness.supportsEventIngest()` is true.
  - If `pullHolderBoot(...)` is null at hand-off sites while `harness.supportsEventIngest()` is true (the holder's lease lapsed mid-drive), throw `409 harness_placement_released` to retry via the claim gate rather than falling through to `stream()`.

## 5. Distribution, local launchers, chart, and tests (P6.2)

- **Kubernetes chart (`deploy/kubernetes/`):**
  - Remove `SPRING_APPLICATION_JSON` (`harness.pool.enabled`), `QWEN_MANAGED_AGENT_HARNESS_PULL_ENABLED`, `QWEN_MANAGED_AGENT_HARNESS_PULL_FIRST_PLACEMENT_ENABLED`, and `QWEN_MANAGED_AGENT_EVENT_INGEST_ENABLED` from `deployment.yaml`.
  - Update `chart.test.mjs`, `deploy/kubernetes/README.md`, and `README.zh-CN.md`.
- **`managed-local` (`packages/cli/src/serve/managed-local-serve.ts`, `application-managed-local.yml`):**
  - Drop `QWEN_MANAGED_AGENT_HARNESS_BASE_URL` from `managedLocalJavaEnvironment`.
  - Pass `QWEN_HOSTED_HARNESS_INSTANCE_ID: 'managed-local'` and `QWEN_MANAGED_HARNESS_WORK_URL: javaUrl` to the Harness child process.
  - Include `harnessContract` in `application-managed-local.yml` readiness group (`readinessState,db,harnessContract`).
- **Local dev launcher (`scripts/managed-agent-dev.js`):**
  - Drop `QWEN_MANAGED_AGENT_HARNESS_BASE_URL` from `renderSpringEnv` / `renderSpringPs1Env`.
  - Generate a per-launch `sessionStoreBindingKey` and export `QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY`.
  - Pass `QWEN_HOSTED_HARNESS_INSTANCE_ID: 'dev-harness'` and `QWEN_MANAGED_HARNESS_WORK_URL: javaUrl` to the Harness child process.
- **Systemd distribution & preflight (`distribution/systemd/`, `distribution/bin/`, `preflight/`):**
  - `server.env.example` and `qwen-managed-agent-bootstrap.mjs`: drop `QWEN_MANAGED_AGENT_HARNESS_BASE_URL`, add `QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY` (generated by bootstrap).
  - `harness.env.example` and `qwen-managed-agent-bootstrap.mjs`: add `QWEN_HOSTED_HARNESS_INSTANCE_ID=harness` and `QWEN_MANAGED_HARNESS_WORK_URL=http://127.0.0.1:8080`.
  - `ManagedAgentPreflight`: `harnessCheck` validates credentials file, token, capability digest, enabled Session Store, and binding key without opening HTTP calls to any Harness URL; remove `harnessOrigin` / `harnessUrlVerdict` / `compatibilityCheck` / `HarnessNegotiation` direct probes.
  - `ResolvedConfiguration` & `qwen-managed-agent-upgrade.mjs`: drop `harnessBaseUrl` / `harnessOrigin` validation and direct Harness URL probing; start/restart the Harness unit and rely on `qwen-managed-agent-server --check` + control-plane health (`harnessContract`).
- **E2E & verification suites:**
  - Delete Push-only integration tests: `HostedHarnessPoolMySqlIT` (static Push pool) and `HostedEventStreamLivenessIT` (Java-to-Harness private SSE keepalive watchdog). Update `scripts/tests/hosted-process-ci.test.js` class list and fork budget.
  - Remove Push/mixed-pool cases from `HostedPublicWorkspaceIT`, `HarnessPoolConnectorTest`, `HarnessWorkPollTest`, `HarnessPlacementStoreTest`, `HarnessConfigurationTest`, `BrokerSecurityTest`, and `QwenHostedHarnessConnectorTest`.
  - Migrate `HostedProcessCrashIT` + `HostedProcessCrashFixtureMain` to Pull + event-ingest only (removing the `STREAM` delivery arm).
  - Migrate all remaining `Hosted*IT` / `Hosted*Gate` fixtures and `scripts/run-managed-agent-server-e2e.ts` to Pull: drop `harness.base-url`, supply `session-store.binding-key`, pass `QWEN_HOSTED_HARNESS_INSTANCE_ID` + `QWEN_MANAGED_HARNESS_WORK_URL` to each Harness process, wait for `!harness.awaitsContract()` before feature-gated requests, and route `HostedAutomationFaultGatesIT` / `HostedShellLifecycleRecoveryIT` faults through a work-poll/reply relay.
  - Update `HostedGateTestSupport.attachmentsOf` / `attachment` to inspect channel leaves inside `HarnessPoolConnector`.

## 6. Follow-up slice: listener-less Harness pull mode (P6.4)

Designed and implemented in [Managed Harness Pull: Listener-less Pull Execution and SIGTERM Drain (P6.4)](2026-12-03-managed-harness-pull-listenerless.md) (stacked on [#19031](https://github.com/QwenLM/qwen-code/pull/19031)):

1. Replace the local loopback `fetch(selfUrl() + ...)` calls in `packages/cli/src/serve/hosted-harness-work-poll.ts` with an in-process Express dispatch adapter so a pull-mode Harness executes `/capabilities`, `/session/:id/load`, channel requests, and linked package preparations without binding a TCP socket.
2. Run `--profile hosted-harness` strictly listener-less whenever `QWEN_MANAGED_HARNESS_WORK_URL` is set (failing closed on `--port` / `--hostname` / TLS flags) and wire `SIGTERM` directly to graceful ownership drain (`HostedHarnessInstance.beginDrain()` + bounded drain wait before stopping poll and package preparation).
3. Update `deploy/kubernetes/chart/templates/deployment-harness.yaml`, `distribution/systemd/qwen-hosted-harness.service`, local launchers, and pull-mode integration fixtures to drop `--hostname` / `--port` and switch Harness probes onto the atomic health status file (`hosted-harness-health.json`).

## 7. Failure, security, and race semantics

- **Unconfigured binding key:** Startup refuses `harness.enabled=true` without `session-store.enabled=true` and a non-blank `session-store.binding-key`, preserving writer/claim/client-files HMAC isolation.
- **Unready startup window:** Until a compatible Harness polls and negotiates the contract, `harnessContract` health stays `DOWN` and `awaitsContract()` is true; feature checks answer false until negotiation completes.
- **Contract homogeneity:** The first valid poller sets the server instance's contract; any later poller with a differing contract receives no claims and logs a warning.
- **Stale/non-holder pollers:** Any poller omitting `holder-channel/1`, `event-ingest/1`, `first-placement/1`, or its capabilities JSON document is rejected with `403 harness_work_poller_refused`.
- **Package preparation:** Runs exclusively through `LinkedPackagePreparation` (signed object-storage links delivered via unaddressed work-poll items to pollers advertising `managed-package-preparation-link/1`, bounded by `qwen.managed-agent.harness.claim-deadline`), failing closed with `503 package_preparation_unavailable` when object storage is disabled, the capability is absent, or no poller claims the job in time.
- **Lapsed holder mid-drive:** If a holder's lease lapses between `attach` and Turn hand-off, `HarnessCoordinator` fails the attempt with `409 harness_placement_released` (pool wait) and retries via claim wait rather than opening a private stream.

## 8. Validation plan and acceptance criteria

### Validation plan

- **Java unit & H2 tests + Checkstyle + SpotBugs:** Run focused tests across `HarnessConfigurationTest`, `HarnessPoolConnectorTest`, `HarnessWorkPollTest`, `HarnessPlacementStoreTest`, `HarnessRequestChannelTest`, `HarnessClaimDemandGaugesTest`, `HarnessCoordinatorEventIngestTest`, `HarnessCoordinatorPullHeldTest`, `HarnessCoordinatorTest`, `QwenHostedHarnessConnectorTest`, `BrokerSecurityTest`, `ManagedAgentPreflightTest`, `ResolvedConfigurationTest`, `ServerEnvironmentTest`, `SurfaceRegistryGateTest`, `SurfaceRegistryGateNegativeTest`, `ManagedAgentApiContractTest`, plus Checkstyle.
- **MySQL 8.4 integration (focused locally within budget, full suite in CI):** `HarnessPlacementMySqlIT`, `HarnessRequestStoreMySqlIT`, `HarnessEventIngestMySqlIT`, and focused `HostedPublicWorkspaceIT` / migrated `Hosted*IT` cases against disposable MySQL 8.4.
- **TypeScript / CLI / Chart / Script tests:**
  - `npm run build && npm run typecheck`
  - `packages/cli`: `managed-local-serve.test.ts` and affected serve tests
  - `deploy/kubernetes/chart.test.mjs`
  - `scripts/tests/`: `generate-managed-agent-configuration-reference.test.mjs`, `hosted-process-ci.test.js`, `managed-agent-dev.test.js`, `managed-agent-server-e2e.test.js`, `managed-agent-upgrade.test.mjs`, `package-managed-agent-reference.test.mjs`
  - Regenerate and verify `docs/users/managed-agent-configuration-reference.md` and `.zh-CN.md`.

### Acceptance criteria

- Zero references remain in production control-plane code to `HarnessDiscovery`, `HarnessTls`, `harness.pool.*`, `harness.base-url`, `harness-pull.enabled`, `harness-pull.first-placement.enabled`, `event-ingest.enabled`, `CLAIM_FALLBACK_MILLIS`, `placesNew`, `reapDepartedPlacements`, `findExpiredSuspensions`, or Push `assign` / `takeover` / `quiesce`.
- Starting `ManagedAgentServerApplication` with `qwen.managed-agent.harness.enabled=true` requires only the Harness credentials, enabled Session Store, and binding key, and runs Pull-only with `qwen.managed-agent.harness.claim-deadline` (default `120s`).
- `deploy/kubernetes/chart`, `managed-local`, `scripts/managed-agent-dev.js`, `distribution/systemd/` (with bootstrap/upgrade/preflight), `scripts/run-managed-agent-server-e2e.ts`, and all remaining `Hosted*IT` / `Hosted*Gate` tests operate on unified Pull.
- Configuration reference docs (EN + ZH), surface registry gates, OpenAPI contract tests, and script meta-tests are all synchronized and passing; full CI Hosted/MySQL tiers verify every migrated IT class.

## 9. Risks and open questions

1. **Extension package preparation requires object storage.** Without Push members, `preparePackage` / `inspectPackage` / `previewPackage` run only via `LinkedPackagePreparation`, so deployments (including systemd hosts with `extensions.enabled=true`) must enable `qwen.managed-agent.object-storage.enabled` with direct Harness egress to the bucket endpoint, or package preparation reports unsupported and returns `503 package_preparation_unavailable`.
2. **Existing systemd/dev hosts upgrading across P6.** Hosts still setting `QWEN_MANAGED_AGENT_HARNESS_BASE_URL` without `QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY` or `QWEN_MANAGED_HARNESS_WORK_URL` must run updated bootstrap/config before startup succeeds; preflight reports the missing binding key explicitly.
3. **Full `Hosted*IT` CI runtime.** Migrating ~30 integration test classes onto Pull adds initial poller contract negotiation per Spring boot; CI `hosted-harness-mysql` measurements will confirm whether the shared fork budget needs adjustment.
4. **P6.4 listener removal.** Until P6.4 lands, pull-mode Harness processes still bind a local loopback port for internal self-dispatch and liveness probes, though Java never dials it.
