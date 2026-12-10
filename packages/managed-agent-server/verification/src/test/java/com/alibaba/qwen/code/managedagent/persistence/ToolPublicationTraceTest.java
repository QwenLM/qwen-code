package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.PublicationJournalFixture;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.config.ToolPublicationConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.PUBLICATION_TOKEN;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.WRITER_TOKEN;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ToolPublicationTraceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
    private static final String PARENT_SPAN_ID = "00f067aa0ba902b7";

    private PublicationJournalFixture fixture;
    private MemoryBucket bucket;
    private JsonNode key;
    private SpanRecorder spans;
    private ToolPublicationDataStore data;

    @BeforeEach
    void setup() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:publication-trace-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        bucket = new MemoryBucket();
        fixture = PublicationJournalFixture.create(source, bucket, null);
        fixture.reserve();
        key = fixture.binding.path("sessionKey");
        spans = new SpanRecorder();
        data = newStore(spans.tracer);
    }

    private ToolPublicationDataStore newStore(ManagedTracer tracer) {
        var store = new ToolPublicationDataStore(fixture.jdbc, fixture.manager, fixture.store, fixture.sessions, bucket,
                Duration.ofSeconds(10), Duration.ofSeconds(2),
                new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024, Duration.ofMinutes(25)));
        if (tracer != null) {
            store.configureTracer(tracer);
        }
        return store;
    }

    private ToolPublicationVerifier manualVerifier(ToolPublicationDataStore store) {
        var verifier = new ToolPublicationVerifier(store, 2);
        store.setVerificationWakeup(() -> {});
        return verifier;
    }

    @Test
    void segmentUploadAndAsyncVerificationTraceAttributesLinksReplayAndIdleScan() {
        byte[] bytes = "captured stdout bytes".getBytes(StandardCharsets.UTF_8);
        String digest = ToolPublicationContract.sha256(bytes);
        TraceContext inbound = TraceContext.parse("00-" + TRACE_ID + "-" + PARENT_SPAN_ID + "-01", "vendor=1");

        String callerSpanId = spans.tracer.spanBuilder("producer-http").parent(inbound).call(span -> {
            assertThat(data.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seg-0", "stdout", 0, bytes, digest)
                    .path("state").asText()).isEqualTo("PENDING");
            return span.traceContext().orElseThrow().spanId();
        });

        SpanData upload = singleSpan("managed_agent.publication.upload");
        assertThat(upload.getKind()).isEqualTo(SpanKind.CLIENT);
        assertThat(upload.getTraceId()).isEqualTo(TRACE_ID);
        assertThat(upload.getParentSpanId()).isEqualTo(callerSpanId);
        assertThat(SpanRecorder.attribute(upload, "managed_agent.publication_id")).isEqualTo("pub-1");
        assertThat(longAttr(upload, "managed_agent.byte_length")).isEqualTo(bytes.length);
        assertThat(SpanRecorder.attribute(upload, "managed_agent.tenant_id")).isEqualTo("tenant-1");
        assertThat(SpanRecorder.attribute(upload, "session.id")).isEqualTo("session-1");
        assertThat(upload.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);

        Map<String, Object> storedOp = fixture.jdbc.queryForMap(
                "SELECT traceparent, tracestate FROM ma_operation WHERE publication_id = 'pub-1' AND operation_id = 'seg-0'");
        assertThat(storedOp.get("traceparent")).isEqualTo("00-" + TRACE_ID + "-" + callerSpanId + "-01");
        assertThat(storedOp.get("tracestate")).isEqualTo("vendor=1");

        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
            // Idle scan after nothing remains due must emit no span.
            assertThat(verifier.runOnce()).isFalse();
        }

        SpanData verify = singleSpan("managed_agent.publication.verify");
        assertThat(verify.getKind()).isEqualTo(SpanKind.INTERNAL);
        assertThat(verify.getParentSpanContext().isValid()).isFalse();
        assertThat(SpanRecorder.links(verify)).containsExactly(callerSpanId);
        assertThat(SpanRecorder.attribute(verify, "managed_agent.publication_id")).isEqualTo("pub-1");
        assertThat(SpanRecorder.attribute(verify, "managed_agent.operation_id")).isEqualTo("seg-0");
        assertThat(longAttr(verify, "managed_agent.byte_length")).isEqualTo(bytes.length);
        assertThat(SpanRecorder.attribute(verify, "managed_agent.tenant_id")).isEqualTo("tenant-1");
        assertThat(SpanRecorder.attribute(verify, "session.id")).isEqualTo("session-1");
        assertThat(verify.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);

        // Idempotent replay under a new trace emits no second upload span and preserves original traceparent.
        JsonNode verifiedStatus = data.operationStatus(key, "pub-1", PUBLICATION_TOKEN, "seg-0");
        JsonNode replayed = spans.tracer.spanBuilder("replay-http").root().call(span ->
                data.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seg-0", "stdout", 0, bytes, digest));
        assertThat(replayed).isEqualTo(verifiedStatus);
        assertThat(spans.spans("managed_agent.publication.upload")).hasSize(1);
        assertThat(fixture.jdbc.queryForObject(
                "SELECT traceparent FROM ma_operation WHERE publication_id = 'pub-1' AND operation_id = 'seg-0'",
                String.class)).isEqualTo("00-" + TRACE_ID + "-" + callerSpanId + "-01");
    }

    @Test
    void inlineResourceSealPrefixAndInlineFinishSkipUploadAndVerifyWithByteLength() {
        byte[] segment = "hello world".getBytes(StandardCharsets.UTF_8);
        String segDigest = ToolPublicationContract.sha256(segment);
        data.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seg-0", "stdout", 0, segment, segDigest);
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(spans.spans("managed_agent.publication.upload")).hasSize(1);

        String sealCaller = spans.tracer.spanBuilder("seal-http").root().call(span -> {
            assertThat(data.seal(key, "pub-1", PUBLICATION_TOKEN, "seal-out", "stdout", 1, segment.length, segDigest)
                    .path("state").asText()).isEqualTo("PENDING");
            return span.traceContext().orElseThrow().spanId();
        });
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }

        String prefixCaller = spans.tracer.spanBuilder("prefix-http").root().call(span -> {
            assertThat(data.prefix(key, "pub-1", PUBLICATION_TOKEN, "prefix-out", "stdout")
                    .path("state").asText()).isEqualTo("PENDING");
            return span.traceContext().orElseThrow().spanId();
        });
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }

        byte[] content = "inline small content".getBytes(StandardCharsets.UTF_8);
        String resourceCaller = spans.tracer.spanBuilder("resource-http").root().call(span -> {
            assertThat(data.publishResource(key, "pub-1", PUBLICATION_TOKEN, "res-inline",
                    "content:small", "managed-tool-result-content", content).path("state").asText())
                    .isEqualTo("PENDING");
            return span.traceContext().orElseThrow().spanId();
        });
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }

        byte[] terminalBytes = terminalEnvelope(0).toString().getBytes(StandardCharsets.UTF_8);
        String finishCaller = spans.tracer.spanBuilder("finish-http").root().call(span -> {
            assertThat(data.finish(key, "pub-1", PUBLICATION_TOKEN, "finish-inline", terminalBytes)
                    .path("state").asText()).isEqualTo("PENDING");
            return span.traceContext().orElseThrow().spanId();
        });
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }

        // Only the segment upload hit object storage; seal, prefix, inline resource, and inline terminal did not.
        assertThat(spans.spans("managed_agent.publication.upload")).hasSize(1);

        List<SpanData> verifies = spans.spans("managed_agent.publication.verify");
        assertThat(verifies).hasSize(5);
        assertVerify(verifies, "seal-out", sealCaller, segment.length);
        assertVerify(verifies, "prefix-out", prefixCaller, segment.length);
        assertVerify(verifies, "res-inline", resourceCaller, content.length);
        assertVerify(verifies, "finish-inline", finishCaller, terminalBytes.length);
    }

    @Test
    void objectBackedAdmissionTracesUploadAndSyncVerify() {
        ObjectNode envelope = terminalEnvelope(40_000);
        byte[] terminalBytes = envelope.toString().getBytes(StandardCharsets.UTF_8);
        assertThat(terminalBytes.length).isLessThanOrEqualTo(64 * 1024);
        data.finish(key, "pub-1", PUBLICATION_TOKEN, "finish-1", terminalBytes);
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        int uploadsBefore = spans.spans("managed_agent.publication.upload").size();
        int verifiesBefore = spans.spans("managed_agent.publication.verify").size();

        ObjectNode largeOutcome = admissionOutcome(envelope, 30_000);
        byte[] outcomeBytes = largeOutcome.toString().getBytes(StandardCharsets.UTF_8);
        assertThat(outcomeBytes.length).isGreaterThan(64 * 1024);

        String admissionCaller = spans.tracer.spanBuilder("admission-http").root().call(span -> {
            data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, largeOutcome);
            return span.traceContext().orElseThrow().spanId();
        });

        List<SpanData> uploads = spans.spans("managed_agent.publication.upload");
        assertThat(uploads).hasSize(uploadsBefore + 1);
        SpanData admissionUpload = uploads.getLast();
        assertThat(admissionUpload.getKind()).isEqualTo(SpanKind.CLIENT);
        assertThat(admissionUpload.getParentSpanId()).isEqualTo(admissionCaller);
        assertThat(SpanRecorder.attribute(admissionUpload, "managed_agent.publication_id")).isEqualTo("pub-1");
        assertThat(SpanRecorder.attribute(admissionUpload, "managed_agent.tenant_id")).isEqualTo("tenant-1");
        assertThat(SpanRecorder.attribute(admissionUpload, "session.id")).isEqualTo("session-1");
        assertThat(longAttr(admissionUpload, "managed_agent.byte_length")).isEqualTo(outcomeBytes.length);

        List<SpanData> verifies = spans.spans("managed_agent.publication.verify");
        assertThat(verifies).hasSize(verifiesBefore + 1);
        SpanData syncVerify = verifies.getLast();
        assertThat(syncVerify.getKind()).isEqualTo(SpanKind.INTERNAL);
        assertThat(syncVerify.getParentSpanId()).isEqualTo(admissionCaller);
        assertThat(SpanRecorder.attribute(syncVerify, "managed_agent.publication_id")).isEqualTo("pub-1");
        assertThat(SpanRecorder.attribute(syncVerify, "managed_agent.tenant_id")).isEqualTo("tenant-1");
        assertThat(SpanRecorder.attribute(syncVerify, "session.id")).isEqualTo("session-1");
        assertThat(longAttr(syncVerify, "managed_agent.byte_length")).isEqualTo(outcomeBytes.length);
        assertThat(syncVerify.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);
    }

    @Test
    void inlineAdmissionEmitsNoUploadOrVerifySpan() {
        ObjectNode envelope = terminalEnvelope(0);
        data.finish(key, "pub-1", PUBLICATION_TOKEN, "finish-small",
                envelope.toString().getBytes(StandardCharsets.UTF_8));
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        int uploadsBefore = spans.spans("managed_agent.publication.upload").size();
        int verifiesBefore = spans.spans("managed_agent.publication.verify").size();

        ObjectNode smallOutcome = admissionOutcome(envelope, 10);
        assertThat(smallOutcome.toString().getBytes(StandardCharsets.UTF_8).length).isLessThanOrEqualTo(64 * 1024);
        data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, smallOutcome);

        assertThat(spans.spans("managed_agent.publication.upload")).hasSize(uploadsBefore);
        assertThat(spans.spans("managed_agent.publication.verify")).hasSize(verifiesBefore);
    }

    @Test
    void uploadAndVerifyFailuresRecordExceptionTypeOnlyWithoutLeakingMessages() {
        byte[] first = "failing upload".getBytes(StandardCharsets.UTF_8);
        bucket.putFailure = new ToolPublicationStorageException(
                ToolPublicationStorageException.Reason.FAILURE,
                new IllegalStateException("secret-oss-credential-token"));

        assertThatThrownBy(() -> data.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seg-fail",
                "stdout", 0, first, ToolPublicationContract.sha256(first)))
                .isInstanceOf(ToolPublicationStorageException.class);

        SpanData failedUpload = singleSpan("managed_agent.publication.upload");
        assertThat(failedUpload.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(failedUpload.getStatus().getDescription()).isEmpty();
        assertThat(SpanRecorder.attribute(failedUpload, "error.type")).isEqualTo("ToolPublicationStorageException");
        assertThat(longAttr(failedUpload, "managed_agent.byte_length")).isEqualTo(first.length);

        bucket.putFailure = null;
        byte[] second = "corruptible payload".getBytes(StandardCharsets.UTF_8);
        data.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seg-corrupt",
                "stdout", 1, second, ToolPublicationContract.sha256(second));
        bucket.corruptAll();

        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }

        SpanData failedVerify = singleSpan("managed_agent.publication.verify");
        assertThat(failedVerify.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(failedVerify.getStatus().getDescription()).isEmpty();
        assertThat(SpanRecorder.attribute(failedVerify, "error.type")).isEqualTo("CorruptObjectException");
        assertThat(longAttr(failedVerify, "managed_agent.byte_length")).isEqualTo(second.length);
    }

    @Test
    void defaultNoopTracerAndConfigurationWiringWorkWithoutTelemetryOverhead() {
        ToolPublicationDataStore noopStore = newStore(null);
        byte[] bytes = "noop payload".getBytes(StandardCharsets.UTF_8);
        String digest = ToolPublicationContract.sha256(bytes);

        assertThat(noopStore.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seg-noop",
                "stdout", 0, bytes, digest).path("state").asText()).isEqualTo("PENDING");
        try (var verifier = manualVerifier(noopStore)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        JsonNode receipt = noopStore.operationStatus(key, "pub-1", PUBLICATION_TOKEN, "seg-noop");
        assertThat(receipt.path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(receipt.path("receipt").path("byteLength").asInt()).isEqualTo(bytes.length);
        assertThat(fixture.jdbc.queryForObject(
                "SELECT traceparent FROM ma_operation WHERE publication_id = 'pub-1' AND operation_id = 'seg-noop'",
                String.class)).isNull();

        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedTracer> provider = mock(ObjectProvider.class);
        when(provider.getIfAvailable(any())).thenReturn(spans.tracer);
        var properties = new ManagedAgentProperties();
        properties.getToolPublication().setExecutionBytes(1024L * 1024L);
        properties.getToolPublication().setVerificationBytesPerSecond(16L * 1024L * 1024L);
        properties.getToolPublication().setOperationTimeout(Duration.ofSeconds(10));
        properties.getToolPublication().setClaimTimeout(Duration.ofSeconds(2));
        properties.getToolPublication().setMaxVerificationTimeout(Duration.ofMinutes(5));
        ToolPublicationDataStore configured = new ToolPublicationConfiguration().toolPublicationDataStore(
                fixture.jdbc, fixture.manager, fixture.store, fixture.sessions, bucket, properties, provider);
        byte[] wired = "wired bytes".getBytes(StandardCharsets.UTF_8);
        configured.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seg-wired",
                "stdout", 1, wired, ToolPublicationContract.sha256(wired));
        assertThat(spans.spans("managed_agent.publication.upload")).hasSize(1);
    }

    private void assertVerify(List<SpanData> verifies, String operationId, String linkedSpanId, long byteLength) {
        SpanData span = verifies.stream()
                .filter(item -> operationId.equals(SpanRecorder.attribute(item, "managed_agent.operation_id")))
                .findFirst().orElseThrow();
        assertThat(span.getParentSpanContext().isValid()).isFalse();
        assertThat(SpanRecorder.links(span)).containsExactly(linkedSpanId);
        assertThat(longAttr(span, "managed_agent.byte_length")).isEqualTo(byteLength);
        assertThat(span.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);
    }

    private SpanData singleSpan(String name) {
        List<SpanData> found = spans.spans(name);
        assertThat(found).hasSize(1);
        return found.getFirst();
    }

    private static Long longAttr(SpanData span, String key) {
        return span.getAttributes().get(AttributeKey.longKey(key));
    }

    private static ObjectNode terminalEnvelope(int responsePadding) {
        var envelope = JSON.createObjectNode().put("executionStatus", "error");
        var parts = envelope.putArray("responseParts");
        if (responsePadding > 0) {
            parts.addObject().put("text", "r".repeat(responsePadding));
        }
        envelope.set("capture", JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest"));
        return envelope;
    }

    private static ObjectNode admissionOutcome(ObjectNode envelope, int historyPadding) {
        var outcome = JSON.createObjectNode().put("schemaVersion", 1).put("decision", "blocked")
                .putNull("manifestRef");
        outcome.set("envelope", envelope);
        var history = JSON.createObjectNode().put("messageId", "11111111-1111-4111-8111-111111111111")
                .put("timestamp", "2026-10-11T00:00:00Z").put("model", "test");
        history.putArray("parts").addObject().put("text", "h".repeat(historyPadding));
        outcome.set("history", history);
        return outcome;
    }

    private static final class MemoryBucket implements ToolPublicationObjectStore {
        private final Map<String, byte[]> objects = new ConcurrentHashMap<>();
        private RuntimeException putFailure;

        void corruptAll() {
            objects.replaceAll((k, v) -> {
                byte[] copy = v.clone();
                copy[0] ^= 0x5A;
                return copy;
            });
        }

        @Override
        public void putIfAbsent(String objectKey, byte[] bytes) {
            if (putFailure != null) {
                throw putFailure;
            }
            objects.putIfAbsent(objectKey, bytes.clone());
        }

        @Override
        public InputStream open(String objectKey) {
            byte[] bytes = objects.get(objectKey);
            if (bytes == null) {
                throw new IllegalStateException("Missing object " + objectKey);
            }
            return new ByteArrayInputStream(bytes);
        }

        @Override
        public InputStream openRange(String objectKey, long offset, long length, Runnable guard) {
            guard.run();
            byte[] bytes = objects.get(objectKey);
            return new ByteArrayInputStream(bytes, (int) offset, (int) length);
        }

        @Override
        public void deleteIfPresent(String objectKey) {
            objects.remove(objectKey);
        }

        @Override
        public void validateConfiguration() {
        }
    }
}
