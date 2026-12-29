# S5.1 — Managed tenant contract coverage

[English](managed-tenant-contract-coverage.md) | [简体中文](managed-tenant-contract-coverage.zh-CN.md)

## Scope and evidence

Source inventory at `e5895bae4708` for [S5 continuous verification](2026-12-26-managed-multi-tenant-security.md). The examples below distinguish response checks from observations of stored state and dispatch. They are independent fixtures, not one end-to-end run. No tests were run for this inventory. It changes no behavior, gate or deployment qualification.

## CI selection at this snapshot

- [Managed Agent Gate](../../.github/workflows/managed-agent-gate.yml#L241-L255) delegates to SDK Java. The [tier rules](../../.github/scripts/managed-agent-gate-tier.sh#L34-L55) select `fast` for Java-covered PR events and allow a deduplicated `full` on qualifying approval against `main`. For server verification, [self-hosted](../../.github/workflows/sdk-java.yml#L406-L412) and [hosted](../../.github/workflows/sdk-java.yml#L571-L575) `fast` select only `ClassSizeRatchetTest` and `ManagedSurfaceCaptureTest`, not the contracts below.
- **J** — `full` Managed Agent [unit/H2 jobs](../../.github/workflows/sdk-java.yml#L1030-L1052). The [class selector](../../.github/scripts/managed-agent-gate-unit-shards.mjs#L86-L106) discovers all four J classes for the [two shards](../../.github/workflows/sdk-java.yml#L1314-L1321). **B** — `full` Runtime Broker suite via the `runtimebroker` patterns above, not the J shards. Default [Surefire](../../packages/managed-agent-server/verification/pom.xml#L227-L235) excludes `fault-gate`.
- **T** — [workspace CI](../../.github/workflows/ci.yml#L1744) uses the [Vitest main lane](../../.github/scripts/ci/run-unit-test-lanes.sh#L4-L15) for `serve` and `core`, outside Java tiers. Exact per-PR selection and actual execution results for all lanes are unconfirmed.

## Mainline contracts

### Identity, Workspace and Session

- **J · Identity.** [Issue13180SignedModeTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/Issue13180SignedModeTest.java#L75-L108) — `signedTrafficCreatesAndReadsBackWithinTheSignedTenant`: signed creation returns 202 and a nonempty ID; the same tenant reads 200 with that ID, another signed tenant gets 404. Real loopback HTTP and H2, test signing key, Harness off. Readback is not a dispatch check.
- **J · Visibility.** [ManagedStatusApiTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/ManagedStatusApiTest.java#L365-L434) — `unauthorizedAndCrossTenantWorkspacesFailClosedWith404` expects 404 for hidden, other-tenant and absent workspaces. `sessionsAndIncidentsQueryRespectOwnerOnlyRbacAndZeroLeakage` checks that the reader sees the shared session but not the owner-only or other-tenant session. Spring MockMvc and H2 with seeded roles and actor headers, not signed ingress.

### Resource authorization

- **J · Delivery.** [ManagedStatusApiTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/ManagedStatusApiTest.java#L437-L507) — `channelDeliveryRetryEnforcesRbacOwnerOnlyAndIdempotency` uses the same fixture. `READER` gets 403; cross-tenant and another owner's private delivery get 404. `OPERATOR` receives `planned` for a shared failure; replay returns the same `resentDeliveryId`. This checks the response, not external delivery or a database row count.
- **J · Message bytes.** [ManagedSessionStoreIntegrationTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/ManagedSessionStoreIntegrationTest.java#L626-L655) — `readsInlineResourcesInBatchOrderAndPreservesWriterScope`: MockMvc returns the requested ID order and first payload. Both H2 rows still have null `last_verified_at` after success. A different writer token gets 4xx, a foreign workspace 404. The SQL assertion precedes those refusals.

### Harness and connector

- **T · Resident.** [serve](../../packages/serve/src/hosted-harness-session.resident-scope.test.ts#L36-L101) — `checks %s before passive load at epoch %i`: simulated header or descriptor drift returns 409 without `clientId`. Sequence stays fixed, one journal remains open in the fixture's count and no local writer stop is recorded. Restoring scope permits reuse of the original client; no model call. Supertest with instrumented dependencies, not a remote Harness.
- **T · Cold.** [core](../../packages/core/src/managed-runtime/http-managed-session-store.settlement-recovery.test.ts#L352-L456) — `checks the cold genesis key before replay: %s`: matching identity recovers `m-1`; a tenant, workspace or session mismatch rejects after `GET restore` and one `GET transactions` page. Both paths preserve the `FakeSettlementStore` snapshot. This exercises the reader with simulated fetch, not Java persistence.
- **J · Connector.** [QwenHostedHarnessConnectorTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/harness/QwenHostedHarnessConnectorTest.java#L2112-L2140) — `pooledSessionRejectsMismatchedRegistration`: one-sided registration, different workspace IDs or a different binding tenant cause `IllegalStateException` and zero `loadSession` calls. Real connector with mocked stores and client; the interaction check is specific to that SDK method.

### Writer continuity

**J** — [ManagedSessionStoreIntegrationTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/ManagedSessionStoreIntegrationTest.java#L792-L978) — `fencesWritersAndReplaysExactTransactions`: after A seals, B restores generation 2 at revision 1. Generation 1 commits under either writer return 409; the test rereads the unchanged head and history after each. B's generation 2 commit advances to revision 2, preserves the first transaction and appends the expected bytes. MockMvc and H2, not a multi-process failover.

### Provider admission and drain

- **B · Admission.** [RuntimeBrokerStorageAdmissionTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/runtimebroker/RuntimeBrokerStorageAdmissionTest.java#L39-L69) — `preCreateBusyPreservesTheOriginalIdentityAcrossRetriesAndBrokerRestart`: repeated `workspace_busy` leaves `PROVISIONING`, generation and seed intact, no owner or handle and zero ensure calls. Once admitted, one ensure uses the original seed; the fixture still returns `workspace_migrating`, not a successful launch. JDBC/H2 and a test provisioner.
- **B · Drain.** [RuntimeExternalWorkspaceDrainTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/runtimebroker/RuntimeExternalWorkspaceDrainTest.java#L76-L93) — `lostMandatoryAckNeverStopsAndRetryCommitsReceiptBeforeRetiredCleanup`: failed acknowledgement leaves no receipt and no stop event. Retry records `ack → stop → cleanup` and `RELEASED`. H2 and simulated provider events establish sequencing, not host termination or erasure.

## Separate S4 evidence — outside the `e5895bae4708` snapshot

`git show 9a9482093f4f` (#22915) adds `DeploymentEvidenceProviderTest.scratchExpiryDuringObservationDeniesReuseWithoutReplacingPlacement`: no evidence means zero provisions; expiry during observation denies reuse; renewal returns the original lease ID with one provision in total. The clock, external client and attestation are simulated. CI execution is unconfirmed. Consult `git show 9a9482093f4f:docs/design/managed-provider-regression.md` for that matrix and the [Provider design](2026-12-27-managed-provider-evidence.md) for scope. Neither this case nor any stacked S4 changes are counted above.

## Minimum next checks (proposed, in order)

1. **S5.2 · P0 — Workspace, Session and resource authorization.** Use two synthetic tenants and two roles in one workspace. Compare session IDs and persisted row counts for allowed operations and refusals based on role or tenant. For delivery retries, require one persisted plan on success, no extra plan on replay, and neither a new plan nor dispatch on refusal. Count calls at the fixture boundary.
2. **S5.3 · P0 — Harness and Runtime lifecycle.** Use one tenant/workspace/session tuple across resident reuse, cold read, connector load and writer replacement. Compare client and load counts and the journal head; only the current writer may advance history. Separately verify Provider drain: no stop after a failed acknowledgement, then `ack → stop → cleanup` and `RELEASED` on retry. Report each fixture separately.
3. **S5.4 · P1 — CI reports and gates.** Match selected test names to Vitest and Surefire reports at the same SHA. Mark missing reports or results unconfirmed; never count them as passes. Reuse the S4 matrix only after updating the inventory to a snapshot that includes the merged changes.
4. **S5.5 · P1 — Real deployment and capacity and cost baselines.** Require independent evidence of the Provider lifecycle in a real deployment before qualification. Measure resource use, latency and cost by active workload (concurrent active sessions and in-flight turns), not tenant count. These measurements are planned; this inventory includes no load-test results.
