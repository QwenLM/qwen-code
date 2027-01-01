package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

@Execution(ExecutionMode.SAME_THREAD)
class WorkspaceProfileLifecycleMySqlIT extends WorkspaceProfileLifecycleTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase DATABASE = ManagedSchemaMySqlDatabase.serverDefaults();

    @org.junit.jupiter.api.Test
    void enqueueAlreadyWaitingOnTheSessionCannotLandAfterCompletion() throws Exception {
        var f = fixture();
        var close = admit(f, WorkspaceToolProfiles.SHELL, StoreModels.OperationKind.CLOSE);
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(close));
        var placements = new JdbcHarnessPlacementStore(f.jdbc);
        placements.recordDemand("tenant", f.session);
        var candidate = placements.findClaimCandidates(1).getFirst();
        var claim = f.transactions.execute(ignored -> placements.claimForLifecycle(candidate.placement(),
                candidate.lifecycle(), "pod", "boot"));
        var requests = new JdbcHarnessRequestStore(f.jdbc);
        var exchange = new com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange(
                "POST", "/session/" + f.session + "/detach", java.util.Map.of(), null);
        try (var executor = java.util.concurrent.Executors.newSingleThreadExecutor()) {
            var waiting = f.transactions.execute(ignored -> {
                f.jdbc.queryForObject("SELECT harness_placement_epoch FROM ma_session"
                        + " WHERE tenant_id = 'tenant' AND session_id = ? FOR UPDATE", Long.class, f.session);
                var result = executor.submit(() -> {
                    try {
                        f.transactions.executeWithoutResult(tx -> requests.enqueue(claim.placement(), "late", exchange, 60_000));
                        return requests.find("tenant", "late").state().name();
                    } catch (com.alibaba.qwen.code.managedagent.exception.ManagedAgentException conflict) {
                        return conflict.getCode();
                    }
                });
                org.awaitility.Awaitility.await().pollInSameThread().atMost(java.time.Duration.ofSeconds(5)).until(() ->
                        f.jdbc.queryForObject("SELECT COUNT(*) FROM performance_schema.data_lock_waits w"
                                + " JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID"
                                + " WHERE w.BLOCKING_THREAD_ID = PS_CURRENT_THREAD_ID() AND l.OBJECT_SCHEMA = DATABASE()"
                                + " AND l.OBJECT_NAME = 'ma_session' AND l.LOCK_STATUS = 'WAITING'", Integer.class) > 0);
                org.assertj.core.api.Assertions.assertThat(f.store.completeOperation("tenant", f.session,
                        close.operationId(), close.leaseOwner(), close.claimGeneration(), true)).isTrue();
                return result;
            });
            org.assertj.core.api.Assertions.assertThat(waiting.get(10, java.util.concurrent.TimeUnit.SECONDS))
                    .as("enqueue observed waiting on ma_session before CLOSE committed").isEqualTo("harness_placement_released");
            org.assertj.core.api.Assertions.assertThat(JdbcHarnessPlacementStore.now(f.jdbc)).isLessThan(claim.reservedUntil());
            org.assertj.core.api.Assertions.assertThat(f.jdbc.queryForObject("SELECT harness_claim_reserved_until FROM ma_session"
                    + " WHERE tenant_id = 'tenant' AND session_id = ?", Long.class, f.session)).isZero();
            org.assertj.core.api.Assertions.assertThat(f.jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request"
                    + " WHERE tenant_id = 'tenant' AND session_id = ?", Integer.class, f.session)).isZero();
        }
    }

    @org.junit.jupiter.api.Test
    void enqueueAlreadyWaitingOnTheSessionCannotLandAfterAbandon() throws Exception {
        var f = fixture();
        var close = admit(f, WorkspaceToolProfiles.SHELL, StoreModels.OperationKind.CLOSE);
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(close));
        var placements = new JdbcHarnessPlacementStore(f.jdbc);
        placements.recordDemand("tenant", f.session);
        var candidate = placements.findClaimCandidates(1).getFirst();
        var claim = f.transactions.execute(ignored -> placements.claimForLifecycle(candidate.placement(),
                candidate.lifecycle(), "pod", "boot"));
        var requests = new JdbcHarnessRequestStore(f.jdbc);
        var exchange = new com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange(
                "POST", "/session/" + f.session + "/detach", java.util.Map.of(), null);
        try (var executor = java.util.concurrent.Executors.newSingleThreadExecutor()) {
            var waiting = f.transactions.execute(ignored -> {
                f.jdbc.queryForObject("SELECT harness_placement_epoch FROM ma_session"
                        + " WHERE tenant_id = 'tenant' AND session_id = ? FOR UPDATE", Long.class, f.session);
                var result = executor.submit(() -> {
                    try {
                        f.transactions.executeWithoutResult(tx -> requests.enqueue(claim.placement(), "late", exchange, 60_000));
                        return requests.find("tenant", "late").state().name();
                    } catch (com.alibaba.qwen.code.managedagent.exception.ManagedAgentException conflict) {
                        return conflict.getCode();
                    }
                });
                org.awaitility.Awaitility.await().pollInSameThread().atMost(java.time.Duration.ofSeconds(5)).until(() ->
                        f.jdbc.queryForObject("SELECT COUNT(*) FROM performance_schema.data_lock_waits w"
                                + " JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID"
                                + " WHERE w.BLOCKING_THREAD_ID = PS_CURRENT_THREAD_ID() AND l.OBJECT_SCHEMA = DATABASE()"
                                + " AND l.OBJECT_NAME = 'ma_session' AND l.LOCK_STATUS = 'WAITING'", Integer.class) > 0);
                org.assertj.core.api.Assertions.assertThat(placements.abandonClaim(
                        "tenant", f.session, "pod", "boot", claim.placement().epoch())).isTrue();
                return result;
            });
            org.assertj.core.api.Assertions.assertThat(waiting.get(10, java.util.concurrent.TimeUnit.SECONDS))
                    .as("enqueue observed waiting on ma_session before abandon committed").isEqualTo("harness_placement_released");
            org.assertj.core.api.Assertions.assertThat(f.jdbc.queryForObject("SELECT harness_claim_reserved_until FROM ma_session"
                    + " WHERE tenant_id = 'tenant' AND session_id = ?", Long.class, f.session)).isZero();
            org.assertj.core.api.Assertions.assertThat(f.jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request"
                    + " WHERE tenant_id = 'tenant' AND session_id = ?", Integer.class, f.session)).isZero();
        }
    }

    @org.junit.jupiter.api.Test
    void twoServersRaceForDrainingClaimAndOnlyOneCanRecover() throws Exception {
        var f = fixture();
        var first = admit(f, WorkspaceToolProfiles.SHELL, StoreModels.OperationKind.CLOSE);
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(first));
        f.jdbc.update("UPDATE ma_operation SET claim_until = 946684800000 WHERE operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE')");
        var start = new java.util.concurrent.CountDownLatch(1);
        try (var executor = java.util.concurrent.Executors.newFixedThreadPool(2)) {
            var futures = java.util.stream.IntStream.range(0, 2).mapToObj(index -> executor.submit(() -> {
                start.await();
                return f.transactions.execute(ignored -> f.store.claimOperation("tenant", f.session,
                        first.operationId(), "takeover-" + index, java.time.Duration.ofSeconds(30)));
            })).toList();
            start.countDown();
            var claims = new java.util.ArrayList<StoreModels.OperationRecord>();
            for (var future : futures) {
                future.get(10, java.util.concurrent.TimeUnit.SECONDS).ifPresent(claims::add);
            }
            org.assertj.core.api.Assertions.assertThat(claims).hasSize(1);
            var winner = claims.getFirst();
            org.assertj.core.api.Assertions.assertThat(winner.claimGeneration()).isGreaterThan(first.claimGeneration());
            org.assertj.core.api.Assertions.assertThat(f.bindings.requireHarnessRecovery(f.scope(), f.session,
                    WorkspaceLifecycleStore.authority(winner))).isTrue();
            org.assertj.core.api.Assertions.assertThatThrownBy(() -> f.bindings.requireHarnessRecovery(f.scope(), f.session,
                    WorkspaceLifecycleStore.authority(first))).hasMessageContaining("closed");
            f.transactions.executeWithoutResult(ignored -> f.lifecycle.verifyResources(winner));
        }
    }

    @org.junit.jupiter.api.Test
    void expiredWriterRenewalAndColdAcquireCannotBothOwnTheHead() throws Exception {
        var f = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc);
        var writer = f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, "w".repeat(32),
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "resident", 60_000L)));
        var operation = admit(f, WorkspaceToolProfiles.SHELL, StoreModels.OperationKind.DELETE);
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(operation));
        f.jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?",
                java.sql.Timestamp.from(java.time.Instant.parse("2000-01-01T00:00:00Z")));
        var start = new java.util.concurrent.CountDownLatch(1);
        try (var executor = java.util.concurrent.Executors.newFixedThreadPool(2)) {
            var futures = java.util.stream.IntStream.range(0, 2).mapToObj(index -> executor.submit(() -> {
                start.await();
                try {
                    return f.transactions.execute(ignored -> index == 0
                            ? journal.renewWriter("tenant", f.session, "w".repeat(32),
                                    new ManagedSessionStoreModels.RenewWriterRequest("workspace", "resident", writer.writerGeneration(), 60_000L),
                                    WorkspaceLifecycleStore.authority(operation))
                            : journal.acquireWriter("tenant", f.session, "r".repeat(32),
                                    new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "recovery", 60_000L),
                                    WorkspaceLifecycleStore.authority(operation)));
                } catch (com.alibaba.qwen.code.managedagent.exception.ManagedAgentException conflict) {
                    org.assertj.core.api.Assertions.assertThat(conflict.getCode()).isEqualTo("managed_session_writer_conflict");
                    return null;
                }
            })).toList();
            start.countDown();
            var winners = new java.util.ArrayList<ManagedSessionStoreModels.WriterGrant>();
            for (var future : futures) {
                var grant = future.get(10, java.util.concurrent.TimeUnit.SECONDS);
                if (grant != null) {
                    winners.add(grant);
                }
            }
            org.assertj.core.api.Assertions.assertThat(winners).hasSize(1);
            org.assertj.core.api.Assertions.assertThat(f.jdbc.queryForObject("SELECT writer_generation FROM ma_session_head", Long.class))
                    .isEqualTo(winners.getFirst().writerGeneration());
            org.assertj.core.api.Assertions.assertThat(journal.hasLiveWriter("tenant", f.session)).isTrue();
        }
    }

    @Override
    WorkspaceLifecycleStoreTest.Fixture fixture() {
        return new WorkspaceLifecycleStoreTest.Fixture(new ManagedSchemaJdbcTemplate(DATABASE.initializedSource()));
    }
}
