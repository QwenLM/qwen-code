package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SpanRecorder;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.harness.PackagePreparationLinks;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.TraceContext;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessRequestStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.HarnessContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Holder;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.SharedContract;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Request;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class LinkedPackagePreparationTraceTest {
    private static final String TENANT = "tenant-1";
    private static final String TRACE_ID = "7b8f2a109c3e45d1a6f7890bcdef1234";
    private static final String PARENT_SPAN_ID = "1234567890abcdef";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final byte[] SOURCE = "source archive bytes".getBytes(StandardCharsets.UTF_8);
    private static final byte[] ARCHIVE = "prepared archive bytes".getBytes(StandardCharsets.UTF_8);

    private final ExecutorService pollers = Executors.newSingleThreadExecutor();
    private final MemoryObjects objects = new MemoryObjects();
    private TransactionTemplate tx;
    private JdbcHarnessRequestStore requests;
    private HolderWaits waits;
    private SpanRecorder spans;

    @BeforeEach
    void setup() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:linked-prep-trace-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        requests = new JdbcHarnessRequestStore(jdbc);
        waits = new HolderWaits(new JdbcHarnessPlacementStore(jdbc), () -> requests);
        spans = new SpanRecorder();
    }

    @AfterEach
    void stop() {
        pollers.shutdownNow();
        waits.close();
    }

    @Test
    void prepareTracesClientSpanInjectsTraceHeadersAndRecordsSourceByteLength() throws Exception {
        AtomicReference<Map<String, String>> deliveredHeaders = new AtomicReference<>();
        Future<Request> received = poller(item -> {
            deliveredHeaders.set(PackagePreparationLinks.headers(item.exchange().headers(), "boot-x"));
            objects.put(body(item).at("/archive/url").asText(), "PUT", ARCHIVE);
            return new Reply(201, Map.of(), json(Map.of(
                    "packageDigest", DigestUtils.sha256Hex(ARCHIVE),
                    "byteLength", ARCHIVE.length,
                    "manifest", Map.of("name", "demo"))));
        });

        var preparation = new LinkedPackagePreparation(requests, objects, waits, () -> {},
                60_000, () -> spans.tracer);
        TraceContext inbound = TraceContext.parse("00-" + TRACE_ID + "-" + PARENT_SPAN_ID + "-01", "vendor=pkg");
        String callerId = spans.tracer.spanBuilder("http-import").parent(inbound).call(span -> {
            try (var prepared = preparation.prepare(metadata(), new ByteArrayInputStream(SOURCE))) {
                assertThat(prepared.archive().readAllBytes()).isEqualTo(ARCHIVE);
            } catch (java.io.IOException error) {
                throw new AssertionError(error);
            }
            return span.traceContext().orElseThrow().spanId();
        });

        Request request = received.get(5, TimeUnit.SECONDS);
        SpanData prepSpan = singleSpan();
        assertThat(prepSpan.getKind()).isEqualTo(SpanKind.CLIENT);
        assertThat(prepSpan.getTraceId()).isEqualTo(TRACE_ID);
        assertThat(prepSpan.getParentSpanId()).isEqualTo(callerId);
        assertThat(SpanRecorder.attribute(prepSpan, "managed_agent.package.action")).isEqualTo("prepare");
        assertThat(SpanRecorder.attribute(prepSpan, "managed_agent.tenant_id")).isEqualTo(TENANT);
        assertThat(SpanRecorder.attribute(prepSpan, "managed_agent.request_id")).isEqualTo(request.requestId());
        assertThat(longAttr(prepSpan, "managed_agent.byte_length")).isEqualTo(SOURCE.length);
        assertThat(longAttr(prepSpan, "http.response.status_code")).isEqualTo(201L);
        assertThat(prepSpan.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);

        assertThat(deliveredHeaders.get()).containsEntry(
                TraceContext.TRACEPARENT, "00-" + TRACE_ID + "-" + prepSpan.getSpanId() + "-01");
        assertThat(deliveredHeaders.get()).containsEntry(TraceContext.TRACESTATE, "vendor=pkg");
        assertThat(deliveredHeaders.get()).containsEntry("X-Qwen-Harness-Boot-Id", "boot-x");
    }

    @Test
    void harnessPoolConnectorAppliesTracerEvenWhenConfiguredAfterUsePackagePreparationLinks() throws Exception {
        var placements = placementStore();
        try (var pool = new HarnessPoolConnector(settings(), placements, requests,
                () -> mock(QwenHostedHarnessConnector.class), null, false, System::nanoTime)) {
            String boot = UUID.randomUUID().toString();
            pool.recordHolderPoller("inst-1", boot, capabilities("inst-1", boot,
                    "event-ingest/1", "managed-package-preparation/1", PackagePreparationLinks.FEATURE));
            // Configure links BEFORE configuring tracer (reverse of HarnessConfiguration order).
            pool.usePackagePreparationLinks(objects, 60_000);
            pool.configureTracer(spans.tracer);

            // Poll only once the request can exist: setup above must not consume the poll budget.
            Future<Request> received = poller(item -> new Reply(200, Map.of(), json(Map.of("files", List.of()))));
            Map<String, Object> result = pool.inspectPackage(metadata(), new ByteArrayInputStream(SOURCE));
            assertThat(result).containsKey("files");

            Request request = received.get(5, TimeUnit.SECONDS);
            SpanData span = singleSpan();
            assertThat(SpanRecorder.attribute(span, "managed_agent.package.action")).isEqualTo("inspect");
            assertThat(longAttr(span, "http.response.status_code")).isEqualTo(200L);
            assertThat(longAttr(span, "managed_agent.byte_length")).isEqualTo(SOURCE.length);
            assertThat(request.exchange().headers().get(TraceContext.TRACEPARENT))
                    .endsWith("-" + span.getSpanId() + "-01");
        }
    }

    @Test
    void refusalStorageFailureAndPreExpiredDeadlineHandleErrorsAndSkipsCleanly() {
        var preparation = new LinkedPackagePreparation(requests, objects, waits, () -> {},
                60_000, () -> spans.tracer);

        // Pre-expired caller deadline emits no span.
        assertThatThrownBy(() -> preparation.prepare(metadata(), new ByteArrayInputStream(SOURCE),
                Instant.now().minusSeconds(1)))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(504));
        assertThat(spans.spans("managed_agent.package.prepare")).isEmpty();

        // Poller HTTP refusal records HarnessHttpFailure type only without leaking body text.
        poller(item -> new Reply(400, Map.of(), json(Map.of(
                "code", "managed_package_preparation_failed",
                "reasons", List.of("secret-extension-hook-detail")))));
        assertThatThrownBy(() -> preparation.preview(metadata(), new ByteArrayInputStream(SOURCE)))
                .isInstanceOf(HarnessHttpFailure.class);

        // Storage PUT failure records ManagedAgentException type only and still carries staged byte_length.
        objects.putFailure = new ToolPublicationStorageException(ToolPublicationStorageException.Reason.FAILURE,
                new IllegalStateException("secret-oss-endpoint"));
        assertThatThrownBy(() -> preparation.inspect(metadata(), new ByteArrayInputStream(SOURCE)))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(503));

        List<SpanData> recorded = spans.spans("managed_agent.package.prepare");
        assertThat(recorded).hasSize(2);

        SpanData refusal = recorded.get(0);
        assertThat(SpanRecorder.attribute(refusal, "managed_agent.package.action")).isEqualTo("preview");
        assertThat(longAttr(refusal, "http.response.status_code")).isEqualTo(400L);
        assertThat(longAttr(refusal, "managed_agent.byte_length")).isEqualTo(SOURCE.length);
        assertThat(refusal.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(refusal.getStatus().getDescription()).isEmpty();
        assertThat(SpanRecorder.attribute(refusal, "error.type")).isEqualTo("HarnessHttpFailure");

        SpanData storageError = recorded.get(1);
        assertThat(SpanRecorder.attribute(storageError, "managed_agent.package.action")).isEqualTo("inspect");
        assertThat(longAttr(storageError, "managed_agent.byte_length")).isEqualTo(SOURCE.length);
        assertThat(storageError.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(storageError.getStatus().getDescription()).isEmpty();
        assertThat(SpanRecorder.attribute(storageError, "error.type")).isEqualTo("ManagedAgentException");
    }

    @Test
    void defaultNoopTracerOmitsTraceHeadersAndPreparesEquivalently() throws Exception {
        Future<Request> received = poller(item -> {
            objects.put(body(item).at("/archive/url").asText(), "PUT", ARCHIVE);
            return new Reply(201, Map.of(), json(Map.of(
                    "packageDigest", DigestUtils.sha256Hex(ARCHIVE),
                    "byteLength", ARCHIVE.length,
                    "manifest", Map.of("name", "demo"))));
        });

        var noop = new LinkedPackagePreparation(requests, objects, waits, () -> {}, 60_000);
        try (var prepared = noop.prepare(metadata(), new ByteArrayInputStream(SOURCE))) {
            assertThat(prepared.archive().readAllBytes()).isEqualTo(ARCHIVE);
        }
        Request request = received.get(5, TimeUnit.SECONDS);
        assertThat(request.exchange().headers()).doesNotContainKeys(TraceContext.TRACEPARENT, TraceContext.TRACESTATE);
    }

    private SpanData singleSpan() {
        List<SpanData> found = spans.spans("managed_agent.package.prepare");
        assertThat(found).hasSize(1);
        return found.getFirst();
    }

    private Future<Request> poller(Function<Request, Reply> answer) {
        var links = new PackagePreparationLinks(objects);
        return pollers.submit(() -> {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (System.nanoTime() < deadline) {
                List<Request> delivered = tx.execute(status -> requests.deliverUnaddressed("boot-x", 1));
                if (!delivered.isEmpty()) {
                    Request stored = delivered.getFirst();
                    var item = new Request(stored.tenantId(), null, stored.requestId(), 0, stored.deadline(),
                            new Exchange(stored.exchange().method(), stored.exchange().path(),
                                    stored.exchange().headers(),
                                    links.restore(stored.requestId(), stored.exchange().path(),
                                            stored.exchange().body(), stored.deadline())));
                    Reply reply = answer.apply(item);
                    Boolean replied = tx.execute(status -> requests.reply(TENANT, stored.requestId(), "boot-x", reply));
                    assertThat(replied).isTrue();
                    assertThat(requests.find(TENANT, stored.requestId()).state()).isEqualTo(State.ANSWERED);
                    return item;
                }
                Thread.sleep(20);
            }
            throw new AssertionError("No package preparation was queued");
        });
    }

    private static Map<String, Object> metadata() {
        return Map.of("tenantId", TENANT, "workspaceId", "workspace-1", "actorKey", "a".repeat(64),
                "input", Map.of("sourceKind", "extension"));
    }

    private static JsonNode body(Request item) {
        try {
            return JSON.readTree(item.exchange().body());
        } catch (java.io.IOException invalid) {
            throw new AssertionError(invalid);
        }
    }

    private static byte[] json(Object value) {
        try {
            return JSON.writeValueAsBytes(value);
        } catch (java.io.IOException invalid) {
            throw new AssertionError(invalid);
        }
    }

    private static Long longAttr(SpanData span, String key) {
        return span.getAttributes().get(AttributeKey.longKey(key));
    }

    private static ManagedAgentProperties settings() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        properties.getSessionStore().setBindingKey("binding-key-".repeat(4));
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setWorkspaceId("workspace-1");
        return properties;
    }

    private static byte[] capabilities(String instance, String boot, String... features) {
        String featureJson = "\"" + String.join("\",\"", features) + "\"";
        return ("{\"v\":1,\"features\":[\"hosted_harness_private_v1\",\"managed_session_journal_delta_v1\"],"
                + "\"transports\":[\"rest\"],\"hostedHarness\":{\"protocolVersions\":{\"current\":1,"
                + "\"supported\":[1]},\"bootId\":\"" + boot + "\",\"instanceId\":\"" + instance + "\","
                + "\"capabilityDigest\":\"" + DIGEST + "\",\"lifecycleV2Profiles\":[],"
                + "\"features\":[" + featureJson + "]}}").getBytes(StandardCharsets.UTF_8);
    }

    private static JdbcHarnessPlacementStore placementStore() {
        var placements = mock(JdbcHarnessPlacementStore.class);
        when(placements.holder(anyString(), anyString())).thenReturn(new Holder(null, false, false));
        var stored = new AtomicReference<SharedContract>();
        when(placements.findContract(anyString())).thenAnswer(call -> stored.get());
        when(placements.observeContract(anyString(), any(HarnessContract.class), anyLong())).thenAnswer(call -> {
            HarnessContract offered = call.getArgument(1);
            return stored.updateAndGet(current -> current != null
                    ? current
                    : new SharedContract(offered, "h".repeat(64), 1L, true));
        });
        return placements;
    }

    private static final class MemoryObjects implements ToolPublicationObjectStore {
        private final Map<String, byte[]> objects = new ConcurrentHashMap<>();
        private RuntimeException putFailure;

        @Override
        public void putIfAbsent(String key, byte[] bytes) {
            if (putFailure != null) {
                throw putFailure;
            }
            objects.putIfAbsent(key, bytes.clone());
        }

        @Override
        public URI presign(String key, String method, Instant expiresAt) {
            return URI.create("mem://" + method + "/" + key);
        }

        @Override
        public InputStream open(String key) {
            byte[] bytes = objects.get(key);
            if (bytes == null) {
                throw new IllegalStateException("missing " + key);
            }
            return new ByteArrayInputStream(bytes);
        }

        @Override
        public InputStream openRange(String key, long offset, long length, Runnable guard) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void deleteIfPresent(String key) {
            objects.remove(key);
        }

        @Override
        public void validateConfiguration() {
        }

        void put(String url, String method, byte[] bytes) {
            String prefix = "mem://" + method + "/";
            assertThat(url).startsWith(prefix);
            objects.put(url.substring(prefix.length()), bytes);
        }
    }
}
