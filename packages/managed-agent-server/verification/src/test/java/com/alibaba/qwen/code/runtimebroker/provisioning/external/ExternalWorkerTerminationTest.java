package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeProvisioner;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.IOException;
import java.net.ConnectException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import javax.sql.DataSource;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** A shared external Workspace whose container is gone for good, through the real Broker, provisioner and SQL. */
class ExternalWorkerTerminationTest {
    private static final String LOST = "runtime_broker_runtime_lost";

    @Test
    void aTerminatedWorkerIsReplacedOnTheSameStorage() {
        verifyReplacement(h2());
    }

    @Test
    void onlyAnExactRecordFreesTheWorkspace() {
        verifyRefusedRecords(h2());
    }

    @Test
    void aSessionClosesOnATerminatedWorkerWithoutStartingAnother() {
        verifyCloseFirst(h2());
    }

    @Test
    void anUnconfirmedLossChangesNothingAndIsAskedOnce() {
        verifyUnconfirmedLossIsAskedOnce(h2());
    }

    @Test
    void aFailedCancelAsksTheProviderAndEndsTheLostCall() {
        verifyCancelNoticesTheLoss(h2());
    }

    @Test
    void aFailedDispatchAsksTheProviderAndAbandonsTheCall() {
        verifyDispatchFailureNoticesTheLoss(h2());
    }

    @Test
    void aWorkerTerminatedBeforeItsFirstAnswerIsReplacedByTheNextRequest() {
        verifyNeverReady(h2());
    }

    @Test
    void anotherBrokerNoticesTheLossWhenItLooksForTheWorker() {
        verifyAnotherBrokerNoticesTheLoss(h2());
    }

    @Test
    void twoBrokersStartOneReplacement() throws Exception {
        verifyTwoBrokers(h2());
    }

    @Test
    void aContainerDeletedRightAfterItsConfirmationIsReplacedByTheNextTurn() {
        try (var fixture = new Fixture(h2()); var broker = fixture.broker("broker")) {
            broker.configureConfirmFreshness(Duration.ofMinutes(5));
            RuntimeBindingRecord original = join(broker.warm("s1"));
            int before = fixture.provider.observes.get();
            assertTrue(broker.isWarm("s1"));
            assertEquals(original.getBindingId(), join(broker.warm("s1")).getBindingId());
            assertEquals(before + 1, fixture.provider.observes.get());

            // Only a confirmed termination ends the confirmation: not a loss that nobody confirmed, nor a silent provider.
            fixture.provider.gone(original, null);
            assertTrue(broker.isWarm("s1"));
            fixture.provider.silent = true;
            assertTrue(broker.isWarm("s1"));
            fixture.provider.silent = false;

            fixture.provider.terminate(original);
            assertFalse(broker.isWarm("s1"));
            assertEquals(original.getGeneration() + 1, join(broker.warm("s1")).getGeneration());
            assertTrue(broker.isWarm("s1"));
            assertEquals(2, fixture.provider.provisions.get());
        }
    }

    @Test
    void mcpDefinitionsLookupOnATerminatedWorkerCarriesTerminatedDetail() {
        try (var fixture = new Fixture(h2())) {
            RuntimeBindingRecord original;
            try (var before = fixture.broker("before")) {
                original = fixture.bindings.findById(join(before.acquire("s1", "rs-1", "bootstrap")).getBindingId());
            }
            fixture.provider.terminate(original);
            // Lookup-only recovery on a second Broker must still report details.terminated.
            try (var after = fixture.broker("after")) {
                RuntimeBrokerException error = refusal(after.mcpDefinitions("s1", "rs-1"));
                assertEquals(LOST, error.getCode());
                assertEquals(Map.of("terminated", true), error.getDetails());
                assertEquals(RuntimeBindingRecord.State.RELEASED,
                        fixture.bindings.findById(original.getBindingId()).getState());
            }
        }
    }

    static void verifyReplacement(DataSource source) {
        try (var fixture = new Fixture(source); var broker = fixture.broker("broker")) {
            var first = join(broker.acquire("s1", "rs-1", "bootstrap", null, "claim-1"));
            join(broker.acquire("s2", "rs-2", "bootstrap"));
            RuntimeBindingRecord original = fixture.bindings.findById(first.getBindingId());
            var running = fixture.running(original, "s1", "rs-1");

            fixture.provider.terminate(original);
            var next = join(broker.acquire("s2", "rs-3", "bootstrap"));

            RuntimeBindingRecord released = fixture.bindings.findById(original.getBindingId());
            RuntimeBindingRecord replacement = fixture.bindings.findById(next.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, released.getState());
            assertEquals(RuntimeRecoveryEvidence.PROVIDER_TERMINATION, released.getStopEvidence().source());
            assertEquals("termination-1", released.getStopEvidence().evidenceId());
            assertNotEquals(original.getBindingId(), replacement.getBindingId());
            assertEquals(original.getGeneration() + 1, replacement.getGeneration());
            assertEquals(2, fixture.provider.provisions.get());
            assertEquals(replacement.getBindingId(), fixture.owner().get("binding_id"));
            assertEquals(ToolExecutionRecord.State.ABANDONED,
                    fixture.executions.findByExecutionCallId(running.getExecutionCallId()).getState());

            for (var refused : List.of(broker.acquire("s1", "rs-1", "bootstrap"),
                    broker.acquireRecovery("s1", "rs-1", original.getBindingId(), original.getGeneration()),
                    broker.control("s1", "rs-1", Map.of("kind", "hook-status")),
                    broker.mcpDefinitions("s1", "rs-1"))) {
                RuntimeBrokerException error = refusal(refused);
                assertEquals(LOST, error.getCode());
                assertEquals(Map.of("terminated", true), error.getDetails());
            }
            assertTrue(join(broker.drain("s1", "rs-1", "claim-1", null)));
            assertTrue(join(broker.releaseMount("s1", "rs-1", "claim-1", null)));
            assertTrue(join(broker.release("s1", "rs-1", true)));
            assertEquals(replacement.getBindingId(), join(broker.acquire("s1", "rs-4", "bootstrap")).getBindingId());
            assertEquals(2, fixture.provider.provisions.get());
        }
    }

    static void verifyRefusedRecords(DataSource source) {
        try (var fixture = new Fixture(source); var broker = fixture.broker("broker")) {
            RuntimeBindingRecord original = fixture.bindings.findById(
                    join(broker.acquire("s1", "rs-1", "bootstrap")).getBindingId());
            Map<String, Object> owner = fixture.owner();
            Map<String, Object> exact = Provider.record(original);
            var anotherRequest = new HashMap<>(exact);
            anotherRequest.put("provisionRequestId", "another-request");
            var anotherBoot = new HashMap<>(exact);
            anotherBoot.put("runtimeIncarnation", "another-boot");
            var extra = new HashMap<>(exact);
            extra.put("reason", "idle");
            var missing = new HashMap<>(exact);
            missing.remove("terminationId");
            var blank = new HashMap<>(exact);
            blank.put("terminationId", " ");
            var overlong = new HashMap<>(exact);
            overlong.put("terminationId", "t".repeat(129));

            for (Object refused : new Object[] {null, "gone", anotherRequest, anotherBoot, extra, missing, blank, overlong}) {
                fixture.provider.gone(original, refused);
                RuntimeBrokerException provisionerRefusal = refusal(fixture.external.isTerminated(original));
                assertEquals(409, provisionerRefusal.getStatusCode(), "record " + refused);
                assertEquals("runtime_broker_resource_conflict", provisionerRefusal.getCode(), "record " + refused);
                assertFalse(provisionerRefusal.isRetryable(), "record " + refused);
                RuntimeBrokerException error = refusal(broker.acquire("s2", "rs-2", "bootstrap"));
                if (refused == null) {
                    assertEquals(409, error.getStatusCode(), "record null");
                    assertEquals("runtime_broker_resource_conflict", error.getCode(), "record null");
                    assertFalse(error.isRetryable(), "record null");
                } else {
                    assertEquals(503, error.getStatusCode(), "record " + refused);
                    assertEquals(LOST, error.getCode(), "record " + refused);
                    assertEquals(Map.of(), error.getDetails(), "record " + refused);
                }
                RuntimeBindingRecord current = fixture.bindings.findById(original.getBindingId());
                assertTrue(current.isActive() && !current.hasStoppedWriters(), "record " + refused);
                assertEquals(owner, fixture.owner(), "record " + refused);
                assertEquals(1, fixture.provider.provisions.get(), "record " + refused);
            }

            fixture.provider.terminate(original);
            assertEquals(original.getGeneration() + 1,
                    join(broker.acquire("s2", "rs-2", "bootstrap")).getRuntimeGeneration());
        }
    }

    static void verifyCloseFirst(DataSource source) {
        try (var fixture = new Fixture(source); var broker = fixture.broker("broker")) {
            RuntimeBindingRecord original = fixture.bindings.findById(
                    join(broker.acquire("s1", "rs-1", "bootstrap")).getBindingId());
            fixture.provider.terminate(original);

            assertTrue(refusal(broker.release("s1", "rs-1", true)).isRetryable());
            await(() -> fixture.bindings.findById(original.getBindingId()).getState()
                    == RuntimeBindingRecord.State.RELEASED);
            assertTrue(join(broker.release("s1", "rs-1", true)));
            assertEquals(RuntimeSessionRecord.State.RELEASED, fixture.sessions.findById(fixture.scope, "rs-1").getState());
            assertNull(fixture.jdbc.queryForObject(
                    "SELECT execution_storage_id FROM ma_runtime_session WHERE runtime_session_id = ?",
                    byte[].class, "rs-1"));
            assertFalse(Boolean.TRUE.equals(fixture.jdbc.queryForObject(
                    "SELECT is_rewind_pending FROM ma_runtime_session WHERE runtime_session_id = ?",
                    Boolean.class, "rs-1")));
            assertNull(fixture.owner().get("holder_id"));
            assertEquals(1, fixture.provider.provisions.get());
        }
    }

    static void verifyNeverReady(DataSource source) {
        try (var fixture = new Fixture(source); var broker = fixture.broker("broker")) {
            fixture.provider.failFirst = true;
            // Not retryable, so a Worker that never starts is not started again and again for one request.
            assertFalse(refusal(broker.acquire("s1", "rs-1", "bootstrap")).isRetryable());
            assertEquals(1, fixture.provider.provisions.get());
            var member = join(broker.acquire("s1", "rs-1", "bootstrap"));
            assertEquals(2, member.getRuntimeGeneration());
            assertEquals(2, fixture.provider.provisions.get());
            assertEquals(member.getBindingId(), fixture.owner().get("binding_id"));
        }
    }

    static void verifyUnconfirmedLossIsAskedOnce(DataSource source) {
        try (var fixture = new Fixture(source); var broker = fixture.broker("broker")) {
            RuntimeBindingRecord original = fixture.bindings.findById(
                    join(broker.acquire("s1", "rs-1", "bootstrap")).getBindingId());
            String call = fixture.running(original, "s1", "rs-1").getExecutionCallId();

            // The container is gone, but its provider has not confirmed it yet: nothing changes, and it is asked once.
            fixture.provider.gone(original, null);
            int before = fixture.provider.observes.get();
            for (int i = 0; i < 5; i++) {
                assertTrue(refusal(broker.cancelExecution("s1", "rs-1", call)).isRetryable());
            }
            await(() -> fixture.provider.observes.get() > before);
            assertEquals(before + 1, fixture.provider.observes.get());
            assertEquals(RuntimeBindingRecord.State.READY, fixture.bindings.findById(original.getBindingId()).getState());
        }
    }

    static void verifyCancelNoticesTheLoss(DataSource source) {
        try (var fixture = new Fixture(source); var broker = fixture.broker("broker")) {
            RuntimeBindingRecord original = fixture.bindings.findById(
                    join(broker.acquire("s1", "rs-1", "bootstrap")).getBindingId());
            String call = fixture.running(original, "s1", "rs-1").getExecutionCallId();
            fixture.provider.terminate(original);

            assertTrue(refusal(broker.cancelExecution("s1", "rs-1", call)).isRetryable());
            await(() -> fixture.executions.findByExecutionCallId(call).getState() == ToolExecutionRecord.State.ABANDONED);
            assertEquals(ToolExecutionRecord.State.ABANDONED, join(broker.cancelExecution("s1", "rs-1", call)).getState());
        }
    }

    static void verifyDispatchFailureNoticesTheLoss(DataSource source) {
        try (var fixture = new Fixture(source); var broker = fixture.broker("broker")) {
            RuntimeBindingRecord original = fixture.bindings.findById(
                    join(broker.acquire("s1", "rs-1", "bootstrap")).getBindingId());
            CompletableFuture<Map<String, Object>> inFlight = new CompletableFuture<>();
            when(fixture.worker.execute(any(), any(), any())).thenReturn(inFlight);

            String payload = "{\"toolName\":\"read_file\",\"input\":{\"file_path\":\"README.md\"}}";
            String digest = "sha256:" + DigestUtils.sha256Hex(payload.getBytes(StandardCharsets.UTF_8));
            Map<String, Object> reference = Map.of("sessionId", "rs-1", "promptId", "turn",
                    "callId", "call-dispatch", "argsDigest", digest);
            ToolExecutionRecord prepared = join(broker.prepareExecution("s1", "rs-1", "idem-dispatch", reference));
            join(broker.startExecution("s1", "rs-1", prepared.getExecutionCallId(), payload));

            fixture.provider.terminate(original);
            inFlight.completeExceptionally(new RuntimeBrokerException(503, "managed_runtime_unavailable",
                    "Managed Runtime request failed.", true, new IOException("Connection reset")));

            await(() -> fixture.bindings.findById(original.getBindingId()).getState()
                    == RuntimeBindingRecord.State.RELEASED);
            RuntimeBindingRecord released = fixture.bindings.findById(original.getBindingId());
            assertEquals(RuntimeRecoveryEvidence.PROVIDER_TERMINATION, released.getStopEvidence().source());
            assertEquals(ToolExecutionRecord.State.ABANDONED,
                    fixture.executions.findByExecutionCallId(prepared.getExecutionCallId()).getState());
        }
    }

    static void verifyAnotherBrokerNoticesTheLoss(DataSource source) {
        try (var fixture = new Fixture(source)) {
            RuntimeBindingRecord original;
            String call;
            try (var before = fixture.broker("before")) {
                original = fixture.bindings.findById(join(before.acquire("s1", "rs-1", "bootstrap")).getBindingId());
                call = fixture.running(original, "s1", "rs-1").getExecutionCallId();
            }
            fixture.provider.terminate(original);
            // This Broker holds nothing in memory, so it first has to observe the saved Worker.
            try (var after = fixture.broker("after")) {
                assertEquals(LOST, refusal(after.cancelExecution("s1", "rs-1", call)).getCode());
                assertEquals(ToolExecutionRecord.State.ABANDONED,
                        join(after.cancelExecution("s1", "rs-1", call)).getState());
                RuntimeBrokerException definitions = refusal(after.mcpDefinitions("s1", "rs-1"));
                assertEquals(LOST, definitions.getCode());
                assertEquals(Map.of("terminated", true), definitions.getDetails());
                assertEquals(LOST, refusal(after.acquireRecovery("s1", "rs-1", original.getBindingId(),
                        original.getGeneration())).getCode());
                assertTrue(join(after.release("s1", "rs-1", true)));
                assertEquals(1, fixture.provider.provisions.get());
            }
        }
    }

    static void verifyTwoBrokers(DataSource source) throws Exception {
        try (var fixture = new Fixture(source); var one = fixture.broker("one"); var two = fixture.broker("two")) {
            RuntimeBindingRecord original = fixture.bindings.findById(
                    join(one.acquire("s1", "rs-1", "bootstrap")).getBindingId());
            assertEquals(original.getBindingId(), join(two.acquire("s2", "rs-2", "bootstrap")).getBindingId());
            fixture.provider.terminate(original);

            var start = new CyclicBarrier(2);
            var first = CompletableFuture.supplyAsync(() -> retrying(start, one, "s1", "rs-3"));
            var second = CompletableFuture.supplyAsync(() -> retrying(start, two, "s2", "rs-4"));
            assertEquals(first.get().getBindingId(), second.get().getBindingId());
            assertEquals(original.getGeneration() + 1, first.get().getRuntimeGeneration());
            assertEquals(2, fixture.provider.provisions.get());
        }
    }

    private static RuntimeSessionRecord retrying(CyclicBarrier start, RuntimeBrokerService broker, String harness,
            String runtime) {
        try {
            start.await();
            for (int attempt = 0; ; attempt++) {
                try {
                    return join(broker.acquire(harness, runtime, "bootstrap"));
                } catch (RuntimeBrokerException busy) {
                    if (!busy.isRetryable() || attempt == 100) {
                        throw busy;
                    }
                    Thread.sleep(50);
                }
            }
        } catch (Exception error) {
            throw new CompletionException(error);
        }
    }

    private static void await(BooleanSupplier done) {
        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        while (!done.getAsBoolean()) {
            assertTrue(System.nanoTime() < deadline, "The expected state did not arrive");
            try {
                Thread.sleep(20);
            } catch (InterruptedException error) {
                throw new AssertionError(error);
            }
        }
    }

    private static <T> T join(CompletionStage<T> stage) {
        try {
            return stage.toCompletableFuture().join();
        } catch (CompletionException error) {
            throw error.getCause() instanceof RuntimeBrokerException failure ? failure : error;
        }
    }

    private static RuntimeBrokerException refusal(CompletionStage<?> stage) {
        return assertThrows(RuntimeBrokerException.class, () -> join(stage));
    }

    private static DataSource h2() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:external-termination-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }

    /** One container per provision request; a container that is not RUNNING answers no Worker request. */
    private static final class Provider implements ExternalRuntimeClient {
        private final AtomicInteger provisions = new AtomicInteger();
        private final AtomicInteger observes = new AtomicInteger();
        private final Map<String, Map<String, Object>> states = new ConcurrentHashMap<>();
        private Map<String, Object> storage;
        private boolean failFirst;
        private volatile boolean silent;

        @Override
        public CompletionStage<Map<String, Object>> provision(Map<String, Object> request) {
            if (provisions.incrementAndGet() == 1 && failFirst) {
                Object boot = ((Map<?, ?>) request.get("boot")).get("runtimeIncarnation");
                states.put((String) request.get("provisionRequestId"), Map.of("protocolVersion", 1, "state", "GONE",
                        "termination", Map.of("provisionRequestId", request.get("provisionRequestId"),
                                "runtimeIncarnation", boot, "terminationId", "termination-0")));
                return CompletableFuture.completedFuture(Map.of("protocolVersion", 1, "handle", request.get("handle")));
            }
            states.put((String) request.get("provisionRequestId"), Map.of("protocolVersion", 1, "state", "RUNNING",
                    "endpoint", "http://127.0.0.1:" + (20000 + provisions.get()), "storage", storage));
            return CompletableFuture.completedFuture(Map.of("protocolVersion", 1, "handle", request.get("handle")));
        }

        @Override
        public CompletionStage<Map<String, Object>> observe(Map<String, Object> request) {
            observes.incrementAndGet();
            return silent ? new CompletableFuture<>()
                    : CompletableFuture.completedFuture(states.get((String) request.get("provisionRequestId")));
        }

        @Override
        public CompletionStage<Map<String, Object>> reattach(Map<String, Object> request) {
            throw new AssertionError("A container that is gone is never reattached");
        }

        void terminate(RuntimeBindingRecord binding) {
            gone(binding, record(binding));
        }

        void gone(RuntimeBindingRecord binding, Object termination) {
            Map<String, Object> state = new LinkedHashMap<>(Map.of("protocolVersion", 1, "state", "GONE"));
            if (termination != null) {
                state.put("termination", termination);
            }
            states.put(binding.getProvisionSeed().getProvisionRequestId(), state);
        }

        static Map<String, Object> record(RuntimeBindingRecord binding) {
            return Map.of("provisionRequestId", binding.getProvisionSeed().getProvisionRequestId(),
                    "runtimeIncarnation", binding.getProvisionSeed().getGatewayIncarnation(),
                    "terminationId", "termination-1");
        }

        <T> CompletionStage<T> answer(RuntimeLease lease, T value) {
            boolean running = states.values().stream().anyMatch(state -> "RUNNING".equals(state.get("state"))
                    && lease.getEndpoint().getPort() == URI.create((String) state.get("endpoint")).getPort());
            return running ? CompletableFuture.completedFuture(value)
                    : CompletableFuture.failedFuture(new RuntimeBrokerException(503, "managed_runtime_unavailable",
                            "Managed Runtime request failed.", true, new ConnectException("Connection refused")));
        }
    }

    private static final class Fixture implements AutoCloseable {
        private static final List<String> HARNESSES = List.of("s1", "s2");
        private final RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        private final Provider provider = new Provider();
        private final List<AutoCloseable> closing = new ArrayList<>();
        private final ManagedSchemaJdbcTemplate jdbc;
        private final JdbcRuntimeBindingRepository bindings;
        private final JdbcRuntimeSessionRepository sessions;
        private final JdbcToolExecutionRepository executions;
        private final JdbcWorkspaceExecutionStore ownership;
        private final ExternalStorageRegistrationStore registrations;
        private final WorkspaceRuntimeResolver resolver = mock(WorkspaceRuntimeResolver.class);
        private final WorkspacePhysicalTransport worker = mock(WorkspacePhysicalTransport.class);
        private ExternalWorkspaceProvisioner external;

        private Fixture(DataSource source) {
            ManagedSchema.initialize(source);
            jdbc = new ManagedSchemaJdbcTemplate(source);
            var manager = new DataSourceTransactionManager(source);
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            sessions = new JdbcRuntimeSessionRepository(source);
            executions = new JdbcToolExecutionRepository(source);
            ownership = new JdbcWorkspaceExecutionStore(jdbc, manager);
            var admission = mock(JdbcManagedWorkspaceRegistry.class);
            when(admission.externalExecutionAllowed(any())).thenReturn(true);
            ReflectionTestUtils.setField(ownership, "externalAdmission", admission);
            registrations = new ExternalStorageRegistrationStore(jdbc, manager);
            var context = new ContextBinding("tenant", "workspace", 1, "workspace", ".",
                    WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
            registrations.registerExternalStorage("tenant", "register", new ExternalStorageRegistration(
                    new ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 1),
                    new ExternalStorageRegistration.StorageAlias("workspace", "/alias/workspace", "/workspace")));
            new ExternalWorkspaceMaterializationStore(jdbc, manager)
                    .materialize("tenant", "workspace", "Name", "owner", "materialize", null);
            for (String id : HARNESSES) {
                jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified,"
                        + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                        + " context_revision, workspace_config_ref, workspace_policy_ref, tool_profile, creator_actor_key)"
                        + " VALUES ('tenant', ?, 'qwen-code', 1, 1, 'workspace', 1, 'workspace', '.', ?, 1, ?, ?,"
                        + " 'hosted-workspace-external-files/1', ?)", id, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                        WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF,
                        ManagedWorkspaceRegistry.actorKey("tenant", "owner"));
            }
            var registered = registrations.find("tenant", "workspace").orElseThrow();
            provider.storage = Map.of("storageRef", ExternalWorkspaceProvisioner.storageRef(registered),
                    "mountRoot", "/workspace", "continuity", "confirms");
            when(resolver.savedBinding(anyString())).thenReturn(context);
            when(resolver.resolve(anyString(), any())).thenReturn(new WorkspaceRuntimeResolver.Resolved(context, scope));
            when(worker.attest(any(), any(), any())).thenAnswer(call -> {
                RuntimeLease lease = call.getArgument(0);
                RuntimeProvisionRequest request = call.getArgument(1);
                RuntimeProvisionSeed seed = call.getArgument(2);
                return provider.answer(lease, new RuntimeAttestation(lease.getRuntimeInstanceId(),
                        seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                        seed.getProvisionRequestId(), request.getStorageId()));
            });
            when(worker.installContext(any(), any(), anyString(), any())).thenAnswer(call ->
                    provider.answer(call.<RuntimeBindingRecord>getArgument(0).getLease(), Map.of()));
            when(worker.activateWorkspace(any(), any(), any(), anyBoolean())).thenAnswer(call ->
                    provider.answer(call.<RuntimeBindingRecord>getArgument(0).getLease(), null));
            when(worker.release(any(), any())).thenAnswer(call -> provider.answer(call.getArgument(0), true));
            when(worker.cancel(any(), any(), any())).thenAnswer(call -> provider.answer(call.getArgument(0), Map.of()));
            when(worker.status(any(), any(), any(), anyLong())).thenAnswer(call ->
                    provider.answer(call.getArgument(0), Map.of("state", "executing")));
        }

        private RuntimeBrokerService broker(String owner) {
            var external = new ExternalWorkspaceProvisioner(provider, registrations, "provider", Duration.ofSeconds(5),
                    worker, null, bindings);
            this.external = external;
            closing.add(external);
            var transport = new WorkspaceRuntimeTransport(worker, resolver, ownership, bindings, sessions,
                    external::verifyAcquisition);
            return new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                    new WorkspaceRuntimeProvisioner(external, resolver, ownership, bindings), transport, bindings, sessions,
                    executions, owner, Duration.ofMinutes(1), Duration.ofMinutes(1));
        }

        /** A call whose Worker was asked to run it and never answered. */
        private ToolExecutionRecord running(RuntimeBindingRecord binding, String harness, String runtime) {
            String digest = "sha256:" + "a".repeat(64);
            Map<String, Object> reference = Map.of("sessionId", runtime, "promptId", "turn", "callId", "call",
                    "argsDigest", digest, "dispatchMode", "deferred");
            String id = "execution-" + runtime;
            bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(id, id, binding.getBindingId(),
                    binding.getGeneration(), harness, runtime, "turn", "call", digest, reference));
            var claimed = executions.claimDispatch(id, "worker-call", Duration.ofMinutes(1));
            var executing = executions.compareAndSet(claimed,
                    claimed.withState(ToolExecutionRecord.State.EXECUTING, false), "worker-call", claimed.getDispatchGeneration());
            assertNotNull(executing);
            return executing;
        }

        private Map<String, Object> owner() {
            return jdbc.queryForMap("SELECT holder_id, binding_id, runtime_generation, runtime_session_id"
                    + " FROM ma_storage_owner");
        }

        @Override
        public void close() {
            closing.forEach(value -> {
                try {
                    value.close();
                } catch (Exception error) {
                    throw new AssertionError(error);
                }
            });
        }
    }
}
