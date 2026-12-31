package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcRuntimeStageStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** Background Shells and Monitors on an external Worker, whose output the Broker always pulls. */
@Timeout(60)
class ExternalBackgroundRunsTest {
    private static final String TENANT = "tenant";
    private static final String WORKSPACE = "workspace";
    private static final String SESSION = "session";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final RuntimeScope SCOPE = new RuntimeScope(TENANT, WORKSPACE, "1", "/workspace",
            ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");

    private final RuntimeTransport transport = mock(RuntimeTransport.class);
    private final List<RuntimeBrokerService> brokers = new ArrayList<>();
    private JdbcRuntimeBindingRepository bindings;
    private JdbcRuntimeSessionRepository sessions;
    private JdbcToolExecutionRepository executions;
    private JdbcRuntimeStageStore stages;
    private RuntimeBindingRecord binding;
    private long writerGeneration;

    @BeforeEach
    void setUp() throws Exception {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:external-background-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        sessions = new JdbcRuntimeSessionRepository(source);
        executions = new JdbcToolExecutionRepository(source);
        stages = new JdbcRuntimeStageStore(jdbc);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)", TENANT, SESSION);
        JdbcManagedSessionStore store = VerificationFixtures.managedSessionStore(jdbc);
        writerGeneration = new TransactionTemplate(new DataSourceTransactionManager(source)).execute(status ->
                store.acquireWriter(TENANT, SESSION, "w".repeat(32),
                        new AcquireWriterRequest(WORKSPACE, "writer", 60_000L))).writerGeneration();

        var created = bindings.findOrCreate(new RuntimeProvisionRequest(SCOPE, null, "external-workspace", WORKSPACE));
        var claimed = bindings.claimOperation(created.getBindingId(), "owner", Duration.ofMinutes(1));
        Instant now = Instant.now();
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:1"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        binding = bindings.compareAndSet(claimed, claimed.withAttestation(lease,
                new RuntimeResourceHandle("external-workspace", 1, Map.of("worker", "w")), now, now));
        bindings.releaseOperation(binding.getBindingId(), "owner", claimed.getOperationGeneration());
        var session = bindings.admitSession(sessions, new RuntimeSessionRecord(
                new RuntimeSession(SESSION, "runtime", "bootstrap", SCOPE), binding.getBindingId(),
                binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0L, now));
        sessions.compareAndSet(session, session.withState(RuntimeSessionRecord.State.READY, now));
        when(transport.pullObservations(any(), any(), anyLong(), anyLong(), anyInt(), anyInt()))
                .thenReturn(CompletableFuture.completedFuture(Map.of("status", "missing")));
        when(transport.fence(any(), any(), any())).thenReturn(CompletableFuture.completedFuture(null));
    }

    @AfterEach
    void tearDown() {
        brokers.forEach(RuntimeBrokerService::close);
    }

    @ParameterizedTest
    @ValueSource(strings = {"background_v3_process", "background_v3_monitor"})
    void aRunThatTheWorkerLostIsGivenUpWithEverythingItHadDelivered(String family) throws Exception {
        run("call", family, true);
        when(transport.pullObservations(any(), eq("call"), eq(0L), anyLong(), anyInt(), anyInt()))
                .thenReturn(CompletableFuture.completedFuture(Map.of("status", "held", "closed", false,
                        "entries", List.of(entry("output", "call", 1)))));
        when(transport.fence(any(), any(), any())).thenReturn(CompletableFuture.completedFuture("evidence"));
        RuntimeBrokerService broker = broker("broker", new AtomicBoolean(true));

        broker.runObservationScanOnce().toCompletableFuture().join();
        waitUntil(() -> process("call").isTerminal());

        assertThat(process("call").getState()).isEqualTo(ToolExecutionRecord.State.ABANDONED);
        assertThat(process("call").getLossEvidenceId()).isEqualTo("evidence");
        // The fence names the start call, which is the only identity that the Worker accepts again.
        ArgumentCaptor<Map<String, Object>> reference = ArgumentCaptor.captor();
        verify(transport).fence(any(), any(), reference.capture());
        assertThat(reference.getValue()).containsEntry("callId", "call").doesNotContainKey("processOf");
        var staged = broker.listStagedDeliveries(SESSION, "writer", writerGeneration, null)
                .toCompletableFuture().join();
        assertThat(staged.givenUp()).containsExactly("call");
        assertThat(staged.entries()).hasSize(1);
        assertThat(executions.findByExecutionCallId("call").isSettled()).isTrue();
    }

    @Test
    void aRunStaysWhileNothingProvesItsLoss() throws Exception {
        run("call", "background_v3_process", true);
        RuntimeBrokerService broker = broker("broker", new AtomicBoolean(true));

        // A scan that is asked for ends the pause, so the Worker is asked again.
        waitUntil(() -> {
            broker.runObservationScanOnce().toCompletableFuture().join();
            return asked(2);
        });

        assertThat(process("call").getState()).isEqualTo(ToolExecutionRecord.State.PREPARED);
        assertThat(broker.listStagedDeliveries(SESSION, "writer", writerGeneration, null)
                .toCompletableFuture().join().givenUp()).isEmpty();
    }

    @Test
    void aRunIsNotLostWhileItsStartCallIsOnTheWay() throws Exception {
        run("call", "background_v3_process", false);
        RuntimeBrokerService broker = broker("broker", new AtomicBoolean(true));

        broker.runObservationScanOnce().toCompletableFuture().join();
        verify(transport, org.mockito.Mockito.timeout(5_000)).pullObservations(
                any(), eq("call"), anyLong(), anyLong(), anyInt(), anyInt());
        Thread.sleep(100);

        verify(transport, never()).fence(any(), any(), any());
        assertThat(process("call").getState()).isEqualTo(ToolExecutionRecord.State.PREPARED);
    }

    @Test
    void onlyTheHolderOfThePullGivesARunUpAndNeverAfterItsLastEntry() {
        run("lost", "background_v3_process", true);
        run("ended", "background_v3_process", true);
        run("foreground", null, true);
        var first = stages.claimBindingPuller(binding.getBindingId(), binding.getGeneration(), "first",
                Duration.ofMillis(1_000));
        assertThat(stages.stageBatch(new com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.StageBatchRequest(first,
                TENANT, WORKSPACE, SESSION, "ended", List.of(entry("terminal", "ended", 1)))).terminalSettled()).isTrue();
        stages.releaseBindingPuller(first);
        var second = stages.claimBindingPuller(binding.getBindingId(), binding.getGeneration(), "second",
                Duration.ofMinutes(1));

        assertThat(stages.giveUpRun(first, "lost", "evidence")).isFalse();
        assertThat(stages.giveUpRun(second, "ended", "evidence")).isFalse();
        assertThat(stages.giveUpRun(second, "foreground", "evidence")).isFalse();
        assertThat(process("lost").getState()).isEqualTo(ToolExecutionRecord.State.PREPARED);
        assertThat(stages.giveUpRun(second, "lost", "evidence")).isTrue();
        assertThat(stages.giveUpRun(second, "lost", "evidence")).isFalse();
        assertThat(stages.listGivenUpRuns(TENANT, SESSION)).containsExactly("lost");
        assertThat(stages.listGivenUpRuns("other", SESSION)).isEmpty();
        assertThat(process("ended").isSettled()).isTrue();
    }

    @Test
    void anEndedProcessSettlesWithItsLastEntryAndNotBefore() throws Exception {
        run("call", "background_v3_process", true);
        var runs = new ExternalBackgroundRuns(executions, sessions, transport);
        AtomicBoolean pulled = new AtomicBoolean();
        runs.setPullNow(() -> pulled.set(true));

        var waiting = runs.awaitLastEntry(process("call")).toCompletableFuture();
        Thread.sleep(150);
        assertThat(pulled).isTrue();
        assertThat(waiting).isNotDone();
        var claim = stages.claimBindingPuller(binding.getBindingId(), binding.getGeneration(), "broker",
                Duration.ofMinutes(1));
        stages.stageBatch(new com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.StageBatchRequest(claim,
                TENANT, WORKSPACE, SESSION, "call", List.of(entry("terminal", "call", 1))));

        assertThat(waiting.get(5, TimeUnit.SECONDS).isSettled()).isTrue();
        // Without the entry the stop stays unproven, so it can be repeated.
        run("silent", "background_v3_process", true);
        assertThat(runs.awaitLastEntry(process("silent")).toCompletableFuture().get(20, TimeUnit.SECONDS).isTerminal())
                .isFalse();
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void aWorkerOutOfReachMakesTheBrokerAskWhetherItsContainerIsGone(boolean attached) {
        run("call", "background_v3_process", true);
        when(transport.pullObservations(any(), any(), anyLong(), anyLong(), anyInt(), anyInt())).thenReturn(
                CompletableFuture.failedFuture(new RuntimeBrokerException(503, "runtime_unreachable", "", true)));
        RuntimeProvisioner provisioner = provisioner(new AtomicBoolean(attached));
        when(provisioner.isTerminated(any())).thenReturn(CompletableFuture.completedFuture(false));

        broker("broker", provisioner).runObservationScanOnce().toCompletableFuture().join();

        verify(provisioner, org.mockito.Mockito.timeout(5_000)).isTerminated(any());
    }

    @Test
    void aNewBrokerAttachesItselfButOnlyWhenNobodyPulls() throws Exception {
        run("call", "background_v3_process", true);
        AtomicBoolean usable = new AtomicBoolean();
        RuntimeProvisioner provisioner = provisioner(usable);
        RuntimeBrokerService broker = broker("new", provisioner);
        var other = stages.claimBindingPuller(binding.getBindingId(), binding.getGeneration(), "other",
                Duration.ofMinutes(1));

        broker.runObservationScanOnce().toCompletableFuture().join();
        verify(provisioner, never()).reconcile(any(), any(), any(), any());
        stages.releaseBindingPuller(other);
        broker.runObservationScanOnce().toCompletableFuture().join();
        broker.runObservationScanOnce().toCompletableFuture().join();

        verify(provisioner, org.mockito.Mockito.timeout(5_000).times(1)).reconcile(any(), any(), any(), any());
        // The Worker was not reached, so another Broker may try.
        waitUntil(() -> {
            var claim = stages.claimBindingPuller(binding.getBindingId(), binding.getGeneration(), "third",
                    Duration.ofMinutes(1));
            return claim != null;
        });
    }

    @Test
    void admitsBackgroundWorkOnlyWithTheSwitchTheProfileAndTheDeclaration() {
        var runs = new ExternalBackgroundRuns(executions, sessions, transport);
        var local = bindings.findOrCreate(new RuntimeProvisionRequest(SCOPE, null, "local-process", WORKSPACE));
        when(transport.supportsBackgroundWork(any())).thenReturn(true);
        assertThat(runs.admits(binding)).isFalse();
        runs.enable();
        assertThat(runs.admits(binding)).isTrue();
        assertThat(runs.admits(local)).isFalse();
        assertThat(runs.admits(null)).isFalse();
        when(transport.supportsBackgroundWork(any())).thenReturn(false);
        assertThat(runs.admits(binding)).isFalse();
    }

    @Test
    void theSavedStartOutlivesTheWorkerThatForgotIt() {
        var runs = new ExternalBackgroundRuns(executions, sessions, transport);
        CompletionStage<Map<String, Object>> refused = CompletableFuture.failedFuture(
                new RuntimeBrokerException(409, "managed_tool_not_found", "unknown", false));
        assertThat(runs.acknowledgeStart(binding, refused).toCompletableFuture().join())
                .isEqualTo(Map.of("state", "settled"));
        var local = bindings.findOrCreate(new RuntimeProvisionRequest(SCOPE, null, "local-process", WORKSPACE));
        assertThat(runs.acknowledgeStart(local, refused).toCompletableFuture()).isCompletedExceptionally();
    }

    private boolean asked(int count) {
        return org.mockito.Mockito.mockingDetails(transport).getInvocations().stream()
                .filter(call -> "fence".equals(call.getMethod().getName())).count() >= count;
    }

    private ToolExecutionRecord process(String call) {
        return executions.findByExecutionCallId(call + ":process");
    }

    private void run(String call, String processMode, boolean started) {
        Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn", "callId", call,
                "argsDigest", DIGEST, "dispatchMode", "deferred_v3", "payloadDigest", DIGEST);
        var start = bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(call, call,
                binding.getBindingId(), binding.getGeneration(), SESSION, "runtime", "turn", call, DIGEST, reference));
        if (started) {
            executions.settlePrepared(start, Map.of("executionStatus", "success", "responseParts", List.of()),
                    Instant.now());
        }
        Map<String, Object> hold = new HashMap<>(reference);
        hold.put("dispatchMode", processMode == null ? "deferred_v3" : processMode);
        if (processMode != null) {
            hold.put("processOf", call);
        }
        bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(call + ":process",
                call + ":process", binding.getBindingId(), binding.getGeneration(), SESSION, "runtime", "turn", call,
                DIGEST, hold));
    }

    private static Map<String, Object> entry(String kind, String call, long sequence) {
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("kind", kind);
        entry.put("executionCallId", call);
        entry.put("deliverySeq", sequence);
        if ("terminal".equals(kind)) {
            entry.put("executionStatus", "success");
            entry.put("evidence", Map.of("exitCode", 0));
        }
        entry.put("resources", List.of());
        return entry;
    }

    private static RuntimeProvisioner provisioner(AtomicBoolean usable) {
        RuntimeProvisioner provisioner = mock(RuntimeProvisioner.class);
        when(provisioner.kind()).thenReturn("external-workspace");
        when(provisioner.supportsKind(any())).thenReturn(true);
        when(provisioner.supportsStartupRecovery(any())).thenReturn(true);
        when(provisioner.isUsable(any())).thenAnswer(ignored -> usable.get());
        when(provisioner.reconcile(any(), any(), any(), any())).thenReturn(CompletableFuture.failedFuture(
                new RuntimeBrokerException(503, "runtime_unreachable", "unreachable", true)));
        return provisioner;
    }

    private RuntimeBrokerService broker(String owner, AtomicBoolean usable) {
        return broker(owner, provisioner(usable));
    }

    private RuntimeBrokerService broker(String owner, RuntimeProvisioner provisioner) {
        HarnessSessionResolver resolver = new HarnessSessionResolver() {
            @Override
            public CompletionStage<RuntimeScope> resolve(String id) {
                return CompletableFuture.completedFuture(SCOPE);
            }

            @Override
            public CompletionStage<RuntimeScope> resolve(String id, RuntimeLifecycleAuthority authority) {
                return resolve(id);
            }

            @Override
            public CompletionStage<String> resolveTenant(String id) {
                return CompletableFuture.completedFuture(TENANT);
            }
        };
        var broker = new RuntimeBrokerService(resolver, provisioner, transport, bindings, sessions, executions, owner,
                Duration.ofMinutes(1), Duration.ofMinutes(1), null);
        // Scans happen only when a test asks for them.
        broker.configureStageStore(stages, Duration.ofSeconds(30), Duration.ofHours(1), 50, 100L);
        brokers.add(broker);
        return broker;
    }

    private static void waitUntil(BooleanSupplier condition) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (!condition.getAsBoolean() && System.nanoTime() < deadline) {
            Thread.sleep(20);
        }
        assertThat(condition.getAsBoolean()).isTrue();
    }
}
