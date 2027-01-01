package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.HarnessPoolConnector;
import com.alibaba.qwen.code.managedagent.harness.QwenHostedHarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessBoundary;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.net.BindException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.PORT_CEILING;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.PORT_FLOOR;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.attachment;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.attachmentsOf;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.bootWithFreshPorts;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.camel;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.clearAttachments;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.connectorHolding;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.connectorOwning;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.ephemeralFloor;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.evidenceEvents;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.followingPort;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.kernelPort;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.quote;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.servedEvent;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.windowBelow;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// #14921 R1-2: these two helpers are shared by nine Hosted*IT classes whose
// only lane needs MySQL and the Harness. Pinning them here keeps a wrong edit
// red in the default surefire lane instead of the slowest CI job.
class HostedGateTestSupportTest {
    @Test
    void quoteClosesTheLiteralAndReopensItAroundASingleQuote() {
        assertThat(quote("plain")).isEqualTo("'plain'");
        assertThat(quote("it's")).isEqualTo("'it'\"'\"'s'");
        assertThat(quote("")).isEqualTo("''");
    }

    @Test
    void camelUppercasesTheLetterAfterAnUnderscore() {
        assertThat(camel("foo_bar")).isEqualTo("fooBar");
        assertThat(camel("a_b_c")).isEqualTo("aBC");
        assertThat(camel("plain")).isEqualTo("plain");
    }

    @Test
    void camelKeepsATrailingUnderscoreLiteral() {
        assertThat(camel("foo_")).isEqualTo("foo_");
    }

    // The lookup reads the connector's private field by name; renaming that
    // field turns this red here rather than in five Hosted gate classes.
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void attachmentReturnsTheSessionsRefFromTheConnector(boolean wrapped) {
        var connector = mock(QwenHostedHarnessConnector.class);
        var attachments = new LinkedHashMap<Object, HarnessSessionRef>();
        attachments.put("other", ref("session-b"));
        HarnessSessionRef mine = ref("session-a");
        attachments.put("mine", mine);
        ReflectionTestUtils.setField(connector, "attachments", attachments);

        HarnessConnector source = wrapped ? new SdkHarnessBoundary(connector) : connector;
        assertThat(attachment(source, "session-a")).isSameAs(mine);
        assertThat(attachment(source, "session-c")).isNull();
    }

    // The Spring bean is a decorator, not the connector that owns the map, so
    // the lookup has to walk the delegate chain. Without this the Hosted gates
    // fail in the test-support layer before the row under test runs (#15972).
    @Test
    void attachmentUnwrapsTheBoundaryToTheConnectorThatOwnsTheMap() {
        var connector = mock(QwenHostedHarnessConnector.class);
        var attachments = new LinkedHashMap<Object, HarnessSessionRef>();
        HarnessSessionRef mine = ref("session-a");
        attachments.put("mine", mine);
        ReflectionTestUtils.setField(connector, "attachments", attachments);
        var decorated = new SdkHarnessBoundary(new SdkHarnessBoundary(connector));

        assertThat(attachment(decorated, "session-a")).isSameAs(mine);
        assertThat(attachment(decorated, "session-c")).isNull();
        assertThat(attachmentsOf(decorated)).isSameAs(attachments);
    }

    // The same bean is read for its client one line after its attachment, so
    // resolving the owner has to serve every private read on it, not just the
    // map (#15972 R1-1).
    @Test
    void connectorOwningServesEveryPrivateReadOnTheDecoratedBean() {
        var connector = mock(QwenHostedHarnessConnector.class);
        var attachments = new LinkedHashMap<Object, HarnessSessionRef>();
        attachments.put("mine", ref("session-a"));
        ReflectionTestUtils.setField(connector, "attachments", attachments);
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        ReflectionTestUtils.setField(connector, "client", client);
        var decorated = new SdkHarnessBoundary(new SdkHarnessBoundary(connector));

        assertThat(ReflectionTestUtils.getField(connectorOwning(decorated), "client"))
                .isSameAs(client);
        assertThat(connectorOwning(decorated)).isSameAs(connector);
        assertThat(attachmentsOf(decorated)).isSameAs(attachments);
    }

    // A delegate that is itself null must not become a complaint about a
    // missing target: fall back to the connector we started from, so the error
    // still names the field the caller asked for.
    @Test
    void aNullDelegateStillFailsNamingTheRequestedField() {
        var decorated = new SdkHarnessBoundary(null);

        assertThatThrownBy(() -> attachmentsOf(decorated))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("attachments");
    }

    // findField's type argument matches the declared type exactly, so a
    // decorator that declares its delegate as a concrete connector is only
    // walked past by a name-plus-assignability match. Without this the next
    // such wrapper silently reintroduces #15972 on a green build.
    @Test
    void theWalkFollowsADelegateDeclaredAsAConcreteConnector() {
        var connector = mock(QwenHostedHarnessConnector.class);
        var attachments = new LinkedHashMap<Object, HarnessSessionRef>();
        attachments.put("mine", ref("session-a"));
        ReflectionTestUtils.setField(connector, "attachments", attachments);
        var decorated = new ConcreteTypedBoundary(connector);

        assertThat(connectorOwning(decorated)).isSameAs(connector);
        assertThat(attachmentsOf(decorated)).isSameAs(attachments);
    }

    // A chain whose leaf owns neither field — the pooled connector is shaped
    // like this — must stop at the leaf, so the caller still gets the error
    // naming the missing field rather than a NullPointerException from
    // dereferencing past the end.
    @Test
    void aChainThatOwnsNoMapStopsAndStillNamesTheMissingField() {
        var leaf = new UnavailableHarnessConnector();
        var decorated = new SdkHarnessBoundary(leaf);

        assertThat(connectorOwning(decorated)).isSameAs(leaf);
        assertThatThrownBy(() -> attachmentsOf(decorated))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("attachments");
    }

    @Test
    void pullPoolChannelsResolveAttachmentsHoldingConnectorAndClearAcrossChannels() {
        var pool = mock(HarnessPoolConnector.class);
        var leafA = mock(QwenHostedHarnessConnector.class);
        var leafB = mock(QwenHostedHarnessConnector.class);
        var mapA = new LinkedHashMap<Object, HarnessSessionRef>();
        var mapB = new LinkedHashMap<Object, HarnessSessionRef>();
        HarnessSessionRef refA = ref("session-a");
        HarnessSessionRef refB = ref("session-b");
        mapA.put("k-a", refA);
        mapB.put("k-b", refB);
        ReflectionTestUtils.setField(leafA, "attachments", mapA);
        ReflectionTestUtils.setField(leafB, "attachments", mapB);
        record FakeChannel(QwenHostedHarnessConnector connector) { }
        var channels = new LinkedHashMap<Object, Object>();
        channels.put("a", new FakeChannel(leafA));
        channels.put("b", new FakeChannel(leafB));
        ReflectionTestUtils.setField(pool, "channels", channels);
        var decorated = new SdkHarnessBoundary(pool);

        assertThat(connectorOwning(decorated)).isSameAs(pool);
        assertThat(attachment(decorated, "session-a")).isSameAs(refA);
        assertThat(attachment(decorated, "session-b")).isSameAs(refB);
        assertThat(attachment(decorated, "session-c")).isNull();
        assertThat(connectorHolding(decorated, "session-b")).isSameAs(leafB);
        assertThat(connectorHolding(decorated, "session-c")).isSameAs(pool);

        clearAttachments(decorated);
        assertThat(mapA).isEmpty();
        assertThat(mapB).isEmpty();
        assertThat(attachment(decorated, "session-a")).isNull();
    }

    // Declares its delegate as the concrete connector, not the interface.
    private static final class ConcreteTypedBoundary
            extends UnavailableHarnessConnector {
        private final QwenHostedHarnessConnector delegate;

        ConcreteTypedBoundary(QwenHostedHarnessConnector delegate) {
            this.delegate = delegate;
        }
    }

    // The boot retry's only consumer is the deep MySQL lane; pin its contract
    // here so a wrong edit goes red in the default surefire lane instead.
    @Test
    void successfulBootProbesOnceAndBootsOnce() {
        ConfigurableApplicationContext context = mock(ConfigurableApplicationContext.class);
        List<String> events = new ArrayList<>();

        ConfigurableApplicationContext result =
                bootWithFreshPorts(
                        () -> events.add("probe"),
                        () -> {
                            events.add("boot");
                            return context;
                        });

        assertThat(result).isSameAs(context);
        assertThat(events).containsExactly("probe", "boot");
    }

    @Test
    void bindConflictRetriesWithAProbeBeforeEachAttempt() {
        List<String> events = new ArrayList<>();
        AtomicInteger boots = new AtomicInteger();

        bootWithFreshPorts(
                () -> events.add("probe"),
                () -> {
                    events.add("boot");
                    if (boots.incrementAndGet() < 3) {
                        throw bindConflict();
                    }
                    return null;
                });

        assertThat(events)
                .containsExactly("probe", "boot", "probe", "boot", "probe", "boot");
    }

    @Test
    void bindExceptionDeepInTheCauseChainStillRetries() {
        List<String> events = new ArrayList<>();
        AtomicInteger boots = new AtomicInteger();

        bootWithFreshPorts(
                () -> events.add("probe"),
                () -> {
                    events.add("boot");
                    if (boots.incrementAndGet() == 1) {
                        throw new RuntimeException(
                                "unsatisfied dependency",
                                new IllegalStateException(
                                        "broker start",
                                        new UncheckedIOException(
                                                new BindException(
                                                        "Address already in use"))));
                    }
                    return null;
                });

        assertThat(events).containsExactly("probe", "boot", "probe", "boot");
    }

    @Test
    void thirdBindConflictIsRethrownInsteadOfLooping() {
        AtomicInteger probes = new AtomicInteger();
        List<RuntimeException> thrown = new ArrayList<>();
        Supplier<ConfigurableApplicationContext> boot =
                () -> {
                    RuntimeException error = bindConflict();
                    thrown.add(error);
                    throw error;
                };

        assertThatThrownBy(() -> bootWithFreshPorts(() -> probes.incrementAndGet(), boot))
                .isSameAs(thrown.get(2));
        assertThat(probes).hasValue(3);
        assertThat(thrown).hasSize(3);
    }

    @Test
    void nonBindFailureIsRethrownOnTheFirstAttempt() {
        AtomicInteger probes = new AtomicInteger();
        AtomicInteger boots = new AtomicInteger();
        RuntimeException failure = new IllegalStateException("not a bind conflict");

        assertThatThrownBy(
                        () ->
                                bootWithFreshPorts(
                                        () -> probes.incrementAndGet(),
                                        () -> {
                                            boots.incrementAndGet();
                                            throw failure;
                                        }))
                .isSameAs(failure);
        assertThat(probes).hasValue(1);
        assertThat(boots).hasValue(1);
    }

    @Test
    void probeFailureIsNotRetried() {
        AtomicInteger probes = new AtomicInteger();
        AtomicInteger boots = new AtomicInteger();
        RuntimeException failure =
                new UncheckedIOException("probe failed", new java.io.IOException());

        assertThatThrownBy(
                        () ->
                                bootWithFreshPorts(
                                        () -> {
                                            probes.incrementAndGet();
                                            throw failure;
                                        },
                                        () -> {
                                            boots.incrementAndGet();
                                            return null;
                                        }))
                .isSameAs(failure);
        assertThat(probes).hasValue(1);
        assertThat(boots).hasValue(0);
    }

    // Every Hosted IT reserves its advertised ports here. The window has to
    // stay below the ephemeral ranges, where the kernel never picks a port on
    // its own, and the counter must not hand a number out twice.
    @Test
    void reservePortHandsOutDistinctPortsBelowTheEphemeralRanges() {
        AtomicInteger next = new AtomicInteger(randomStart());
        List<Integer> ports = new ArrayList<>();
        for (int i = 0; i < 200; i++) {
            ports.add(reservePort(next));
        }

        assertThat(ports).doesNotHaveDuplicates().allSatisfy(port -> assertThat(port)
                .isGreaterThanOrEqualTo(PORT_FLOOR).isLessThan(PORT_CEILING));
        assertThat(PORT_FLOOR).isGreaterThanOrEqualTo(1024);
        assertThat(PORT_CEILING).isLessThanOrEqualTo(32_768);
    }

    // The fork-wide entry point draws from the window only where the window
    // lies below this host's ephemeral range, and never repeats a number
    // back to back either way.
    @Test
    void reservePortUsesTheWindowOnlyBelowThisHostsEphemeralRange() throws Exception {
        Path proc = Path.of("/proc/sys/net/ipv4/ip_local_port_range");
        int floor = ephemeralFloor(proc);
        if (Files.isReadable(proc)) {
            // procfs files report size 0; the floor must come from the whole line.
            assertThat(floor).isEqualTo(Integer.parseInt(
                    Files.readAllLines(proc).get(0).trim().split("\\s+")[0]));
        }
        int first = reservePort();
        int second = reservePort();

        assertThat(second).isNotEqualTo(first);
        if (floor >= PORT_CEILING) {
            assertThat(List.of(first, second)).allSatisfy(port -> assertThat(port)
                    .isGreaterThanOrEqualTo(PORT_FLOOR).isLessThan(PORT_CEILING));
        } else {
            assertThat(List.of(first, second)).allSatisfy(port -> assertThat(port)
                    .isGreaterThanOrEqualTo(floor));
        }
    }

    @Test
    void reservePortSkipsANumberSomeoneElseListensOn() throws Exception {
        AtomicInteger next = new AtomicInteger(reservePort(new AtomicInteger(randomStart())));
        int held = next.get();

        try (ServerSocket listener = new ServerSocket(held, 0, InetAddress.getByName("127.0.0.1"))) {
            int port = reservePort(next);

            assertThat(port).isNotEqualTo(held);
            assertThat(next).hasValue(followingPort(port));
        }
    }

    // The fallback asks the kernel, which can repeat a number once its probe
    // has closed.
    @Test
    void kernelPortSkipsANumberAlreadyHandedOut() {
        Set<Integer> handedOut = new HashSet<>(Set.of(40_001));
        Iterator<Integer> kernel = List.of(40_001, 40_003, 40_003, 40_005).iterator();

        assertThat(kernelPort(handedOut, kernel::next)).isEqualTo(40_003);
        assertThat(kernelPort(handedOut, kernel::next)).isEqualTo(40_005);
        assertThat(handedOut).containsExactlyInAnyOrder(40_001, 40_003, 40_005);
    }

    @Test
    void ephemeralFloorReadsTheLowBoundAndDefaultsToNone(@TempDir Path directory) throws Exception {
        Path range = directory.resolve("ip_local_port_range");

        Files.writeString(range, "32768\t60999\n");
        assertThat(ephemeralFloor(range)).isEqualTo(32_768);
        Files.writeString(range, "1024 65535\n");
        assertThat(ephemeralFloor(range)).isEqualTo(1024);
        Files.writeString(range, "unreadable\n");
        assertThat(ephemeralFloor(range)).isEqualTo(Integer.MAX_VALUE);
        assertThat(ephemeralFloor(directory.resolve("absent"))).isEqualTo(Integer.MAX_VALUE);
    }

    @Test
    void theWindowIsUsedOnlyWhenTheEphemeralRangeStartsAtOrAboveItsCeiling() {
        assertThat(windowBelow(32_768)).isTrue();
        assertThat(windowBelow(PORT_CEILING)).isTrue();
        assertThat(windowBelow(PORT_CEILING - 1)).isFalse();
        assertThat(windowBelow(1024)).isFalse();
        assertThat(windowBelow(Integer.MAX_VALUE)).isTrue();
    }

    @Test
    void followingPortWrapsFromTheCeilingBackToTheFloor() {
        assertThat(followingPort(PORT_FLOOR)).isEqualTo(PORT_FLOOR + 1);
        assertThat(followingPort(PORT_CEILING - 2)).isEqualTo(PORT_CEILING - 1);
        assertThat(followingPort(PORT_CEILING - 1)).isEqualTo(PORT_FLOOR);
    }

    @Test
    void servedEventFormatsPublicAndWebShellRowsAndOmitsNullColumns()
            throws Exception {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("schema_version", 1);
        row.put("projection_version", 2);
        row.put("sequence_id", 3L);
        row.put("event_id", "evt-3");
        row.put("session_id", "sess-1");
        row.put("turn_id", "turn-1");
        row.put("item_id", null);
        row.put("content_part_id", null);
        row.put("event_type", "turn.completed");
        row.put("gmt_create", new Timestamp(1_700_000_005_678L));
        row.put("data_json", "{\"status\":\"completed\"}");
        row.put("is_terminal", 1);

        JsonNode pub = servedEvent(row, "public");
        assertThat(pub.path("schema_version").asInt()).isEqualTo(1);
        assertThat(pub.path("projection_version").asInt()).isEqualTo(2);
        assertThat(pub.path("sequence").asLong()).isEqualTo(3L);
        assertThat(pub.path("created_at").asLong()).isEqualTo(1_700_000_005L);
        assertThat(pub.path("terminal").asBoolean()).isTrue();
        assertThat(pub.path("data").path("status").asText())
                .isEqualTo("completed");
        assertThat(pub.has("item_id")).isFalse();
        assertThat(pub.has("content_part_id")).isFalse();

        row.put("gmt_create", 1_700_000_005_678L);
        row.put("is_terminal", Boolean.FALSE);
        JsonNode web = servedEvent(row, "webshell");
        assertThat(web.path("schemaVersion").asInt()).isEqualTo(1);
        assertThat(web.path("projectionVersion").asInt()).isEqualTo(2);
        assertThat(web.path("eventId").asText()).isEqualTo("evt-3");
        assertThat(web.path("createdAt").asLong())
                .isEqualTo(1_700_000_005_678L);
        assertThat(web.path("terminal").asBoolean()).isFalse();
        assertThat(web.has("itemId")).isFalse();
    }

    @Test
    void evidenceEventsReadsMatchingJsonlEntriesAndHandlesMissingFile(
            @TempDir Path directory) throws Exception {
        Path evidence = directory.resolve("processes.jsonl");
        assertThat(evidenceEvents(evidence, "hook.call")).isEmpty();

        Files.writeString(evidence, "{\"event\":\"hook.call\",\"n\":1}\n"
                + "{\"event\":\"hook.deny\",\"n\":2}\n"
                + "{\"event\":\"hook.call\",\"n\":3}\n");

        List<JsonNode> calls = evidenceEvents(evidence, "hook.call");
        assertThat(calls).extracting(node -> node.path("n").asInt())
                .containsExactly(1, 3);
        assertThat(evidenceEvents(evidence, "other")).isEmpty();
    }

    @ParameterizedTest
    @ValueSource(strings = {"public", "webshell"})
    void streamGapObserverResumesAcrossACutAndMatchesTheLedger(
            String surface, @TempDir Path directory) throws Exception {
        ObjectMapper json = new ObjectMapper();
        List<Map<String, Object>> ledgerRows = List.of(
                ledgerRow(1L, "item.tool_call.updated", false),
                ledgerRow(2L, "turn.completed", true));
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        when(jdbc.queryForList(anyString(), eq("tenant-1"), eq("sess-1")))
                .thenReturn(ledgerRows);
        when(jdbc.queryForList(anyString(), eq("tenant-1")))
                .thenReturn(List.of());
        Files.writeString(directory.resolve("extra.log"), "harness-log");

        List<String> seenRequests = new CopyOnWriteArrayList<>();
        List<String> seenQueries = new CopyOnWriteArrayList<>();
        AtomicBoolean ignoreCursor = new AtomicBoolean();
        AtomicReference<Throwable> serverFailure = new AtomicReference<>();
        HttpServer server = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try {
                assertThat(exchange.getRequestHeaders()
                        .getFirst("X-Qwen-Tenant-Id")).isEqualTo("tenant-1");
                assertThat(exchange.getRequestHeaders()
                        .getFirst("X-Qwen-Actor-Id")).isEqualTo("actor");
                assertThat(exchange.getRequestHeaders()
                        .getFirst("Accept")).isEqualTo("text/event-stream");
                long after = 0;
                if ("public".equals(surface)) {
                    assertThat(exchange.getRequestMethod()).isEqualTo("GET");
                    String uri = exchange.getRequestURI().toString();
                    assertThat(uri).isIn(
                            "/v1/agents/sessions/sess-1/events?stream=true",
                            "/v1/agents/sessions/sess-1/events?stream=true&after=0");
                    seenQueries.add(exchange.getRequestURI().getRawQuery());
                    String header = exchange.getRequestHeaders()
                            .getFirst("Last-Event-ID");
                    if (header != null) {
                        after = Long.parseLong(header);
                    }
                } else {
                    assertThat(exchange.getRequestMethod()).isEqualTo("POST");
                    assertThat(exchange.getRequestURI().toString())
                            .isEqualTo("/api/agent/web-shell/v1/events/stream");
                    JsonNode body = json.readTree(exchange.getRequestBody());
                    assertThat(body.path("sessionId").asText())
                            .isEqualTo("sess-1");
                    after = body.path("afterSequence").asLong();
                }
                seenRequests.add(exchange.getRequestMethod() + ":" + after);
                exchange.getResponseHeaders().set("Content-Type",
                        "text/event-stream");
                exchange.sendResponseHeaders(200, 0);
                try (OutputStream out = exchange.getResponseBody()) {
                    for (Map<String, Object> row : ledgerRows) {
                        long seq = ((Number) row.get("sequence_id"))
                                .longValue();
                        boolean send = ignoreCursor.get()
                                || (seq > after && (after > 0 || seq == 1L));
                        if (send) {
                            JsonNode frame = servedEvent(row, surface);
                            String sse = "id: " + seq + "\nevent: "
                                    + frame.path("type").asText() + "\ndata: "
                                    + json.writeValueAsString(frame) + "\n\n";
                            out.write(sse.getBytes(StandardCharsets.UTF_8));
                            out.flush();
                        }
                    }
                }
            } catch (Throwable error) {
                serverFailure.compareAndSet(null, error);
            }
        });
        server.start();
        HostedStreamGapSupport driver = new HostedStreamGapSupport("test",
                "TEST_EVIDENCE", "tenant-1", json, new CopyOnWriteArrayList<>(),
                new AtomicReference<>());
        driver.attachForTest(server.getAddress().getPort(), jdbc, directory);
        Path evidenceDir = directory.resolve("evidence-" + surface);
        try {
            HostedStreamGapSupport.Observer cut = driver.openObserver(surface,
                    "sess-1", 0);
            cut.awaitFirstFrame();
            cut.awaitFrameType("item.tool_call.updated");
            cut.abort();
            assertThat(cut.lastSequence()).isEqualTo(1L);

            HostedStreamGapSupport.Observer resumed = driver.openObserver(
                    surface, "sess-1", cut.lastSequence(), "public".equals(surface));
            resumed.awaitFrameMatching(frame -> "turn.completed"
                    .equals(frame.path("type").asText()));
            resumed.awaitSequenceAtLeast(2L);
            assertThat(resumed.frames()).hasSize(1);
            List<JsonNode> view = resumed.continueFrom(cut, "sess-1");
            assertThat(view).hasSize(2);
            assertThat(view.getFirst().path("type").asText())
                    .isEqualTo("item.tool_call.updated");
            assertThat(view.getLast().path("type").asText())
                    .isEqualTo("turn.completed");
            String expectedMethod = "public".equals(surface) ? "GET" : "POST";
            assertThat(seenRequests).containsExactly(
                    expectedMethod + ":0", expectedMethod + ":1");

            // A server that ignores the resume cursor replays seq=1 and
            // fails continueFrom immediately on the duplicate sequence.
            ignoreCursor.set(true);
            HostedStreamGapSupport.Observer duplicate = driver.openObserver(
                    surface, "sess-1", cut.lastSequence());
            assertThatThrownBy(() -> duplicate.continueFrom(cut, "sess-1"))
                    .isInstanceOf(AssertionError.class)
                    .hasMessageContaining("no gap, no duplicate");
            assertThat(serverFailure.get()).isNull();
            if ("public".equals(surface)) {
                assertThat(seenQueries)
                        .as("only the resume sends the conflicting after=0")
                        .containsExactly("stream=true",
                                "stream=true&after=0", "stream=true");
            }
        } finally {
            driver.stop(evidenceDir, List.of("extra.log"), null, null, null);
            server.stop(0);
        }
        assertThat(evidenceDir.resolve("frames.json")).isRegularFile();
        assertThat(evidenceDir.resolve("events.json")).isRegularFile();
        assertThat(evidenceDir.resolve("model-requests.json")).isRegularFile();
        assertThat(Files.readString(evidenceDir.resolve("extra.log")))
                .isEqualTo("harness-log");
    }

    private static Map<String, Object> ledgerRow(long seq, String type,
            boolean terminal) {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("schema_version", 1);
        row.put("projection_version", 1);
        row.put("sequence_id", seq);
        row.put("event_id", "evt-" + seq);
        row.put("session_id", "sess-1");
        row.put("turn_id", "turn-1");
        row.put("item_id", null);
        row.put("content_part_id", null);
        row.put("event_type", type);
        row.put("gmt_create", 1_700_000_000_000L + seq * 1000L);
        row.put("data_json", "{}");
        row.put("is_terminal", terminal);
        return row;
    }

    private static int randomStart() {
        return PORT_FLOOR + ThreadLocalRandom.current().nextInt(PORT_CEILING - PORT_FLOOR);
    }

    private static RuntimeException bindConflict() {
        return new RuntimeException("boot failed", new BindException("Address already in use"));
    }

    private static HarnessSessionRef ref(String sessionId) {
        HarnessSessionRef ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessSessionId()).thenReturn(sessionId);
        return ref;
    }
}
