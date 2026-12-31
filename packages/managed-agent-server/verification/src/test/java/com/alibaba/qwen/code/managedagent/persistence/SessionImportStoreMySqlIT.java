package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ClaimedImport;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.ImportRecord;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateAdmission;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.InitiateCommand;
import com.alibaba.qwen.code.managedagent.model.SessionImportModels.StartSessionSpec;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;

@Execution(ExecutionMode.SAME_THREAD)
class SessionImportStoreMySqlIT extends SessionImportStoreTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource createDataSource() {
        return database.initializedSource();
    }

    @Test
    void concurrentInitiateSerializesWithoutMySqlDeadlockAndEnforcesIdempotencyAndConcurrencyCap()
            throws Exception {
        long deadline = System.currentTimeMillis() + 3_600_000L;
        ExecutorService pool = Executors.newFixedThreadPool(4);
        try {
            // 1) Four concurrent initiates with the SAME Idempotency-Key on a brand-new tenant:
            // exactly one fresh admission and three replays, with zero InnoDB 1213 deadlocks.
            String sameKeyTenant = "mysql-conc-same";
            CyclicBarrier sameKeyBarrier = new CyclicBarrier(4);
            List<Future<InitiateAdmission>> sameKeyFutures = new ArrayList<>();
            for (int i = 0; i < 4; i++) {
                int idx = i;
                sameKeyFutures.add(pool.submit(() -> {
                    sameKeyBarrier.await(10, TimeUnit.SECONDS);
                    return importStore().initiate(new InitiateCommand(
                            "imp_same_" + idx, sameKeyTenant, "actor-1", null,
                            "idem-shared", "sha256:same", "{}", deadline, 4));
                }));
            }
            List<InitiateAdmission> sameKeyResults = new ArrayList<>();
            for (Future<InitiateAdmission> future : sameKeyFutures) {
                sameKeyResults.add(future.get(15, TimeUnit.SECONDS));
            }
            assertThat(sameKeyResults.stream().filter(a -> !a.replayed()).count()).isEqualTo(1);
            assertThat(sameKeyResults.stream().filter(InitiateAdmission::replayed).count()).isEqualTo(3);
            Set<String> sameIds = sameKeyResults.stream()
                    .map(a -> a.record().importId())
                    .collect(Collectors.toSet());
            assertThat(sameIds).hasSize(1);

            // 2) Four concurrent initiates with DISTINCT keys and maxConcurrentPerTenant=4:
            // all four succeed without InnoDB RR gap-lock deadlock.
            String distinctTenant = "mysql-conc-distinct";
            CyclicBarrier distinctBarrier = new CyclicBarrier(4);
            List<Future<InitiateAdmission>> distinctFutures = new ArrayList<>();
            for (int i = 0; i < 4; i++) {
                int idx = i;
                distinctFutures.add(pool.submit(() -> {
                    distinctBarrier.await(10, TimeUnit.SECONDS);
                    return importStore().initiate(new InitiateCommand(
                            "imp_dist_" + idx, distinctTenant, "actor-1", null,
                            "idem-dist-" + idx, "sha256:d" + idx, "{}", deadline, 4));
                }));
            }
            Set<String> distinctIds = new HashSet<>();
            for (Future<InitiateAdmission> future : distinctFutures) {
                InitiateAdmission admission = future.get(15, TimeUnit.SECONDS);
                assertThat(admission.replayed()).isFalse();
                distinctIds.add(admission.record().importId());
            }
            assertThat(distinctIds).hasSize(4);

            // 3) Four concurrent initiates with DISTINCT keys and maxConcurrentPerTenant=1:
            // exactly one admitted and three rejected with HTTP 429 session_import_concurrency_limit.
            String cappedTenant = "mysql-conc-cap1";
            CyclicBarrier capBarrier = new CyclicBarrier(4);
            List<Future<Object>> capFutures = new ArrayList<>();
            for (int i = 0; i < 4; i++) {
                int idx = i;
                Callable<Object> task = () -> {
                    capBarrier.await(10, TimeUnit.SECONDS);
                    try {
                        return importStore().initiate(new InitiateCommand(
                                "imp_cap_" + idx, cappedTenant, "actor-1", null,
                                "idem-cap-" + idx, "sha256:c" + idx, "{}", deadline, 1));
                    } catch (ManagedAgentException expected) {
                        return expected;
                    }
                };
                capFutures.add(pool.submit(task));
            }
            int admitted = 0;
            int rateLimited = 0;
            for (Future<Object> future : capFutures) {
                Object outcome = future.get(15, TimeUnit.SECONDS);
                if (outcome instanceof InitiateAdmission) {
                    admitted++;
                } else if (outcome instanceof ManagedAgentException ex) {
                    assertThat(ex.getStatus()).isEqualTo(429);
                    assertThat(ex.getCode()).isEqualTo("session_import_concurrency_limit");
                    rateLimited++;
                }
            }
            assertThat(admitted).isEqualTo(1);
            assertThat(rateLimited).isEqualTo(3);
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    void concurrentCancelAndImportJournalCommitDoNotDeadlock() throws Exception {
        String tenant = "mysql-cancel-commit";
        String actor = "actor-cc";
        String workspaceId = "ws-cc";
        String writerToken = "b".repeat(48);
        jdbc().update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                + " storage_id, display_name, config_ref, policy_ref, state)"
                + " VALUES (?, ?, 1, 'st-cc', 'WS', ?, ?, 'ACTIVE')",
                tenant, workspaceId, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        ContextBinding binding = new ContextBinding(
                tenant, workspaceId, 1L, "st-cc", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1L);
        JdbcManagedSessionStore sessionStore = new JdbcManagedSessionStore(jdbc());
        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            long deadline = System.currentTimeMillis() + 3_600_000L;

            // Deterministic lock-order pin: hold ma_operation X-lock (as cancel/complete/fail do)
            // while an import-authority journal commit runs. A locking ma_operation probe inside
            // checkLifecycleWriter would block here until timeout/deadlock; a non-locking probe completes.
            String detImportId = "imp_cc_det";
            String detSessionId = UUID.randomUUID().toString();
            importStore().initiate(new InitiateCommand(
                    detImportId, tenant, actor, workspaceId, "idem-cc-det",
                    "sha256:cc-det", "{}", deadline, 8));
            importStore().startImport(tenant, actor, detImportId, new StartSessionSpec(
                    detSessionId, "qwen-code", "1", null, "Deterministic Race", "yolo",
                    WorkspaceToolProfiles.FILES, actor, actor, false, binding,
                    WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF,
                    null, null, null, null, null, false, "sha256:scc-det", 100L, null));
            long detGen = importStore().claimDueImports("worker-cc-det", 60_000L, 10).stream()
                    .filter(c -> detImportId.equals(c.record().importId()))
                    .findFirst().orElseThrow()
                    .claimGeneration();
            RuntimeLifecycleAuthority detAuth = new RuntimeLifecycleAuthority(detImportId, detGen);
            WriterGrant detGrant = sessionStore.acquireWriter(
                    tenant, detSessionId, writerToken,
                    new AcquireWriterRequest(workspaceId, "worker-cc", 60_000L), detAuth);
            sessionStore.commit(tenant, detSessionId, writerToken,
                    buildGenesisCommit(tenant, workspaceId, detSessionId, "worker-cc", detGrant.writerGeneration()),
                    detAuth);
            CountDownLatch opLocked = new CountDownLatch(1);
            CountDownLatch commitDone = new CountDownLatch(1);
            Future<?> opHolder = pool.submit(() -> {
                try (Connection conn = dataSource().getConnection()) {
                    conn.setAutoCommit(false);
                    try (PreparedStatement ps = conn.prepareStatement(
                            "SELECT operation_id FROM ma_operation WHERE operation_ref = ?"
                                    + " AND operation_kind = 'SESSION_IMPORT' FOR UPDATE")) {
                        ps.setBytes(1, SessionImportRows.operationRefBytes(tenant, detImportId));
                        ps.executeQuery().close();
                    }
                    opLocked.countDown();
                    assertThat(commitDone.await(5, TimeUnit.SECONDS)).isTrue();
                    conn.rollback();
                } catch (Exception error) {
                    throw new RuntimeException(error);
                }
            });
            assertThat(opLocked.await(10, TimeUnit.SECONDS)).isTrue();
            try {
                assertThat(sessionStore.commit(
                        tenant, detSessionId, writerToken,
                        buildEventCommit(tenant, workspaceId, detSessionId, "worker-cc", detGrant.writerGeneration(), 99),
                        detAuth).lastSequence()).isEqualTo(1L);
            } finally {
                commitDone.countDown();
            }
            opHolder.get(10, TimeUnit.SECONDS);
            assertThat(importStore().cancel(tenant, actor, detImportId).state()).isEqualTo("CANCELLED");

            for (int round = 0; round < 8; round++) {
                String importId = "imp_cc_" + round;
                String sessionId = UUID.randomUUID().toString();
                importStore().initiate(new InitiateCommand(
                        importId, tenant, actor, workspaceId, "idem-cc-" + round,
                        "sha256:cc-" + round, "{}", deadline, 8));
                importStore().startImport(tenant, actor, importId, new StartSessionSpec(
                        sessionId, "qwen-code", "1", null, "Race " + round, "yolo",
                        WorkspaceToolProfiles.FILES, actor, actor, false, binding,
                        WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF,
                        null, null, null, null, null, false, "sha256:scc-" + round, 100L, null));
                long gen = importStore().claimDueImports("worker-cc-" + round, 60_000L, 10).stream()
                        .filter(c -> importId.equals(c.record().importId()))
                        .findFirst().orElseThrow()
                        .claimGeneration();
                RuntimeLifecycleAuthority liveAuth = new RuntimeLifecycleAuthority(importId, gen);
                WriterGrant grant = sessionStore.acquireWriter(
                        tenant, sessionId, writerToken,
                        new AcquireWriterRequest(workspaceId, "worker-cc", 60_000L), liveAuth);
                sessionStore.commit(tenant, sessionId, writerToken,
                        buildGenesisCommit(tenant, workspaceId, sessionId, "worker-cc", grant.writerGeneration()),
                        liveAuth);

                CommitTransactionRequest eventReq = buildEventCommit(
                        tenant, workspaceId, sessionId, "worker-cc", grant.writerGeneration(), round);
                CyclicBarrier barrier = new CyclicBarrier(2);
                Future<ImportRecord> cancelFuture = pool.submit(() -> {
                    barrier.await(10, TimeUnit.SECONDS);
                    return importStore().cancel(tenant, actor, importId);
                });
                Future<Throwable> commitFuture = pool.submit(() -> {
                    barrier.await(10, TimeUnit.SECONDS);
                    try {
                        sessionStore.commit(tenant, sessionId, writerToken, eventReq, liveAuth);
                        return null;
                    } catch (Throwable error) {
                        return error;
                    }
                });

                ImportRecord cancelled = cancelFuture.get(15, TimeUnit.SECONDS);
                assertThat(cancelled.state()).isEqualTo("CANCELLED");
                Throwable commitError = commitFuture.get(15, TimeUnit.SECONDS);
                if (commitError != null) {
                    assertThat(JournalFencing.deadlockVictim(commitError)).isFalse();
                    assertThat(commitError).isInstanceOf(ManagedAgentException.class);
                }
            }
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    void concurrentClaimDueImportsUsesSkipLockedWithoutBlocking() throws Exception {
        String tenant = "mysql-skip-locked";
        String actor = "actor-sl";
        long deadline = System.currentTimeMillis() + 3_600_000L;
        String firstId = "imp_sl_1";
        String secondId = "imp_sl_2";
        importStore().initiate(new InitiateCommand(
                firstId, tenant, actor, null, "idem-sl-1", "sha256:sl1", "{}", deadline, 8));
        importStore().startImport(tenant, actor, firstId, new StartSessionSpec(
                UUID.randomUUID().toString(), "qwen-code", "1", null, "First", "yolo",
                null, actor, actor, true, null, null, null,
                null, null, null, null, null, false, "sha256:ssl1", 10L, null));
        importStore().initiate(new InitiateCommand(
                secondId, tenant, actor, null, "idem-sl-2", "sha256:sl2", "{}", deadline, 8));
        importStore().startImport(tenant, actor, secondId, new StartSessionSpec(
                UUID.randomUUID().toString(), "qwen-code", "1", null, "Second", "yolo",
                null, actor, actor, true, null, null, null,
                null, null, null, null, null, false, "sha256:ssl2", 10L, null));
        jdbc().update("UPDATE ma_operation SET available_at = 1, gmt_create = 1 WHERE tenant_id = ? AND operation_id = ?",
                tenant, firstId);
        jdbc().update("UPDATE ma_operation SET available_at = 2, gmt_create = 2 WHERE tenant_id = ? AND operation_id = ?",
                tenant, secondId);

        CountDownLatch locked = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        ExecutorService pool = Executors.newSingleThreadExecutor();
        try {
            Future<?> holder = pool.submit(() -> {
                try (Connection conn = dataSource().getConnection()) {
                    conn.setAutoCommit(false);
                    try (PreparedStatement ps = conn.prepareStatement(
                            "SELECT operation_id FROM ma_operation WHERE operation_ref = ?"
                                    + " AND operation_kind = 'SESSION_IMPORT' FOR UPDATE")) {
                        ps.setBytes(1, SessionImportRows.operationRefBytes(tenant, firstId));
                        ps.executeQuery().close();
                    }
                    locked.countDown();
                    release.await(10, TimeUnit.SECONDS);
                    conn.rollback();
                } catch (Exception error) {
                    throw new RuntimeException(error);
                }
            });
            assertThat(locked.await(10, TimeUnit.SECONDS)).isTrue();

            long startNanos = System.nanoTime();
            List<ClaimedImport> claimed = importStore().claimDueImports("worker-sl-1", 60_000L, 1);
            long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos);
            assertThat(claimed).hasSize(1);
            assertThat(claimed.getFirst().record().importId()).isEqualTo(secondId);
            assertThat(elapsedMs).isLessThan(3_000L);

            long emptyStart = System.nanoTime();
            List<ClaimedImport> empty = importStore().claimDueImports("worker-sl-2", 60_000L, 1);
            long emptyElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - emptyStart);
            assertThat(empty).isEmpty();
            assertThat(emptyElapsedMs).isLessThan(3_000L);

            release.countDown();
            holder.get(10, TimeUnit.SECONDS);
        } finally {
            release.countDown();
            pool.shutdownNow();
        }
    }

    private CommitTransactionRequest buildGenesisCommit(
            String tenantId, String workspaceId, String sessionId, String writerId, long writerGen) throws Exception {
        ObjectNode header = json().createObjectNode();
        header.put("type", "system");
        header.put("subtype", "managed_session_header_v1");
        ObjectNode ms = header.putObject("managedSession");
        ms.put("kind", "session.initialized");
        ms.putObject("sessionKey").put("tenantId", tenantId).put("workspaceId", workspaceId).put("sessionId", sessionId);
        ObjectNode commitMarker = json().createObjectNode()
                .put("type", "system").put("subtype", "managed_session_commit_v1");
        byte[] recordBytes = (json().writeValueAsString(header) + "\n"
                + json().writeValueAsString(commitMarker) + "\n").getBytes(StandardCharsets.UTF_8);
        String recordDigest = DigestUtils.sha256Hex(recordBytes);
        return new CommitTransactionRequest(
                workspaceId, writerId, writerGen, 0L, 0L,
                "tx-cc-0", "session.create", "cmd-cc-0",
                DigestUtils.sha256Hex("genesis"), 0L, 0L, 0, null, null, null,
                0L, null, 2, Base64.getEncoder().encodeToString(recordBytes),
                recordDigest, List.of());
    }

    private CommitTransactionRequest buildEventCommit(
            String tenantId, String workspaceId, String sessionId, String writerId, long writerGen, int round)
            throws Exception {
        ObjectNode ms = json().createObjectNode()
                .put("v", 1).put("sequence", 1).put("eventId", "evt-cc-" + round)
                .put("kind", "message.delta").put("occurredAt", 1000L);
        ms.putObject("sessionKey").put("tenantId", tenantId).put("workspaceId", workspaceId).put("sessionId", sessionId);
        ms.putObject("payload").put("messageId", "msg-cc-" + round).put("turnId", "turn-cc")
                .put("role", "assistant").put("text", "ok");
        ObjectNode line = json().createObjectNode().put("subtype", "managed_session_event_v1");
        line.set("managedSession", ms);
        byte[] recordBytes = (json().writeValueAsString(line)
                + "\n{\"subtype\":\"managed_session_commit_v1\"}\n").getBytes(StandardCharsets.UTF_8);
        String recordDigest = DigestUtils.sha256Hex(recordBytes);
        String zeroDigest = DigestUtils.sha256Hex("import-cc");
        return new CommitTransactionRequest(
                workspaceId, writerId, writerGen, 1L, 0L,
                "tx-cc-1", "importJournal", "cmd-cc-1",
                zeroDigest, 1L, 1L, 1, zeroDigest, null, recordDigest,
                0L, null, 2, Base64.getEncoder().encodeToString(recordBytes),
                recordDigest, List.of());
    }
}
