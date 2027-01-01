package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkspaceProvisioner;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.BrokerServiceTestAccess;
import com.alibaba.qwen.code.runtimebroker.service.DeploymentEvidence;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import javax.sql.DataSource;
import java.net.URI;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

import static com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord.State.CANCEL_REQUESTED;
import static com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord.State.EXECUTING;
import static com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord.State.PREPARED;
import static com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord.State.SETTLED;
import static com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord.State.UNKNOWN;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * A Shell on an external Worker outlives the Broker that started it. These cases
 * run two Broker services one after the other over the real repositories; only
 * the Worker and the publication store are stand-ins.
 * {@link ExternalShellTakeoverMySqlIT} runs them on MySQL 8.4.
 */
@Timeout(60)
class ExternalShellTakeoverTest {
    private static final Duration LEASE = Duration.ofSeconds(30);
    private static final String PAYLOAD = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"make\"}}";
    private static final String DIGEST = "sha256:" + DigestUtils.sha256Hex(PAYLOAD);

    private final RuntimeScope scope = new RuntimeScope("tenant", "storage", "1", "/workspace",
            ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "workspace");
    private final List<RuntimeBrokerService> brokers = new ArrayList<>();
    private final List<String> started = new CopyOnWriteArrayList<>();
    private final List<String> channels = new CopyOnWriteArrayList<>();
    private final List<String> cancelled = new CopyOnWriteArrayList<>();
    private final Map<String, Map<String, Object>> answers = new ConcurrentHashMap<>();
    private final Map<String, Map<String, Object>> published = new ConcurrentHashMap<>();
    private volatile Duration later = Duration.ZERO;
    private DataSource source;
    private JdbcRuntimeBindingRepository bindings;
    private JdbcRuntimeSessionRepository sessions;
    private JdbcToolExecutionRepository executions;

    protected DataSource dataSource() {
        var h2 = new org.h2.jdbcx.JdbcDataSource();
        h2.setURL("jdbc:h2:mem:external-shell-takeover-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(h2);
        return h2;
    }

    @BeforeEach
    void placeTheWorker() {
        source = dataSource();
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        sessions = new JdbcRuntimeSessionRepository(source);
        executions = new JdbcToolExecutionRepository(source);
        var claimed = bindings.claimOperation(bindings.findOrCreate(request()).getBindingId(), "setup", LEASE);
        var seed = claimed.getProvisionSeed();
        var binding = bindings.compareAndSet(claimed, claimed.withAttestation(
                new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:2345"),
                        seed.getToken(), seed.getLeaseId(), seed.getEpoch()),
                new RuntimeResourceHandle(ExternalWorkspaceProvisioner.KIND, 1,
                        Map.of("provider", "provider", "physicalKey", "physical", "revision", 1)),
                Instant.now(), Instant.now()));
        bindings.releaseOperation(binding.getBindingId(), "setup", binding.getOperationGeneration());
        var acquiring = bindings.admitSession(sessions, new RuntimeSessionRecord(
                new RuntimeSession("harness", "runtime", "bootstrap", scope),
                binding.getBindingId(), binding.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        sessions.compareAndSet(acquiring, acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
    }

    @AfterEach
    void closeBrokers() {
        brokers.forEach(RuntimeBrokerService::close);
    }

    @Test
    void theNextBrokerFinishesTheShellOfAClosedOneWithoutStartingItAgain() {
        var first = broker("first");
        String call = startShell(first, "call");
        assertFalse(first.isResumable(record(call)));

        close(first, call);
        assertEquals(EXECUTING, record(call).getState());

        var next = broker("next");
        assertEquals(EXECUTING, read(next, call).getState());
        assertTrue(next.isResumable(record(call)));
        start(next, call);
        assertEquals("next", record(call).getDispatchOwner());
        assertFalse(next.isResumable(record(call)));

        finish(call, "success");
        assertPublished(call, "success");
        assertEquals(List.of(call), started);
    }

    @Test
    void withdrawnEvidenceAllowsTakeoverButNoNewShellChannel() {
        var first = broker("first");
        String call = startShell(first, "call");
        close(first, call);
        var next = broker("next");
        var target = new DeploymentEvidence.Scope("provider", "pool", "build", "policy", "trust");
        var evidence = next.requireDeploymentEvidence(target);
        evidence.replace(1, new DeploymentEvidence.Snapshot(target, Instant.MAX, Instant.MAX));
        assertTrue(next.isResumable(read(next, call)));
        String other = prepare(next, "other");
        evidence.replace(2, null);
        var denied = assertThrows(CompletionException.class, () -> start(next, other));
        assertEquals("runtime_deployment_evidence_required",
                assertInstanceOf(RuntimeBrokerException.class, denied.getCause()).getCode());
        assertEquals(PREPARED, record(other).getState());

        start(next, call);
        assertEquals("next", record(call).getDispatchOwner());
        finish(call, "success");
        assertPublished(call, "success");
        assertEquals(List.of(call, call), channels);
        assertEquals(List.of(call), started);
    }

    @Test
    void theClaimOfALostBrokerIsTakenOverOnlyAfterItLapsed() throws Exception {
        String call = startShell(broker("first"), "call");
        var next = broker("next");
        read(next, call);
        assertFalse(next.isResumable(record(call)), "The first Broker has just claimed the call");

        // The first Broker misses a renewal: the caller is asked for its grant, but the claim still holds.
        later = LEASE.multipliedBy(2).dividedBy(3);
        assertTrue(next.isResumable(record(call)));
        start(next, call);
        assertEquals("first", record(call).getDispatchOwner());

        lapse(call);
        start(next, call);
        assertEquals("next", record(call).getDispatchOwner());
        finish(call, "success");
        assertPublished(call, "success");
        assertEquals(List.of(call), started);
    }

    @Test
    void aCancelBetweenTwoBrokersStopsTheCommandAndKeepsItsResult() {
        var first = broker("first");
        String call = startShell(first, "call");
        close(first, call);

        // However long no Broker ran, the caller still gets its time from the next one.
        later = LEASE.multipliedBy(2);
        var next = broker("next");
        next.cancelExecution("harness", "runtime", call).toCompletableFuture().join();
        assertEquals(CANCEL_REQUESTED, record(call).getState());
        assertEquals(List.of(call), cancelled);

        finish(call, "cancelled");
        assertTrue(next.isResumable(record(call)));
        start(next, call);
        assertPublished(call, "cancelled");
        assertEquals(List.of(call), started);
    }

    @Test
    void aShellThatNobodyResumesIsStillGivenUp() {
        var first = broker("first");
        String call = startShell(first, "call");
        close(first, call);

        var next = broker("next");
        read(next, call);
        later = LEASE.plusSeconds(1);
        next.cancelExecution("harness", "runtime", call).toCompletableFuture().join();
        assertEquals(UNKNOWN, record(call).getState());
    }

    @Test
    void anotherCallInTheWorkspaceWaitsForTheTakeover() {
        var first = broker("first");
        String call = startShell(first, "call");
        close(first, call);

        var next = broker("next");
        String other = prepare(next, "other");
        start(next, other);
        // The waiting call looks at the occupied slot after 100, 300 and 700 ms.
        await().during(Duration.ofSeconds(1)).atMost(Duration.ofSeconds(5))
                .until(() -> record(call).getState() == EXECUTING && record(other).getState() == PREPARED);

        start(next, call);
        finish(call, "success");
        assertPublished(call, "success");
        await().atMost(Duration.ofSeconds(10)).until(() -> record(other).getState() == EXECUTING);
        assertEquals(List.of(call, other), started);
        finish(other, "success");
        assertPublished(other, "success");
    }

    private RuntimeProvisionRequest request() {
        return new RuntimeProvisionRequest(scope, null, ExternalWorkspaceProvisioner.KIND, "storage");
    }

    private RuntimeBrokerService broker(String owner) {
        var service = BrokerServiceTestAccess.create(ignored -> CompletableFuture.completedFuture(scope),
                provider(), worker(), bindings, sessions, executions, owner, LEASE, LEASE,
                new LateClock(), () -> UUID.randomUUID().toString(), publications());
        brokers.add(service);
        return service;
    }

    private String startShell(RuntimeBrokerService broker, String key) {
        String call = prepare(broker, key);
        start(broker, call);
        await().atMost(Duration.ofSeconds(10)).until(() -> record(call).getState() == EXECUTING
                && started.contains(call));
        return call;
    }

    /** The database keeps a lease until the end of its last second. */
    private void close(RuntimeBrokerService broker, String call) {
        broker.close();
        assertFalse(record(call).getDispatchLeaseUntil().isAfter(Instant.now().plusSeconds(1)));
        await().atMost(Duration.ofSeconds(2)).until(() -> record(call).getDispatchLeaseUntil().isBefore(Instant.now()));
    }

    private String prepare(RuntimeBrokerService broker, String key) {
        return broker.prepareExecution("harness", "runtime", key, Map.of("sessionId", "runtime",
                        "promptId", "turn", "callId", key, "argsDigest", "sha256:" + "a".repeat(64)),
                DIGEST, "publication").toCompletableFuture().join().getExecutionCallId();
    }

    private static void start(RuntimeBrokerService broker, String call) {
        broker.startExecution("harness", "runtime", call, PAYLOAD, "publication", "token").toCompletableFuture().join();
    }

    private static ToolExecutionRecord read(RuntimeBrokerService broker, String call) {
        return broker.getExecution("harness", "runtime", call).toCompletableFuture().join();
    }

    private ToolExecutionRecord record(String call) {
        return executions.findByExecutionCallId(call);
    }

    private void finish(String call, String status) {
        answers.put(call, Map.of("state", "settled", "result", envelope(status, "worker-manifest")));
    }

    private void assertPublished(String call, String status) {
        await().atMost(Duration.ofSeconds(10)).until(() -> record(call).getState() == SETTLED);
        assertEquals(envelope(status, "control-plane-manifest"), record(call).getResult());
    }

    private void lapse(String call) throws SQLException {
        try (var connection = source.getConnection(); var update = connection.prepareStatement(
                "UPDATE ma_tool_execution SET dispatch_lease_until = 1 WHERE dispatch_owner = 'first'")) {
            assertEquals(1, update.executeUpdate(), call);
        }
    }

    private static Map<String, Object> envelope(String status, String manifest) {
        return Map.of("executionStatus", status, "responseParts", List.of(),
                "capture", Map.of("captureStatus", "complete", "manifest", manifest));
    }

    private RuntimeTransport worker() {
        return new RuntimeTransport() {
            public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease, RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed) {
                return CompletableFuture.completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                        seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                        seed.getProvisionRequestId(), request.getStorageId()));
            }

            public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
                return CompletableFuture.completedFuture(null);
            }

            public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
                return CompletableFuture.completedFuture(true);
            }

            public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> operation) {
                throw new AssertionError("No controls expected");
            }

            public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference) {
                throw new AssertionError("Only Tool v3 calls expected");
            }

            public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference) {
                throw new AssertionError("Only Tool v3 calls expected");
            }

            public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference, Map<String, Object> payload, Map<String, Object> capture) {
                started.add((String) capture.get("executionCallId"));
                return statusV3(lease, session, reference, 0);
            }

            public CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference, long afterSequence) {
                return CompletableFuture.completedFuture(answers.getOrDefault(call(reference), Map.of("state", "executing")));
            }

            public CompletionStage<Map<String, Object>> cancelV3(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> reference) {
                cancelled.add(call(reference));
                return CompletableFuture.completedFuture(Map.of("state", "cancel_requested"));
            }

            private String call(Map<String, Object> reference) {
                return executions.findByIdempotencyKey((String) reference.get("callId")).getExecutionCallId();
            }
        };
    }

    private RuntimeProvisioner provider() {
        return new RuntimeProvisioner() {
            public String kind() {
                return ExternalWorkspaceProvisioner.KIND;
            }

            public RuntimeProvisionRequest createRequest(RuntimeScope selected, String isolationKey) {
                return request();
            }

            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                throw new AssertionError("The worker is placed already");
            }

            public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
                return handle != null;
            }

            public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease previous) {
                return CompletableFuture.completedFuture(RuntimeObservation.ready(handle, previous.getEndpoint(),
                        previous.getRuntimeInstanceId(), previous.getLeaseId(), previous.getEpoch()));
            }
        };
    }

    private RuntimePublicationVerifier publications() {
        var producer = new ExternalShellPublication() {
            public CompletionStage<String> begin(RuntimeLease lease, RuntimeBindingRecord binding,
                    ToolExecutionRecord execution, RuntimePublicationGrant grant) {
                channels.add(execution.getExecutionCallId());
                return CompletableFuture.completedFuture("channel");
            }

            public CompletionStage<Void> renew(RuntimeLease lease, RuntimeBindingRecord binding,
                    RuntimePublicationGrant grant, String channelId) {
                return CompletableFuture.completedFuture(null);
            }

            public CompletionStage<Void> drain(RuntimeLease lease, RuntimeBindingRecord binding,
                    ToolExecutionRecord execution, RuntimePublicationGrant grant, String channelId,
                    Map<String, Object> result) {
                published.put(execution.getExecutionCallId(),
                        envelope((String) result.get("executionStatus"), "control-plane-manifest"));
                return CompletableFuture.completedFuture(null);
            }

            public CompletionStage<Void> discard(RuntimeLease lease, RuntimeBindingRecord binding,
                    ToolExecutionRecord execution, RuntimePublicationGrant grant) {
                return CompletableFuture.completedFuture(null);
            }
        };
        return new RuntimePublicationVerifier() {
            public RuntimePublicationGrant verify(ToolExecutionRecord execution, String publicationId, String token) {
                return new RuntimePublicationGrant(publicationId, token, "http://127.0.0.1:1", Map.of(
                        "sessionKey", Map.of("tenantId", "tenant", "sessionId", "harness"), "turnId", "turn",
                        "executionCallId", execution.getExecutionCallId(), "bindingGeneration", "1",
                        "captureId", "capture"), Instant.now().plus(LEASE).toEpochMilli());
            }

            public Map<String, Object> finished(ToolExecutionRecord execution) {
                return published.get(execution.getExecutionCallId());
            }

            public ExternalShellPublication externalShell() {
                return producer;
            }
        };
    }

    /** Runs ahead of the database, which decides when a claim lapses. */
    private final class LateClock extends Clock {
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        public Clock withZone(ZoneId zone) {
            return this;
        }

        public Instant instant() {
            return Instant.now().plus(later);
        }
    }
}
