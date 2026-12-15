package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ArtifactReadLease;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore.Artifact;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore.Source;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletResponse;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Optional;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedArtifactServiceTraceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "tenant-1";
    private static final String ACTOR = "reader-1";
    private static final String WORKSPACE = "workspace-1";
    private static final String SESSION = "session-1";
    private static final String ARTIFACT_ID = "artifact_" + "a".repeat(64);
    private static final String PUBLICATION_ID = "pub-42";
    private static final String REVISION = "rev-1";
    private static final String SHA256 = "b".repeat(64);
    private static final byte[] PAYLOAD = "hello world".getBytes(StandardCharsets.UTF_8);

    private ManagedAgentService sessions;
    private ManagedToolResultStore results;
    private ManagedArtifactReader reader;
    private ManagedArtifactPolicy policy;
    private ManagedWorkspaceRegistry workspaces;
    private ManagedAgentProperties properties;
    private SpanRecorder spans;
    private ManagedArtifactService service;
    private Artifact artifact;

    @BeforeEach
    void setup() {
        sessions = mock(ManagedAgentService.class);
        results = mock(ManagedToolResultStore.class);
        reader = mock(ManagedArtifactReader.class);
        policy = mock(ManagedArtifactPolicy.class);
        workspaces = mock(ManagedWorkspaceRegistry.class);
        properties = new ManagedAgentProperties();
        properties.getArtifacts().setEnabled(true);
        properties.getArtifacts().setMaxConcurrentReads(1);
        properties.getArtifacts().setReadTimeout(Duration.ofSeconds(10));
        properties.getArtifacts().setReadRevalidationInterval(Duration.ofSeconds(10));

        ContextBinding workspace = mock(ContextBinding.class);
        when(workspace.getWorkspaceId()).thenReturn(WORKSPACE);
        SessionRecord session = mock(SessionRecord.class);
        when(session.workspace()).thenReturn(workspace);
        when(session.sessionId()).thenReturn(SESSION);
        when(session.status()).thenReturn("ACTIVE");
        when(sessions.requireReadableSession(TENANT, ACTOR, SESSION)).thenReturn(session);

        ObjectNode descriptor = JSON.createObjectNode()
                .put("id", ARTIFACT_ID)
                .put("revision", REVISION)
                .put("sha256", SHA256)
                .put("byte_length", PAYLOAD.length);
        Source source = new Source("src-1", TENANT, WORKSPACE, SESSION, "call-1", 1L, 1L,
                null, null, null, "digest");
        artifact = new Artifact(descriptor, source, PUBLICATION_ID, null, null, "stdout", 1L);

        when(reader.supported()).thenReturn(true);
        when(reader.available(artifact)).thenReturn(true);
        when(reader.lease(artifact)).thenReturn(mock(ArtifactReadLease.class));
        when(results.findArtifact(TENANT, SESSION, ARTIFACT_ID)).thenReturn(Optional.of(artifact));
        when(policy.readOriginal(TENANT, ACTOR, WORKSPACE, SESSION)).thenReturn(true);

        spans = new SpanRecorder();
        service = new ManagedArtifactService(sessions, results, reader, policy, properties, workspaces);
        service.configureTracer(spans.tracer);
    }

    @Test
    void fullAndPartialReadsTraceArtifactMetadataAndActualByteLength() throws Exception {
        when(reader.open(any(), any(), any())).thenReturn(new ByteArrayInputStream(PAYLOAD));
        when(reader.readRange(any(), anyLong(), anyInt(), any(), any()))
                .thenReturn("llo w".getBytes(StandardCharsets.UTF_8));

        var fullResponse = new MockHttpServletResponse();
        String fullCaller = spans.tracer.spanBuilder("http-full").root().call(span -> {
            try {
                service.content(tenant(), SESSION, ARTIFACT_ID, REVISION, null, null, null, fullResponse);
                return span.traceContext().orElseThrow().spanId();
            } catch (IOException error) {
                throw new AssertionError(error);
            }
        });
        assertThat(fullResponse.getStatus()).isEqualTo(200);
        assertThat(fullResponse.getContentAsByteArray()).isEqualTo(PAYLOAD);

        var partialResponse = new MockHttpServletResponse();
        String partialCaller = spans.tracer.spanBuilder("http-partial").root().call(span -> {
            try {
                service.content(tenant(), SESSION, ARTIFACT_ID, REVISION, "bytes=2-6", null, null, partialResponse);
                return span.traceContext().orElseThrow().spanId();
            } catch (IOException error) {
                throw new AssertionError(error);
            }
        });
        assertThat(partialResponse.getStatus()).isEqualTo(206);
        assertThat(partialResponse.getContentAsByteArray()).isEqualTo("llo w".getBytes(StandardCharsets.UTF_8));

        var readSpans = spans.spans("managed_agent.artifact.read");
        assertThat(readSpans).hasSize(2);

        SpanData fullSpan = readSpans.get(0);
        assertThat(fullSpan.getKind()).isEqualTo(SpanKind.INTERNAL);
        assertThat(fullSpan.getParentSpanId()).isEqualTo(fullCaller);
        assertThat(SpanRecorder.attribute(fullSpan, "managed_agent.artifact_id")).isEqualTo(ARTIFACT_ID);
        assertThat(SpanRecorder.attribute(fullSpan, "managed_agent.publication_id")).isEqualTo(PUBLICATION_ID);
        assertThat(SpanRecorder.attribute(fullSpan, "managed_agent.tenant_id")).isEqualTo(TENANT);
        assertThat(SpanRecorder.attribute(fullSpan, "session.id")).isEqualTo(SESSION);
        assertThat(longAttr(fullSpan, "managed_agent.byte_length")).isEqualTo(PAYLOAD.length);
        assertThat(fullSpan.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);

        SpanData partialSpan = readSpans.get(1);
        assertThat(partialSpan.getParentSpanId()).isEqualTo(partialCaller);
        assertThat(longAttr(partialSpan, "managed_agent.byte_length")).isEqualTo(5L);
        assertThat(partialSpan.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);
    }

    @Test
    void deniedInvalidPreconditionAndRateLimitedReadsEmitNoSpan() throws Exception {
        when(policy.readOriginal(TENANT, ACTOR, WORKSPACE, SESSION)).thenReturn(false);
        assertThatThrownBy(() -> service.content(tenant(), SESSION, ARTIFACT_ID, REVISION,
                null, null, null, new MockHttpServletResponse()))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(403));

        when(policy.readOriginal(TENANT, ACTOR, WORKSPACE, SESSION)).thenReturn(true);
        assertThatThrownBy(() -> service.content(tenant(), SESSION, ARTIFACT_ID, "wrong-rev",
                null, null, null, new MockHttpServletResponse()))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(404));

        assertThatThrownBy(() -> service.content(tenant(), SESSION, ARTIFACT_ID, REVISION,
                null, "\"other\"", null, new MockHttpServletResponse()))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(412));

        // Hold the sole concurrent reader permit so a second request receives 429 before opening a span.
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        when(reader.open(any(), any(), any())).thenAnswer(invocation -> {
            entered.countDown();
            assertThat(release.await(5, TimeUnit.SECONDS)).isTrue();
            return new ByteArrayInputStream(PAYLOAD);
        });
        try (var pool = Executors.newSingleThreadExecutor()) {
            var first = pool.submit(() -> {
                service.content(tenant(), SESSION, ARTIFACT_ID, REVISION,
                        null, null, null, new MockHttpServletResponse());
                return null;
            });
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            assertThatThrownBy(() -> service.content(tenant(), SESSION, ARTIFACT_ID, REVISION,
                    null, null, null, new MockHttpServletResponse()))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            e -> assertThat(e.getStatus()).isEqualTo(429));
            release.countDown();
            first.get(5, TimeUnit.SECONDS);
        }

        // Only the permitted in-flight read emitted a span; 403, 404, 412, and 429 emitted none.
        assertThat(spans.spans("managed_agent.artifact.read")).hasSize(1);
    }

    @Test
    void storageRuntimeAndMidStreamIoFailuresRecordExceptionTypeOnlyAndPartialBytes() {
        when(reader.readRange(any(), anyLong(), anyInt(), any(), any()))
                .thenThrow(new IllegalStateException("secret-oss-bucket-uri"));
        assertThatThrownBy(() -> service.content(tenant(), SESSION, ARTIFACT_ID, REVISION,
                "bytes=0-3", null, null, new MockHttpServletResponse()))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(503));

        when(reader.open(any(), any(), any())).thenReturn(new InputStream() {
            private int calls;

            @Override
            public int read() {
                throw new UnsupportedOperationException();
            }

            @Override
            public int read(byte[] target, int offset, int length) throws IOException {
                if (calls++ == 0) {
                    byte[] chunk = "part".getBytes(StandardCharsets.UTF_8);
                    System.arraycopy(chunk, 0, target, offset, chunk.length);
                    return chunk.length;
                }
                throw new IOException("secret-network-socket-message");
            }
        });
        assertThatThrownBy(() -> service.content(tenant(), SESSION, ARTIFACT_ID, REVISION,
                null, null, null, new MockHttpServletResponse()))
                .isInstanceOf(IOException.class);

        var readSpans = spans.spans("managed_agent.artifact.read");
        assertThat(readSpans).hasSize(2);

        SpanData runtimeError = readSpans.get(0);
        assertThat(runtimeError.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(runtimeError.getStatus().getDescription()).isEmpty();
        assertThat(SpanRecorder.attribute(runtimeError, "error.type")).isEqualTo("IllegalStateException");
        assertThat(longAttr(runtimeError, "managed_agent.byte_length")).isEqualTo(0L);

        SpanData ioError = readSpans.get(1);
        assertThat(ioError.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(ioError.getStatus().getDescription()).isEmpty();
        assertThat(SpanRecorder.attribute(ioError, "error.type")).isEqualTo("IOException");
        assertThat(longAttr(ioError, "managed_agent.byte_length")).isEqualTo(4L);
    }

    @Test
    void defaultNoopTracerStreamsArtifactEquivalently() throws Exception {
        var noopService = new ManagedArtifactService(sessions, results, reader, policy, properties, workspaces);
        when(reader.open(any(), any(), any())).thenReturn(new ByteArrayInputStream(PAYLOAD));
        var response = new MockHttpServletResponse();

        noopService.content(tenant(), SESSION, ARTIFACT_ID, REVISION, null, null, null, response);

        assertThat(response.getStatus()).isEqualTo(200);
        assertThat(response.getContentAsByteArray()).isEqualTo(PAYLOAD);
    }

    private static TenantContext tenant() {
        return new TenantContext(TENANT, ACTOR);
    }

    private static Long longAttr(SpanData span, String key) {
        return span.getAttributes().get(AttributeKey.longKey(key));
    }
}
