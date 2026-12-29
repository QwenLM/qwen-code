package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedMetrics;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class RuntimeBrokerLifecycleTraceTest {
    private static final RuntimeScope SESSION_SCOPE = new RuntimeScope(
            "tenant-1", "ws-1", "1", "/workspace",
            WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");

    @Test
    void durableProvisionNestsAttestAcrossAsyncStagesAndRestoresCallerAfterProvision() throws Exception {
        try (Fixture fixture = new Fixture()) {
            AtomicReference<String> attestCallParent = new AtomicReference<>();
            AtomicReference<String> acquireCallParent = new AtomicReference<>();
            fixture.transport.onAttest = () -> attestCallParent.set(currentSpanId(fixture.spans.tracer));
            fixture.transport.onAcquire = () -> acquireCallParent.set(currentSpanId(fixture.spans.tracer));

            String callerId = fixture.spans.tracer.spanBuilder("caller").call(span -> {
                fixture.broker.acquire("harness-1", "rs-1", "bootstrap", null, "claim-1")
                        .toCompletableFuture().join();
                return span.traceContext().orElseThrow().spanId();
            });

            SpanData provision = singleSpan(fixture.spans, "managed_agent.runtime.provision");
            SpanData attest = singleSpan(fixture.spans, "managed_agent.runtime.attest");
            RuntimeBindingRecord binding = fixture.bindings.findActive(fixture.provisionRequest("harness-1"));

            assertThat(provision.getParentSpanId()).isEqualTo(callerId);
            assertThat(attest.getParentSpanId()).isEqualTo(provision.getSpanId());
            assertBindingAttributes(attest, binding);
            assertThat(attestCallParent.get()).isEqualTo(attest.getSpanId());
            assertThat(acquireCallParent.get()).isEqualTo(callerId);
            assertThat(attest.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);
        }
    }

    @Test
    void failedProvisionRecordsExceptionTypeOnlyWithoutMessageOrExceptionEvent() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.provisioner.provisionError = new RuntimeBrokerException(
                    503, "managed_runtime_unavailable", "secret-worker-stderr", true);

            assertThatThrownBy(() -> fixture.broker.warm("harness-1", null).toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class);

            SpanData provision = singleSpan(fixture.spans, "managed_agent.runtime.provision");
            assertThat(provision.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(provision.getStatus().getDescription()).isEmpty();
            assertThat(provision.getEvents()).isEmpty();
            assertThat(SpanRecorder.attribute(provision, "error.type")).isEqualTo("RuntimeBrokerException");
        }
    }

    @Test
    void provisionMetricsRecordProvisionerKindAndOutcomeForSuccessAndFailure() throws Exception {
        java.util.List<String> recorded = new java.util.concurrent.CopyOnWriteArrayList<>();
        ManagedMetrics metrics = new ManagedMetrics() {
            @Override
            public void recordRuntimeProvision(String provisionerKind, String outcome, long durationNanos) {
                assertThat(durationNanos).isGreaterThanOrEqualTo(0L);
                recorded.add(provisionerKind + ":" + outcome);
            }
        };
        try (Fixture okFixture = new Fixture()) {
            okFixture.broker.configureMetrics(metrics);
            okFixture.broker.warm("harness-ok", null).toCompletableFuture().join();
        }
        try (Fixture failFixture = new Fixture()) {
            failFixture.broker.configureMetrics(metrics);
            failFixture.provisioner.provisionError = new RuntimeBrokerException(
                    503, "managed_runtime_unavailable", "failed", true);
            assertThatThrownBy(() -> failFixture.broker.warm("harness-fail", null).toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class);
        }
        assertThat(recorded).containsExactly("local-process:ok", "local-process:error");
    }

    @Test
    void failedAttestationRecordsExceptionTypeOnlyWithoutMessage() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.transport.attestError = new RuntimeBrokerException(
                    503, "managed_runtime_unavailable", "secret-worker-payload", true);

            assertThatThrownBy(() -> fixture.broker.warm("harness-1", null).toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class);

            SpanData attest = singleSpan(fixture.spans, "managed_agent.runtime.attest");
            assertThat(attest.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(attest.getStatus().getDescription()).isEmpty();
            assertThat(SpanRecorder.attribute(attest, "error.type")).isEqualTo("RuntimeBrokerException");
        }
    }

    @Test
    void attestationConflictRecordsExceptionTypeOnlyWithoutMessage() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.transport.mismatchAttestation = true;

            assertThatThrownBy(() -> fixture.broker.warm("harness-1", null).toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class);

            SpanData attest = singleSpan(fixture.spans, "managed_agent.runtime.attest");
            assertThat(attest.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(attest.getStatus().getDescription()).isEmpty();
            assertThat(SpanRecorder.attribute(attest, "error.type")).isEqualTo("RuntimeBrokerException");
        }
    }

    @Test
    void adoptTracesColdSessionAdoptionWithNestedAttestAndSkipsWarmHits() throws Exception {
        try (Fixture first = new Fixture();
             RuntimeBrokerService second = first.newReplica("broker-2")) {
            first.broker.acquire("harness-1", "rs-1", "bootstrap", null, "claim-1")
                    .toCompletableFuture().join();
            assertThat(first.spans.spans("managed_agent.runtime.adopt")).isEmpty();

            AtomicReference<String> attestCallParent = new AtomicReference<>();
            AtomicReference<String> detachCallParent = new AtomicReference<>();
            first.transport.onAttest = () -> attestCallParent.set(currentSpanId(first.spans.tracer));
            first.transport.onDetachPublisher = () -> detachCallParent.set(currentSpanId(first.spans.tracer));

            String callerId = first.spans.tracer.spanBuilder("adopt-caller").call(span -> {
                second.detachPublisher("harness-1", "rs-1", null, Map.of())
                        .toCompletableFuture().join();
                return span.traceContext().orElseThrow().spanId();
            });

            SpanData adopt = singleSpan(first.spans, "managed_agent.runtime.adopt");
            RuntimeBindingRecord binding = first.bindings.findActive(first.provisionRequest("harness-1"));
            assertThat(adopt.getParentSpanId()).isEqualTo(callerId);
            assertBindingAttributes(adopt, binding);

            SpanData recoveryAttest = first.spans.spans("managed_agent.runtime.attest").stream()
                    .filter(span -> adopt.getSpanId().equals(span.getParentSpanId()))
                    .findFirst().orElseThrow();
            assertBindingAttributes(recoveryAttest, binding);
            assertThat(attestCallParent.get()).isEqualTo(recoveryAttest.getSpanId());
            assertThat(detachCallParent.get()).isEqualTo(callerId);

            // A warm hit on the already-live Session emits no second adopt span.
            second.detachPublisher("harness-1", "rs-1", null, Map.of())
                    .toCompletableFuture().join();
            assertThat(first.spans.spans("managed_agent.runtime.adopt")).hasSize(1);
        }
    }

    @Test
    void adoptRecordsExceptionTypeOnlyWhenRecoveryFails() throws Exception {
        try (Fixture first = new Fixture();
             RuntimeBrokerService second = first.newReplica("broker-2")) {
            first.broker.acquire("harness-1", "rs-1", "bootstrap", null, "claim-1")
                    .toCompletableFuture().join();
            first.provisioner.reconcileError = new RuntimeBrokerException(
                    503, "managed_runtime_unavailable", "sensitive-reconcile-detail", true);

            assertThatThrownBy(() -> second.detachPublisher("harness-1", "rs-1", null, Map.of())
                    .toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class);

            SpanData adopt = singleSpan(first.spans, "managed_agent.runtime.adopt");
            assertThat(adopt.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(adopt.getStatus().getDescription()).isEmpty();
            assertThat(SpanRecorder.attribute(adopt, "error.type")).isEqualTo("RuntimeBrokerException");
        }
    }

    @Test
    void drainTracesBindingDrainAcrossAsyncStepsAndSkipsAlreadyReleasedBindings() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.broker.acquire("harness-1", "rs-1", "bootstrap", null, "claim-1")
                    .toCompletableFuture().join();
            RuntimeBindingRecord binding = fixture.bindings.findActive(fixture.provisionRequest("harness-1"));
            fixture.broker.requestHarnessDrain("tenant-1", "harness-1");

            AtomicReference<String> releaseParent = new AtomicReference<>();
            AtomicReference<String> stopParent = new AtomicReference<>();
            AtomicReference<String> retiredParent = new AtomicReference<>();
            fixture.transport.onRelease = () -> releaseParent.set(currentSpanId(fixture.spans.tracer));
            fixture.provisioner.onStopDrained = () -> stopParent.set(currentSpanId(fixture.spans.tracer));
            fixture.transport.onReleaseRetired = () -> retiredParent.set(currentSpanId(fixture.spans.tracer));

            String callerId = fixture.spans.tracer.spanBuilder("drain-caller").call(span -> {
                fixture.broker.drainHarnessSession("tenant-1", "harness-1")
                        .toCompletableFuture().join();
                return span.traceContext().orElseThrow().spanId();
            });

            SpanData drain = singleSpan(fixture.spans, "managed_agent.runtime.drain");
            assertThat(drain.getParentSpanId()).isEqualTo(callerId);
            assertBindingAttributes(drain, binding);
            assertThat(releaseParent.get()).isEqualTo(drain.getSpanId());
            assertThat(stopParent.get()).isEqualTo(drain.getSpanId());
            assertThat(retiredParent.get()).isEqualTo(drain.getSpanId());
            assertThat(drain.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);

            // Re-running drain on an already-RELEASED binding emits no new drain span.
            fixture.broker.drainHarnessSession("tenant-1", "harness-1")
                    .toCompletableFuture().join();
            assertThat(fixture.spans.spans("managed_agent.runtime.drain")).hasSize(1);
        }
    }

    @Test
    @Timeout(30)
    void drainSkipsSpanWhenCompetingReservationCausesClaimPending() throws Exception {
        try (Fixture first = new Fixture();
             RuntimeBrokerService second = first.newReplica("broker-2")) {
            first.broker.acquire("harness-1", "rs-1", "bootstrap", null, "claim-1")
                    .toCompletableFuture().join();

            CountDownLatch enteredReconcile = new CountDownLatch(1);
            CompletableFuture<Void> releaseReconcile = new CompletableFuture<>();
            first.provisioner.onReconcile = () -> {
                enteredReconcile.countDown();
                releaseReconcile.join();
            };

            CompletionStage<Void> inFlightAdopt = second.detachPublisher("harness-1", "rs-1", null, Map.of());
            try {
                assertThat(enteredReconcile.await(5, TimeUnit.SECONDS)).isTrue();
                first.broker.requestHarnessDrain("tenant-1", "harness-1");
                assertThatThrownBy(() -> second.drainHarnessSession("tenant-1", "harness-1")
                        .toCompletableFuture().join())
                        .cause()
                        .isInstanceOfSatisfying(RuntimeBrokerException.class,
                                error -> assertThat(error.getCode()).isEqualTo("runtime_close_claim_pending"));
            } finally {
                releaseReconcile.complete(null);
            }
            inFlightAdopt.toCompletableFuture().join();
            assertThat(first.spans.spans("managed_agent.runtime.drain")).isEmpty();
        }
    }

    @Test
    void drainRecordsExceptionTypeOnlyWhenStopFails() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.broker.acquire("harness-1", "rs-1", "bootstrap", null, "claim-1")
                    .toCompletableFuture().join();
            fixture.broker.requestHarnessDrain("tenant-1", "harness-1");
            fixture.provisioner.stopError = new RuntimeBrokerException(
                    503, "workspace_close_stop_unconfirmed", "sensitive-stop-output", true);

            assertThatThrownBy(() -> fixture.broker.drainHarnessSession("tenant-1", "harness-1")
                    .toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class);

            SpanData drain = singleSpan(fixture.spans, "managed_agent.runtime.drain");
            assertThat(drain.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(drain.getStatus().getDescription()).isEmpty();
            assertThat(SpanRecorder.attribute(drain, "error.type")).isEqualTo("RuntimeBrokerException");
        }
    }

    @Test
    void mcpReclaimIsARootSpanWithWorkerChildrenAndReclaimedOutcome() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.broker.acquire("harness-1", "rs-1", "bootstrap", null, "claim-1")
                    .toCompletableFuture().join();
            RuntimeSessionRecord saved = fixture.sessions.findById(SESSION_SCOPE, "rs-1");
            RuntimeBindingRecord binding = fixture.bindings.findById(saved.getBindingId());

            AtomicReference<String> reclaimParent = new AtomicReference<>();
            AtomicReference<String> releaseMountParent = new AtomicReference<>();
            fixture.transport.onReclaimMcp = () -> reclaimParent.set(currentSpanId(fixture.spans.tracer));
            fixture.transport.onReleaseMount = () -> releaseMountParent.set(currentSpanId(fixture.spans.tracer));

            // Even with an unrelated span active on the thread, mcp_reclaim opens its own root trace.
            Boolean reclaimed = fixture.spans.tracer.spanBuilder("unrelated").call(ignored ->
                    fixture.broker.reclaimParkedMcp(
                            saved.getBindingId(), saved.getRuntimeGeneration(), "rs-1", () -> true)
                            .toCompletableFuture().join());

            assertThat(reclaimed).isTrue();
            SpanData span = singleSpan(fixture.spans, "managed_agent.runtime.mcp_reclaim");
            assertThat(span.getParentSpanContext().isValid()).isFalse();
            assertBindingAttributes(span, binding);
            assertThat(SpanRecorder.attribute(span, "session.id")).isEqualTo("harness-1");
            assertThat(span.getAttributes().get(AttributeKey.booleanKey("managed_agent.runtime.reclaimed")))
                    .isTrue();
            assertThat(reclaimParent.get()).isEqualTo(span.getSpanId());
            assertThat(releaseMountParent.get()).isEqualTo(span.getSpanId());
        }
    }

    @Test
    void mcpReclaimRecordsFalseWhenReopenedSkipsStaleGenerationAndRecordsErrorTypeOnly() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.broker.acquire("harness-1", "rs-1", "bootstrap", null, "claim-1")
                    .toCompletableFuture().join();
            RuntimeSessionRecord saved = fixture.sessions.findById(SESSION_SCOPE, "rs-1");

            // Stale generation skips before opening a span.
            assertThat(fixture.broker.reclaimParkedMcp(
                    saved.getBindingId(), saved.getRuntimeGeneration() + 1, "rs-1", () -> true)
                    .toCompletableFuture().join()).isFalse();
            assertThat(fixture.spans.spans("managed_agent.runtime.mcp_reclaim")).isEmpty();

            // Reopened session returns false without error.
            assertThat(fixture.broker.reclaimParkedMcp(
                    saved.getBindingId(), saved.getRuntimeGeneration(), "rs-1", () -> false)
                    .toCompletableFuture().join()).isFalse();
            SpanData skipped = singleSpan(fixture.spans, "managed_agent.runtime.mcp_reclaim");
            assertThat(skipped.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);
            assertThat(skipped.getAttributes().get(AttributeKey.booleanKey("managed_agent.runtime.reclaimed")))
                    .isFalse();

            // Worker failure marks span ERROR with exception type only.
            fixture.transport.reclaimMcpError = new RuntimeBrokerException(
                    409, "managed_mcp_drain_unknown", "secret-mcp-stderr", false);
            assertThatThrownBy(() -> fixture.broker.reclaimParkedMcp(
                    saved.getBindingId(), saved.getRuntimeGeneration(), "rs-1", () -> true)
                    .toCompletableFuture().join())
                    .hasCauseInstanceOf(RuntimeBrokerException.class);
            SpanData failed = fixture.spans.spans("managed_agent.runtime.mcp_reclaim").getLast();
            assertThat(failed.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(failed.getStatus().getDescription()).isEmpty();
            assertThat(SpanRecorder.attribute(failed, "error.type")).isEqualTo("RuntimeBrokerException");
            assertThat(failed.getAttributes().get(AttributeKey.booleanKey("managed_agent.runtime.reclaimed")))
                    .isNull();
        }
    }

    @Test
    void defaultNoopTracerPreservesLifecycleBehaviorAndResettingToNullStopsRecording() throws Exception {
        assertThat(new RuntimeProvisionTracing().tracer()).isSameAs(ManagedTracer.NOOP);
        try (Fixture fixture = new Fixture(false);
             RuntimeBrokerService second = fixture.newReplica("broker-2", false)) {
            fixture.broker.acquire("harness-1", "rs-1", "bootstrap", null, "claim-1")
                    .toCompletableFuture().join();
            second.detachPublisher("harness-1", "rs-1", null, Map.of())
                    .toCompletableFuture().join();
            RuntimeSessionRecord saved = fixture.sessions.findById(SESSION_SCOPE, "rs-1");
            assertThat(fixture.broker.reclaimParkedMcp(
                    saved.getBindingId(), saved.getRuntimeGeneration(), "rs-1", () -> true)
                    .toCompletableFuture().join()).isTrue();
            fixture.broker.requestHarnessDrain("tenant-1", "harness-1");
            fixture.broker.drainHarnessSession("tenant-1", "harness-1")
                    .toCompletableFuture().join();
            RuntimeBindingRecord drained = fixture.bindings.findById(saved.getBindingId());
            assertThat(drained.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);

            // Attaching a recorder then resetting to null reverts to NOOP and records zero spans.
            fixture.broker.configureTracer(fixture.spans.tracer);
            fixture.broker.configureTracer(null);
            fixture.broker.acquire("harness-2", "rs-2", "bootstrap", null, "claim-2")
                    .toCompletableFuture().join();
            assertThat(fixture.spans.spans("managed_agent.runtime.provision")).isEmpty();
            assertThat(fixture.spans.spans("managed_agent.runtime.attest")).isEmpty();
        }
    }

    private static SpanData singleSpan(SpanRecorder recorder, String name) {
        var matched = recorder.spans(name);
        assertThat(matched).as("expected one %s span", name).hasSize(1);
        return matched.getFirst();
    }

    private static void assertBindingAttributes(SpanData span, RuntimeBindingRecord binding) {
        assertThat(SpanRecorder.attribute(span, "managed_agent.runtime.provisioner"))
                .isEqualTo(binding.getRequest().getProvisionerKind());
        assertThat(SpanRecorder.attribute(span, "managed_agent.runtime.binding_id"))
                .isEqualTo(binding.getBindingId());
        assertThat(SpanRecorder.attribute(span, "managed_agent.runtime.isolation_class"))
                .isEqualTo(binding.getRequest().getScope().getIsolationClass());
        assertThat(span.getAttributes().get(AttributeKey.longKey("managed_agent.runtime.generation")))
                .isEqualTo(binding.getGeneration());
    }

    private static String currentSpanId(ManagedTracer tracer) {
        return tracer.currentContext().map(TraceContext::spanId).orElse(null);
    }

    private static <T> CompletionStage<T> async(Supplier<T> supplier) {
        return CompletableFuture.supplyAsync(supplier);
    }

    private static final class Fixture implements AutoCloseable {
        private final SpanRecorder spans = new SpanRecorder();
        private final JdbcRuntimeBindingRepository bindings;
        private final JdbcRuntimeSessionRepository sessions;
        private final JdbcToolExecutionRepository executions;
        private final AsyncProvisioner provisioner = new AsyncProvisioner();
        private final AsyncTransport transport = new AsyncTransport();
        private final RuntimeBrokerService broker;

        private Fixture() {
            this(true);
        }

        private Fixture(boolean tracingEnabled) {
            JdbcDataSource source = new JdbcDataSource();
            source.setURL("jdbc:h2:mem:broker-trace-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            ManagedSchema.initialize(source);
            this.bindings = new JdbcRuntimeBindingRepository(
                    source, new AesGcmSecretProtector("test", new byte[32]));
            this.sessions = new JdbcRuntimeSessionRepository(source);
            this.executions = new JdbcToolExecutionRepository(source);
            this.broker = newReplica("broker-1", tracingEnabled);
        }

        private RuntimeBrokerService newReplica(String ownerId) {
            return newReplica(ownerId, true);
        }

        private RuntimeBrokerService newReplica(String ownerId, boolean tracingEnabled) {
            HarnessSessionResolver resolver = new HarnessSessionResolver() {
                @Override
                public CompletionStage<RuntimeScope> resolve(String harnessSessionId) {
                    return async(() -> SESSION_SCOPE);
                }

                @Override
                public CompletionStage<String> resolveTenant(String harnessSessionId) {
                    return async(SESSION_SCOPE::getTenantId);
                }
            };
            RuntimeBrokerService service = new RuntimeBrokerService(
                    resolver, provisioner, transport, bindings, sessions, executions,
                    ownerId, Duration.ofSeconds(10), Duration.ofSeconds(10));
            if (tracingEnabled) {
                service.configureTracer(spans.tracer);
            }
            return service;
        }

        private RuntimeProvisionRequest provisionRequest(String harnessSessionId) {
            return provisioner.createRequest(SESSION_SCOPE, harnessSessionId);
        }

        @Override
        public void close() {
            broker.close();
        }
    }

    private static final class AsyncProvisioner implements RuntimeProvisioner {
        private final RuntimeResourceHandle handle = new RuntimeResourceHandle(
                "local-process", 2, Map.of("resource", "res-1"));
        private volatile RuntimeBrokerException provisionError;
        private volatile RuntimeBrokerException reconcileError;
        private volatile RuntimeBrokerException stopError;
        private volatile Runnable onReconcile;
        private volatile Runnable onStopDrained;

        @Override
        public String kind() {
            return "local-process";
        }

        @Override
        public boolean supportsStartupRecovery(RuntimeResourceHandle known) {
            return known != null;
        }

        @Override
        public boolean supportsDrainedStop() {
            return true;
        }

        @Override
        public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
            return new RuntimeProvisionRequest(scope, isolationKey, "local-process", "storage-1");
        }

        @Override
        public CompletionStage<RuntimeResourceHandle> ensureResource(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed, RuntimeResourceHandle known) {
            return async(() -> handle);
        }

        @Override
        public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
            throw new AssertionError("Durable request must use seeded provision");
        }

        @Override
        public CompletionStage<RuntimeLease> provision(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            RuntimeBrokerException failure = provisionError;
            if (failure != null) {
                return CompletableFuture.failedFuture(failure);
            }
            return async(() -> new RuntimeLease(
                    seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9999"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch()));
        }

        @Override
        public CompletionStage<RuntimeObservation> reconcile(
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                RuntimeResourceHandle known, RuntimeLease lease) {
            return async(() -> {
                Runnable hook = onReconcile;
                if (hook != null) {
                    hook.run();
                }
                RuntimeBrokerException failure = reconcileError;
                if (failure != null) {
                    throw failure;
                }
                return RuntimeObservation.ready(
                        known, lease.getEndpoint(), lease.getRuntimeInstanceId(),
                        lease.getLeaseId(), lease.getEpoch());
            });
        }

        @Override
        public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
            Runnable hook = onStopDrained;
            if (hook != null) {
                hook.run();
            }
            RuntimeBrokerException failure = stopError;
            if (failure != null) {
                return CompletableFuture.failedFuture(failure);
            }
            return async(() -> new RuntimeDrainReceipt(
                    binding.getBindingId(), binding.getGeneration(),
                    binding.getProvisionSeed().getProvisionRequestId(),
                    binding.getResourceHandle(), Instant.now()));
        }
    }

    private static final class AsyncTransport implements RuntimeTransport {
        private volatile boolean mismatchAttestation;
        private volatile RuntimeBrokerException attestError;
        private volatile RuntimeBrokerException reclaimMcpError;
        private volatile Runnable onAttest;
        private volatile Runnable onAcquire;
        private volatile Runnable onRelease;
        private volatile Runnable onReleaseRetired;
        private volatile Runnable onDetachPublisher;
        private volatile Runnable onReclaimMcp;
        private volatile Runnable onReleaseMount;

        @Override
        public CompletionStage<RuntimeAttestation> attest(
                RuntimeLease lease, RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            Runnable hook = onAttest;
            if (hook != null) {
                hook.run();
            }
            RuntimeBrokerException failure = attestError;
            if (failure != null) {
                return CompletableFuture.failedFuture(failure);
            }
            return async(() -> new RuntimeAttestation(
                    lease.getRuntimeInstanceId(),
                    mismatchAttestation ? "wrong-incarnation" : seed.getGatewayIncarnation(),
                    lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                    seed.getProvisionRequestId(), request.getStorageId()));
        }

        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
            Runnable hook = onAcquire;
            if (hook != null) {
                hook.run();
            }
            return async(() -> null);
        }

        @Override
        public CompletionStage<Object> control(
                RuntimeLease lease, RuntimeSession session, Map<String, Object> operation) {
            return async(() -> Map.of());
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(
                RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
            return async(Map::of);
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(
                RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
            return async(Map::of);
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
            Runnable hook = onRelease;
            if (hook != null) {
                hook.run();
            }
            return async(() -> true);
        }

        @Override
        public CompletionStage<Boolean> releaseRetired(RuntimeLease lease, RuntimeSession session) {
            Runnable hook = onReleaseRetired;
            if (hook != null) {
                hook.run();
            }
            return async(() -> true);
        }

        @Override
        public CompletionStage<Void> detachPublisher(
                RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
            Runnable hook = onDetachPublisher;
            if (hook != null) {
                hook.run();
            }
            return async(() -> null);
        }

        @Override
        public CompletionStage<Void> reclaimMcp(RuntimeLease lease, RuntimeSession session) {
            Runnable hook = onReclaimMcp;
            if (hook != null) {
                hook.run();
            }
            RuntimeBrokerException failure = reclaimMcpError;
            if (failure != null) {
                return CompletableFuture.failedFuture(failure);
            }
            return async(() -> null);
        }

        @Override
        public CompletionStage<Boolean> releaseMount(RuntimeLease lease, RuntimeSession session) {
            Runnable hook = onReleaseMount;
            if (hook != null) {
                hook.run();
            }
            return async(() -> true);
        }
    }
}
