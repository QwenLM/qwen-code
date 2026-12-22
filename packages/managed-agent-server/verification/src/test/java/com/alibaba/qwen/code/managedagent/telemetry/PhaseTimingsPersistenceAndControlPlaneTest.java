package com.alibaba.qwen.code.managedagent.telemetry;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Admission;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceStream;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolExecutionPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ToolPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseDiagnosticsPage;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimingCollector;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TurnPhaseTimings;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * Verifies persistence invariants (zero digest/version/journal/idempotency interference),
 * S4 diagnostic read APIs, and HarnessCoordinator real timing capture + fail-open degradation.
 */
class PhaseTimingsPersistenceAndControlPlaneTest {
    private static final String TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
    private static final String TRACEPARENT = "00-" + TRACE_ID + "-00f067aa0ba902b7-01";

    @Test
    void writingTurnPhaseTimingsPreservesDigestVersionJournalAndIdempotentReplay() {
        JdbcDataSource source = newH2("turn-phase-timings");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        ObjectMapper mapper = new ObjectMapper();
        ManagedAgentStore store = new ManagedAgentStore(
                jdbc, mapper, Clock.systemUTC(), events -> {},
                new JdbcManagedWorkspaceRegistry(jdbc),
                new ManagedAgentProperties(), mock(HarnessRules.class), null,
                new JdbcManagedSessionSkills(jdbc, mapper, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, null);

        StoreModels.Admission created = store.insertSessionCommand(
                "tenant-a", "actor-a", "create_session", "idem-turn-1",
                "req-digest-1", "qwen-code", null, "Phase Timing Turn",
                List.of(Map.of("type", "text", "text", "hello")),
                "payload-digest-1", null);
        assertThat(created.replayed()).isFalse();

        // Populate traceparent + tracestate to verify read projection strips tracestate & spanId.
        jdbc.update("UPDATE ma_turn SET traceparent = ?, tracestate = ? WHERE turn_id = ?",
                TRACEPARENT, "vendor=secret", created.turnId());

        Map<String, Object> before = jdbc.queryForMap(
                "SELECT payload_digest, status, version, gmt_modified, traceparent, tracestate"
                        + " FROM ma_turn WHERE turn_id = ?",
                created.turnId());
        Integer journalCountBefore = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class);

        store.mergeTurnPhaseTimings("tenant-a", created.sessionId(), created.turnId(),
                new TurnPhaseTimings(22L, null, null, 85L, 1));
        store.mergeTurnPhaseTimings("tenant-a", created.sessionId(), created.turnId(),
                new TurnPhaseTimings(null, 9L, 41L, null, 2));

        Map<String, Object> after = jdbc.queryForMap(
                "SELECT payload_digest, status, version, gmt_modified, traceparent, tracestate"
                        + " FROM ma_turn WHERE turn_id = ?",
                created.turnId());
        assertThat(after).isEqualTo(before);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class))
                .isEqualTo(journalCountBefore);

        // Idempotent replay with the same Idempotency-Key succeeds and preserves recorded timings.
        StoreModels.Admission replayed = store.insertSessionCommand(
                "tenant-a", "actor-a", "create_session", "idem-turn-1",
                "req-digest-1", "qwen-code", null, "Phase Timing Turn",
                List.of(Map.of("type", "text", "text", "hello")),
                "payload-digest-1", null);
        assertThat(replayed.replayed()).isTrue();
        assertThat(replayed.turnId()).isEqualTo(created.turnId());

        TurnPhaseDiagnostics found = store.findTurnPhaseDiagnostics(
                "tenant-a", created.sessionId(), created.turnId()).orElseThrow();
        assertThat(found.turnId()).isEqualTo(created.turnId());
        assertThat(found.promptId()).isNotBlank();
        assertThat(found.phaseTimings()).isEqualTo(new TurnPhaseTimings(22L, 9L, 41L, 85L, 2));
        assertThat(found.traceId()).isEqualTo(TRACE_ID);

        assertThat(store.listTurnPhaseDiagnostics("tenant-a", created.sessionId()))
                .containsExactly(found);
        assertThat(store.listTurnPhaseDiagnosticsPage("tenant-a", created.sessionId(), null, 10))
                .contains(new TurnPhaseDiagnosticsPage(List.of(found), false));
        assertThat(store.listTurnPhaseDiagnosticsPage(
                "tenant-a", created.sessionId(), created.turnId(), 10))
                .contains(new TurnPhaseDiagnosticsPage(List.of(), false));
        assertThat(store.listTurnPhaseDiagnosticsPage(
                "tenant-a", created.sessionId(), "non-existent", 10))
                .isEmpty();
        assertThat(store.findTurnPhaseDiagnosticsByTurnIds(
                "tenant-a", created.sessionId(), List.of(created.turnId(), "missing-turn")))
                .containsExactly(found);
        assertThat(store.findTurnPhaseDiagnosticsByPromptIds(
                "tenant-a", created.sessionId(), List.of(found.promptId(), "missing-prompt")))
                .containsExactly(found);
    }

    @Test
    void findTurnPhaseDiagnosticsByTurnIdsKeepsGlobalOrderAcrossMultiChunkBatches() {
        JdbcDataSource source = newH2("turn-phase-timings-multi-chunk");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        ObjectMapper mapper = new ObjectMapper();
        ManagedAgentStore store = new ManagedAgentStore(
                jdbc, mapper, Clock.systemUTC(), events -> {},
                new JdbcManagedWorkspaceRegistry(jdbc),
                new ManagedAgentProperties(), mock(HarnessRules.class), null,
                new JdbcManagedSessionSkills(jdbc, mapper, new RequestDigests(), null),
                null, null, null, null, null, null, null, null, null);

        String sessionId = "sess-multi-chunk";
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,status,"
                        + "approval_mode,gmt_create,gmt_modified) VALUES ('tenant-a',?,'agent','ACTIVE','manual',0,0)",
                sessionId);
        List<String> requested = new ArrayList<>();
        // Request newest-first across >200 items so chunk 2 contains earlier gmt_create rows.
        for (int i = 205; i >= 1; i--) {
            String turnId = String.format("turn-%03d", i);
            long createdAt = (i >= 100 && i <= 104) ? 5000L : 1000L + i * 10L;
            jdbc.update("INSERT INTO ma_turn (tenant_id,session_id,turn_id,prompt_id,"
                            + "input_json,payload_digest,status,gmt_create,gmt_modified,version)"
                            + " VALUES ('tenant-a',?,?,?,'[]','sha256:" + "a".repeat(64)
                            + "','COMPLETED',?,?,1)",
                    sessionId, turnId, "prompt-" + turnId, createdAt, createdAt);
            requested.add(turnId);
        }
        requested.add("turn-001 ");

        List<TurnPhaseDiagnostics> batch =
                store.findTurnPhaseDiagnosticsByTurnIds("tenant-a", sessionId, requested);
        List<TurnPhaseDiagnostics> all = store.listTurnPhaseDiagnostics("tenant-a", sessionId);
        assertThat(batch).containsExactlyElementsOf(all);
        assertThat(batch).hasSize(205);
    }

    @Test
    void writingToolPhaseTimingsPreservesDigestVersionStateAndIdempotentReplay() {
        JdbcDataSource source = newH2("tool-phase-timings");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        JdbcToolExecutionRepository repo = new JdbcToolExecutionRepository(source);

        ToolExecutionRecord candidate = new ToolExecutionRecord(
                "exec-1", "idem-tool-1", "binding-1", 1L,
                "sess-1", "rt-sess-1", "prompt-1", "call-1",
                "sha256:" + "a".repeat(64),
                Map.of("sessionId", "rt-sess-1", "promptId", "prompt-1",
                        "callId", "call-1", "argsDigest", "sha256:" + "a".repeat(64)),
                ToolExecutionRecord.State.PREPARED, null, null, 0L, false,
                null, null, 0L, 0L, null);
        ToolExecutionRecord created = repo.findOrCreate(candidate);
        jdbc.update("UPDATE ma_tool_execution SET traceparent = ?, tracestate = ?"
                + " WHERE execution_call_id = ?",
                TRACEPARENT, "vendor=internal", created.getExecutionCallId());

        Map<String, Object> before = jdbc.queryForMap(
                "SELECT request_digest, execution_state, record_version, result_json, traceparent"
                        + " FROM ma_tool_execution WHERE execution_call_id = ?",
                created.getExecutionCallId());

        repo.mergePhaseTimings(created.getExecutionCallId(),
                new ToolPhaseTimings(null, 14L, 6L, 3L));
        int updated = repo.mergePhaseTimingsByToolCall("sess-1", "prompt-1", "call-1",
                new ToolPhaseTimings(250L, null, null, null));
        assertThat(updated).isEqualTo(1);

        Map<String, Object> after = jdbc.queryForMap(
                "SELECT request_digest, execution_state, record_version, result_json, traceparent"
                        + " FROM ma_tool_execution WHERE execution_call_id = ?",
                created.getExecutionCallId());
        assertThat(after).isEqualTo(before);

        // Idempotent replay via findOrCreate must not wipe or alter phase_timings_json.
        ToolExecutionRecord replayed = repo.findOrCreate(candidate);
        assertThat(replayed.getExecutionCallId()).isEqualTo(created.getExecutionCallId());

        ToolExecutionPhaseDiagnostics diag = repo.findPhaseDiagnostics(created.getExecutionCallId())
                .orElseThrow();
        assertThat(diag.executionCallId()).isEqualTo("exec-1");
        assertThat(diag.turnId()).isEqualTo("prompt-1");
        assertThat(diag.toolCallId()).isEqualTo("call-1");
        assertThat(diag.phaseTimings()).isEqualTo(new ToolPhaseTimings(250L, 14L, 6L, 3L));
        assertThat(diag.traceId()).isEqualTo(TRACE_ID);
        assertThat(repo.listPhaseDiagnosticsBySession("sess-1")).containsExactly(diag);
        assertThat(repo.listPhaseDiagnosticsByToolCalls("sess-1", List.of("call-1", "other")))
                .containsExactly(diag);
    }

    @Test
    void harnessCoordinatorCapturesObservedPhasesAndDegradesGracefullyWhenStoreThrows()
            throws Exception {
        AgentStateStore store = mock(AgentStateStore.class);
        HarnessConnector harness = mock(HarnessConnector.class);
        RuntimeWarmer warmer = mock(RuntimeWarmer.class);

        final String[] claimedOwner = new String[1];
        final String[] epochHolder = new String[1];
        final boolean[] submittedHolder = new boolean[1];
        StoreModels.SessionRecord session = new StoreModels.SessionRecord(
                "tenant", "session", "qwen-code", null, null, "ACTIVE", null, null,
                0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant", "ws-1", 1, "storage", ".", "config", 1),
                "yolo", "hosted-workspace-files/1");

        when(warmer.isEnabled()).thenReturn(true);
        when(warmer.warm("session")).thenReturn(CompletableFuture.completedFuture(null));
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(store.claimTurn(eq("tenant"), eq("session"), eq("turn-1"), anyString(), any(Duration.class)))
                .thenAnswer(invocation -> {
                    claimedOwner[0] = invocation.getArgument(3);
                    return Optional.of(turnWithState(claimedOwner[0], submittedHolder[0], epochHolder[0]));
                });
        when(store.requireSession("tenant", "session")).thenReturn(session);
        when(store.findTurn("tenant", "session", "turn-1"))
                .thenAnswer(invocation -> Optional.of(
                        turnWithState(claimedOwner[0], submittedHolder[0], epochHolder[0])));
        when(store.databaseNow()).thenReturn(1_000L);
        when(store.renewTurn(eq("tenant"), eq("session"), eq("turn-1"), anyString(), any(Duration.class)))
                .thenReturn(true);
        when(store.bindHarness(eq("tenant"), eq("session"), eq("turn-1"), anyString(), eq("boot-1")))
                .thenReturn(true);
        doAnswer(invocation -> {
            submittedHolder[0] = true;
            return null;
        }).when(store).markSubmissionAttempted(eq("tenant"), eq("session"), eq("turn-1"), anyString());
        doAnswer(invocation -> {
            submittedHolder[0] = true;
            epochHolder[0] = "epoch-1";
            return null;
        }).when(store).recordAdmission(eq("tenant"), eq("session"), eq("turn-1"), anyString(),
                eq("epoch-1"), eq(0L));
        doAnswer(invocation -> {
            TurnPhaseTimingCollector.recordClaimWaitMs(17L);
            TurnPhaseTimingCollector.recordHarnessExchange(5L, 19L);
            return new Attachment("boot-1", null, 0L, "epoch-1");
        }).when(harness).createOrLoad("tenant", "session", false);
        doAnswer(invocation -> {
            TurnPhaseTimingCollector.recordHarnessExchange(3L, 11L);
            return new Admission(0L, "epoch-1");
        }).when(harness).submit(eq("tenant"), eq("session"), eq("prompt-1"), any(), anyString());
        SourceStream terminalStream = new SourceStream() {
            private boolean emitted;

            @Override
            public String eventEpoch() {
                return "epoch-1";
            }

            @Override
            public SourceEvent next() {
                if (emitted) {
                    return null;
                }
                emitted = true;
                return new SourceEvent(1L, "turn_complete", Map.of("stopReason", "end_turn"),
                        "prompt-1", Map.of());
            }

            @Override
            public void close() {
            }
        };
        when(harness.stream("tenant", "session", 0L, "epoch-1")).thenReturn(terminalStream);

        // Even if phase-timing persistence throws, Turn dispatch completes without failure.
        CountDownLatch recordedTerminal = new CountDownLatch(1);
        doAnswer(invocation -> {
            recordedTerminal.countDown();
            return true;
        }).when(store).recordHarnessEvents(eq("tenant"), eq("session"), eq("turn-1"),
                anyString(), eq("epoch-1"), any());
        doThrow(new IllegalStateException("diagnostic write failed"))
                .when(store).mergeTurnPhaseTimings(eq("tenant"), eq("session"), eq("turn-1"), any());

        ExecutorService pool = Executors.newCachedThreadPool();
        AtomicReference<Future<?>> driveFuture = new AtomicReference<>();
        ExecutorService capturingExecutor = mock(ExecutorService.class);
        doAnswer(invocation -> {
            FutureTask<Void> task = new FutureTask<>((Runnable) invocation.getArgument(0), null);
            driveFuture.compareAndSet(null, task);
            pool.execute(task);
            return null;
        }).when(capturingExecutor).execute(any(Runnable.class));
        doAnswer(invocation -> pool.submit((Runnable) invocation.getArgument(0)))
                .when(capturingExecutor).submit(any(Runnable.class));

        HarnessCoordinator coordinator = new HarnessCoordinator(
                store, harness, new HarnessEventProjector(), warmer,
                capturingExecutor, Clock.systemUTC(), new ManagedAgentProperties());
        try {
            coordinator.dispatch("tenant", "session", "turn-1");
            assertThat(recordedTerminal.await(10, TimeUnit.SECONDS)).isTrue();
            assertThat(driveFuture.get()).isNotNull();
            driveFuture.get().get(10, TimeUnit.SECONDS);
        } finally {
            coordinator.close();
            pool.shutdownNow();
        }

        ArgumentCaptor<TurnPhaseTimings> captor = ArgumentCaptor.forClass(TurnPhaseTimings.class);
        verify(store, atLeastOnce()).mergeTurnPhaseTimings(
                eq("tenant"), eq("session"), eq("turn-1"), captor.capture());
        TurnPhaseTimings recorded = captor.getAllValues().getLast();
        assertThat(recorded.claimWaitMs()).isEqualTo(17L);
        assertThat(recorded.harnessQueueWaitMs()).isEqualTo(8L);
        assertThat(recorded.harnessExecutionMs()).isEqualTo(30L);
        assertThat(recorded.environmentProvisionMs()).isNotNull().isGreaterThanOrEqualTo(0L);
        assertThat(recorded.dispatchAttempts()).isEqualTo(1);
    }

    private static StoreModels.TurnRecord turnWithState(
            String owner, boolean submitted, String epoch) {
        return new StoreModels.TurnRecord(
                "tenant", "session", "turn-1", "prompt-1",
                List.of(Map.of("type", "text", "text", "hello")), "sha256:" + "a".repeat(64),
                "RUNNING", submitted, epoch, 0L, owner, Long.MAX_VALUE,
                0, 0, 0, null, null, null, 1L, 1L, null, 1);
    }

    private static JdbcDataSource newH2(String prefix) {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + prefix + "-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }
}
