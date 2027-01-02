package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.DisabledIfSystemProperty;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.LongAdder;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;

class HostedProcessCrashIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final List<String> CASES = List.of("harness-prepare", "harness-start", "harness-unknown",
            "harness-result", "spring-kill", "worker-kill", "worker-stop", "recovery-settlement");
    private enum EventDelivery { INGEST, CANCEL }
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;

    @Test
    @Timeout(420)
    void processCrashesNeverReplayHostedToolsOnMySql() throws Exception {
        assertThat(required("mysql.url")).startsWith("jdbc:mysql:");
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        var source = new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                System.getProperty("mysql.password", ""));
        Properties timeouts = new Properties();
        timeouts.setProperty("connectTimeout", "5000");
        timeouts.setProperty("socketTimeout", "10000");
        source.setConnectionProperties(timeouts);
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        jdbc.setQueryTimeout(10);
        var database = jdbc.queryForMap("SELECT VERSION() AS version, @@version_comment AS engine");
        try (var connection = source.getConnection()) {
            assertThat(connection.getMetaData().getDatabaseProductName())
                    .containsAnyOf("MySQL", "MariaDB");
        }
        System.out.println("FG6C_DATABASE " + JSON.writeValueAsString(database));
        String selected = System.getProperty("qwen.fg6c.case");
        if ("coordinator-only".equals(selected)) {
            return;
        }
        if (selected != null) {
            assertThat(CASES).contains(selected);
        }
        for (String fault : selected == null ? CASES : List.of(selected)) {
            try (Fixture fixture = new Fixture(jdbc, fault)) {
                fixture.run();
            }
        }
    }

    @Test
    @Timeout(180)
    void coordinatorRestartReattachesTheResidentTurnOnMySql() throws Exception {
        String selected = System.getProperty("qwen.fg6c.case");
        if (selected != null && !"coordinator-only".equals(selected)) {
            return;
        }
        assertThat(required("mysql.url")).startsWith("jdbc:mysql:");
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        var source = new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                System.getProperty("mysql.password", ""));
        Properties timeouts = new Properties();
        timeouts.setProperty("connectTimeout", "5000");
        timeouts.setProperty("socketTimeout", "10000");
        source.setConnectionProperties(timeouts);
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        jdbc.setQueryTimeout(10);
        try (var fixture = new CoordinatorRestartFixture(jdbc, "coordinator-only")) {
            fixture.run();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @DisabledIfSystemProperty(named = "qwen.fg6c.case", matches = ".+")
    @Timeout(210)
    void harnessIngestResumesPublicSseAfterAdmittingJavaDiesAndAckIsLostOnMySql(boolean retract) throws Exception {
        try (var ingest = new CoordinatorRestartFixture(eventIngestDatabase(), "ingest-failover")) {
            ingest.runEventDelivery(EventDelivery.INGEST, retract);
        }
    }

    @Test
    @DisabledIfSystemProperty(named = "qwen.fg6c.case", matches = ".+")
    @Timeout(150)
    void replicaCancelsHarnessOwnedTurnOnceAfterAdmittingJavaDiesOnMySql() throws Exception {
        try (var fixture = new CoordinatorRestartFixture(eventIngestDatabase(), "ingest-cancel")) {
            fixture.runEventDelivery(EventDelivery.CANCEL, false);
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @DisabledIfSystemProperty(named = "qwen.fg6c.case", matches = ".+")
    @Timeout(120)
    void replicaRecoversTheTurnAfterHarnessDeathOnMySql(boolean beforeIngest) throws Exception {
        try (var fixture = new CoordinatorRestartFixture(eventIngestDatabase(), "ingest-harness-death")) {
            fixture.runHarnessRecovery(beforeIngest);
        }
    }

    @Test
    @DisabledIfSystemProperty(named = "qwen.fg6c.case", matches = ".+")
    @Timeout(160)
    void blockedSettlementParksTurnWithEventIngestOnMySql() throws Exception {
        try (var ingest = new CoordinatorRestartFixture(eventIngestDatabase(), "ingest-block")) {
            ingest.runRecoveryBlock();
        }
    }

    @Test
    @EnabledIfSystemProperty(named = "qwen.p4.measure", matches = "true")
    @Timeout(180)
    void measuresEventIngestUnderLoadOnMySql() throws Exception {
        try (var fixture = new CoordinatorRestartFixture(eventIngestDatabase(), "ingest-load")) {
            fixture.measureEventDelivery();
        }
    }

    private JdbcTemplate eventIngestDatabase() {
        var source = new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                System.getProperty("mysql.password", ""));
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        jdbc.setQueryTimeout(10);
        assertThat(jdbc.queryForObject("SELECT VERSION()", String.class)).startsWith("8.4.");
        return jdbc;
    }

    static ObjectNode outOfOrderSuffix(ObjectNode batch) {
        long after = batch.path("afterSequence").asLong();
        var events = batch.path("events");
        // Ephemeral text can share the current cursor. Omit a committed event as well to create a real gap.
        for (int i = 0; i + 1 < events.size(); i++) {
            long id = events.get(i).path("id").asLong();
            if (id > after) {
                var early = batch.deepCopy();
                early.put("afterSequence", id);
                var suffix = early.putArray("events");
                for (int j = i + 1; j < events.size(); j++) {
                    suffix.add(events.get(j));
                }
                return early;
            }
        }
        return null;
    }

    private final class CoordinatorRestartFixture implements AutoCloseable {
        private final JdbcTemplate jdbc;
        private final Path root;
        private final Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath().normalize();
        private final String node = required("node.executable");
        private final String tenant = UUID.randomUUID().toString();
        private final int port;
        private final Set<ProcessHandle> processes = new LinkedHashSet<>();
        private final HttpClient http = HttpClient.newBuilder()
                .connectTimeout(java.time.Duration.ofSeconds(5)).build();
        private Process spring;
        private Process driver;
        private ObjectNode driverReady;
        private int boots;
        private boolean recoverHarness;
        private HostedLifecycleRelay store;

        private CoordinatorRestartFixture(JdbcTemplate jdbc, String name) throws Exception {
            this.jdbc = jdbc;
            root = Files.createDirectory(temporary.resolve(name)).toRealPath();
            assertThat(cli).isRegularFile();
            port = reservePort();
        }

        private void startP4(boolean retract) throws Exception {
            store = new HostedLifecycleRelay();
            store.backend(URI.create("http://127.0.0.1:" + port));
            spring = startSpring(root, port, store.uri(), "100ms");
            startDriver(retract, store.uri());
            awaitHealth(port);
        }

        private Process startReplica(int replicaPort) throws Exception {
            return startReplica(replicaPort, "100ms");
        }

        private Process startReplica(int replicaPort, String scanDelay) throws Exception {
            return startSpring(Files.createDirectory(root.resolve("replica")), replicaPort,
                    store.uri(), scanDelay);
        }

        private void awaitHealth(int serverPort) throws Exception {
            await(() -> {
                try {
                    var request = HttpRequest.newBuilder(
                                    URI.create("http://127.0.0.1:" + serverPort + "/actuator/health"))
                            .timeout(Duration.ofSeconds(3)).GET().build();
                    return http.send(request, HttpResponse.BodyHandlers.discarding()).statusCode() == 200;
                } catch (Exception ignored) {
                    return false;
                }
            }, 30, "Harness work poll contract readiness on port " + serverPort);
        }

        private List<JsonNode> runEventDelivery(EventDelivery delivery, boolean retract) throws Exception {
            boolean cancel = delivery == EventDelivery.CANCEL;
            startP4(retract);
            int readPort = reservePort();
            // B is ready before we hold the ACK. Its sweep must leave initial dispatch to A.
            Process survivor = startReplica(readPort, "5m");
            assertThat(spring.isAlive()).isTrue();
            assertThat(survivor.pid()).isNotEqualTo(spring.pid());

            var dropped = new CompletableFuture<HostedLifecycleRelay.Request>();
            var retried = new CompletableFuture<Integer>();
            var reorder = new AtomicReference<URI>();
            var gapRejected = new AtomicBoolean();
            var cutover = new CountDownLatch(1);
            store.fault(new HostedLifecycleRelay.Fault() {
                @Override
                public boolean before(HostedLifecycleRelay.Request request) throws Exception {
                    URI receiver = reorder.get();
                    if (receiver == null || gapRejected.get() || !request.path().endsWith("/events:ingest")) {
                        return true;
                    }
                    var batch = (ObjectNode) JSON.readTree(request.body());
                    var early = outOfOrderSuffix(batch);
                    if (early == null) {
                        return true;
                    }
                    long after = batch.path("afterSequence").asLong();
                    HttpResponse<String> reply = sendIngest(receiver, request, early);
                    assertThat(reply.statusCode()).as("out-of-order suffix: %s", reply.body()).isEqualTo(409);
                    JsonNode error = JSON.readTree(reply.body()).path("error");
                    assertThat(error.path("code").asText()).isEqualTo("managed_event_ingest_cursor_mismatch");
                    assertThat(error.path("cursor").asLong(-1)).isEqualTo(after);
                    gapRejected.set(true);
                    return true;
                }

                @Override
                public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                    if (!request.path().endsWith("/events:ingest") || status != 200) {
                        return true;
                    }
                    if (JSON.readTree(request.body()).path("events").valueStream().noneMatch(event ->
                            "RESTART_".equals(event.at("/data/update/content/text").asText()))) {
                        return true;
                    }
                    if (dropped.complete(request)) {
                        assertThat(cutover.await(45, TimeUnit.SECONDS)).as("Store cutover after commit").isTrue();
                        return false;
                    }
                    assertThat(request.body()).isEqualTo(dropped.join().body());
                    retried.complete(status);
                    return true;
                }
            });
            try {
                String session = api("POST", "/v1/agents/sessions", "p4-create", """
                        {"agent_id":"qwen-code","input":[]}
                        """, 202).path("id").asText();
                String route = "/v1/agents/sessions/" + session + "/events";
                String turn = api("POST", route, "p4-turn", """
                        {"type":"agent.session.input.message",
                         "input":[{"type":"input_text","text":"COORDINATOR_ONLY"}]}
                        """, 202).path("turn_id").asText();
                var prefix = publicSse(port, route, 0, event -> "RESTART_".equals(event.at("/data/text").asText()));
                long cursor = prefix.getLast().path("sequence").asLong();
                dropped.get(10, TimeUnit.SECONDS);
                String owner = jdbc.queryForObject("SELECT dispatch_owner FROM ma_turn WHERE turn_id = ?", String.class, turn);
                assertThat(owner).startsWith("harness:");
                spring.destroyForcibly();
                assertThat(spring.waitFor(10, TimeUnit.SECONDS)).isTrue();
                assertThat(survivor.isAlive()).isTrue();
                store.backend(URI.create("http://127.0.0.1:" + readPort));
                cutover.countDown();
                assertThat(retried.get(10, TimeUnit.SECONDS)).isEqualTo(200);
                awaitHealth(readPort);
                assertThat(jdbc.queryForObject("SELECT dispatch_owner FROM ma_turn WHERE turn_id = ?", String.class, turn))
                        .isEqualTo(owner);
                if (!cancel && !retract) {
                    reorder.set(URI.create("http://127.0.0.1:" + readPort));
                }
                if (cancel) {
                    api(readPort, "POST", route, "p4-cancel", JSON.writeValueAsString(Map.of(
                            "type", "agent.session.cancel", "turn_id", turn)), 202);
                } else {
                    control("POST", "/release");
                }
                var suffix = publicSse(readPort, route, cursor, event -> event.path("terminal").asBoolean());
                var frames = new ArrayList<>(prefix);
                frames.addAll(suffix);
                assertThat(frames.stream().map(event -> event.path("sequence").asLong()).toList())
                        .isSorted().doesNotHaveDuplicates();
                var publicEvents = api(readPort, "GET", route, null, null, 200).path("data");
                if (retract) {
                    assertThat(suffix.stream().map(event -> event.path("type").asText()).toList())
                            .containsSubsequence("stream.reconciled", "item.output_text.delta", "turn.completed");
                    assertThat(publicEvents.valueStream().filter(event -> event.path("sequence").asLong() == cursor).toList())
                            .singleElement().satisfies(event -> assertThat(event.at("/data/text").asText()).isEmpty());
                }
                assertThat(publicEvents.valueStream().filter(event -> {
                    long sequence = event.path("sequence").asLong();
                    return (!retract || sequence > cursor) && sequence <= frames.getLast().path("sequence").asLong();
                }).toList()).containsExactlyElementsOf(retract ? suffix : frames);
                assertThat(publicEvents.valueStream().filter(event -> event.path("terminal").asBoolean()).toList())
                        .singleElement().satisfies(event -> {
                            assertThat(event.path("turn_id").asText()).isEqualTo(turn);
                            assertThat(event.path("type").asText()).isEqualTo(cancel ? "turn.cancelled" : "turn.completed");
                        });
                assertThat(frames.stream().filter(event -> "item.output_text.delta".equals(event.path("type").asText()))
                        .map(event -> event.at("/data/text").asText()).toList())
                        .containsExactlyElementsOf(cancel ? List.of("RESTART_")
                                : List.of("RESTART_", retract ? "REPLAY_OK" : "OK"));
                assertThat(driverState().path("primaryRequests").asInt()).isEqualTo(retract ? 2 : 1);
                assertThat(driverState().path("harnessAlive").asBoolean()).isTrue();
                assertThat(store.failure()).isNull();
                if (reorder.get() != null) {
                    assertThat(gapRejected).as("a committed suffix arrived before the missing prefix").isTrue();
                }
                return HostedGateTestSupport.comparablePublicEvents(frames);
            } finally {
                cutover.countDown();
            }
        }

        private HttpResponse<String> sendIngest(URI replica, HostedLifecycleRelay.Request recorded, JsonNode body)
                throws Exception {
            var request = HttpRequest.newBuilder(replica.resolve(recorded.path())).timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(JSON.writeValueAsBytes(body)));
            recorded.headers().forEach((name, values) -> {
                if (name.equalsIgnoreCase("X-Qwen-Tenant-Id") || name.equalsIgnoreCase("X-Qwen-Managed-Writer-Token")) {
                    request.header(name, values.getFirst());
                }
            });
            return http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        }

        private void runHarnessRecovery(boolean beforeIngest) throws Exception {
            recoverHarness = true;
            startP4(false);
            int replicaPort = reservePort();
            Process replica = startReplica(replicaPort);
            URI replicaUrl = URI.create("http://127.0.0.1:" + replicaPort);
            store.backend(replicaUrl);
            awaitHealth(replicaPort);
            JsonNode original = driverState();
            var captured = new CompletableFuture<HostedLifecycleRelay.Request>();
            var dropped = new AtomicBoolean();
            store.fault(new HostedLifecycleRelay.Fault() {
                @Override
                public boolean before(HostedLifecycleRelay.Request request) throws Exception {
                    if (!request.path().endsWith("/events:ingest")) {
                        return true;
                    }
                    JsonNode batch = JSON.readTree(request.body());
                    if (!original.path("harnessBoot").equals(batch.path("writerId"))
                            || batch.path("events").valueStream().noneMatch(event ->
                                    "RESTART_".equals(event.at("/data/update/content/text").asText()))) {
                        return true;
                    }
                    if (beforeIngest) {
                        dropped.set(true);
                        captured.complete(request);
                    }
                    return !beforeIngest;
                }

                @Override
                public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                    if (!beforeIngest && status == 200 && request.path().endsWith("/events:ingest")
                            && JSON.readTree(request.body()).path("events").valueStream().anyMatch(event ->
                                    "RESTART_".equals(event.at("/data/update/content/text").asText()))) {
                        captured.complete(request);
                    }
                    return true;
                }
            });
            String session = api("POST", "/v1/agents/sessions", "p4-recover-create", """
                    {"agent_id":"qwen-code","input":[]}
                    """, 202).path("id").asText();
            String route = "/v1/agents/sessions/" + session + "/events";
            String turn = api("POST", route, "p4-recover-turn", """
                    {"type":"agent.session.input.message",
                     "input":[{"type":"input_text","text":"COORDINATOR_ONLY"}]}
                    """, 202).path("turn_id").asText();
            var stale = captured.get(25, TimeUnit.SECONDS);
            var batch = JSON.readTree(stale.body());
            var head = jdbc.queryForMap("SELECT writer_generation, committed_sequence FROM ma_session_head"
                    + " WHERE tenant_id = ? AND harness_session_id = ?", tenant, session);
            assertThat(((Number) head.get("committed_sequence")).longValue()).isGreaterThanOrEqualTo(batch.path("throughSequence").asLong());
            long lease = jdbc.queryForObject("SELECT dispatch_lease_until FROM ma_turn WHERE turn_id = ?", Long.class, turn);
            assertThat(lease).isGreaterThan(System.currentTimeMillis());
            long publicCursor;
            if (beforeIngest) {
                assertThat(dropped).isTrue();
                publicCursor = 0;
                assertThat(api(replicaPort, "GET", route, null, null, 200).path("data").toString()).doesNotContain("RESTART_");
            } else {
                publicCursor = publicSse(replicaPort, route, 0, event -> "RESTART_".equals(event.at("/data/text").asText()))
                        .getLast().path("sequence").asLong();
            }
            JsonNode successor = control("POST", "/replace-harness");
            assertThat(successor.path("harnessPid")).isNotEqualTo(original.path("harnessPid"));
            assertThat(successor.path("harnessBoot")).isNotEqualTo(original.path("harnessBoot"));
            // Public streams have a finite lifetime even while a Turn is recovering.
            // Resume a closed connection once at the last observed public cursor.
            var resumed = publicSse(replicaPort, route, publicCursor,
                    event -> event.path("terminal").asBoolean(), 2);
            assertThat(resumed.getLast().path("type").asText()).isEqualTo("turn.completed");
            assertThat(resumed.getLast().path("turn_id").asText()).isEqualTo(turn);
            if (!beforeIngest) {
                assertThat(resumed.stream().map(event -> event.path("type").asText()).toList())
                        .containsSubsequence("stream.reconciled", "item.output_text.delta", "turn.completed");
            }
            assertThat(jdbc.queryForObject("SELECT completed_at FROM ma_turn WHERE turn_id = ?", Long.class, turn))
                    .isGreaterThanOrEqualTo(lease);
            var publicEvents = api(replicaPort, "GET", route, null, null, 200).path("data");
            long terminalSequence = resumed.getLast().path("sequence").asLong();
            // Reconciliation can retract text that a live reader saw before the ledger settled.
            assertThat(resumed).extracting(event -> event.path("event_id").asText())
                    .containsExactlyElementsOf(publicEvents.valueStream().filter(event -> {
                        long sequence = event.path("sequence").asLong();
                        return sequence > publicCursor && sequence <= terminalSequence;
                    }).map(event -> event.path("event_id").asText()).toList());
            assertThat(resumed.stream().filter(event -> "item.output_text.delta".equals(event.path("type").asText())))
                    .last().extracting(event -> event.at("/data/text").asText()).isEqualTo("REPLAY_OK");
            assertThat(publicEvents.valueStream().filter(event -> event.path("terminal").asBoolean()).toList()).hasSize(1);
            assertThat(publicEvents.valueStream().filter(event -> "item.output_text.delta".equals(event.path("type").asText()))
                    .map(event -> event.at("/data/text").asText()).filter(value -> !value.isEmpty()).toList())
                    .containsExactly("REPLAY_OK");
            assertThat(jdbc.queryForObject("SELECT writer_generation FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?",
                    Long.class, tenant, session)).isGreaterThan(((Number) head.get("writer_generation")).longValue());
            var refusal = sendIngest(replicaUrl, stale, batch);
            assertThat(refusal.statusCode()).as("old writer's ingest: %s", refusal.body()).isEqualTo(403);
            assertThat(JSON.readTree(refusal.body()).at("/error/code").asText()).isEqualTo("writer_credential_invalid");
            assertThat(api(replicaPort, "GET", route, null, null, 200).path("data").valueStream()
                    .filter(event -> turn.equals(event.path("turn_id").asText())).toList())
                    .containsExactlyElementsOf(publicEvents.valueStream()
                            .filter(event -> turn.equals(event.path("turn_id").asText())).toList());
            assertThat(driverState().path("primaryRequests").asInt()).isEqualTo(2);
            assertThat(spring.isAlive()).isTrue();
            assertThat(replica.isAlive()).isTrue();
            assertThat(store.failure()).isNull();
        }

        private void runRecoveryBlock() throws Exception {
            startP4(false);
            int replicaPort = reservePort();
            Process replica = startReplica(replicaPort);
            store.backend(URI.create("http://127.0.0.1:" + replicaPort));
            awaitHealth(replicaPort);
            var marker = new CompletableFuture<JsonNode>();
            var reports = new AtomicInteger();
            store.fault(new HostedLifecycleRelay.Fault() {
                @Override
                public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                    if (request.path().endsWith("/events:ingest")) {
                        JsonNode batch = JSON.readTree(request.body());
                        if ("recovery_blocked".equals(batch.path("end").asText())) {
                            assertThat(status).as("recovery-block marker accepted by the Store").isEqualTo(200);
                            marker.complete(batch);
                            reports.incrementAndGet();
                        }
                    }
                    return true;
                }
            });
            String session = api("POST", "/v1/agents/sessions", "p4-block-create", """
                    {"agent_id":"qwen-code","input":[]}
                    """, 202).path("id").asText();
            assertThat(tenant).matches("[a-f0-9-]{36}");
            assertThat(session).matches("[a-f0-9-]{36}");
            String trigger = "p4_settle_" + tenant.replace("-", "");
            jdbc.execute("CREATE TRIGGER " + trigger + " BEFORE INSERT ON ma_session_journal_tx FOR EACH ROW BEGIN IF"
                    + " NEW.tenant_id = '" + tenant + "' AND NEW.session_id = '" + session + "'"
                    + " AND NEW.operation = 'settleTurn'"
                    + " THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'P4 fixture rejected settlement'; END IF; END");
            try {
                String route = "/v1/agents/sessions/" + session + "/events";
                String turn = api("POST", route, "p4-block-turn", """
                        {"type":"agent.session.input.message",
                         "input":[{"type":"input_text","text":"COORDINATOR_ONLY"}]}
                        """, 202).path("turn_id").asText();
                publicSse(replicaPort, route, 0, event -> "RESTART_".equals(event.at("/data/text").asText()));
                control("POST", "/release");
                await(() -> "hosted_harness_recovery_blocked".equals(jdbc.queryForObject(
                        "SELECT error_code FROM ma_turn WHERE turn_id = ?", String.class, turn)), 40, "durable recovery block");
                var blocked = jdbc.queryForMap("SELECT status, dispatch_owner, dispatch_lease_until, harness_last_event_id"
                        + " FROM ma_turn WHERE turn_id = ?", turn);
                assertThat(blocked).containsEntry("status", "RUNNING").containsEntry("dispatch_owner", null)
                        .containsEntry("dispatch_lease_until", null);
                JsonNode end = marker.get(5, TimeUnit.SECONDS);
                assertThat(end.path("turnId").asText()).isEqualTo(turn);
                assertThat(end.path("throughSequence").asLong())
                        .isEqualTo(((Number) blocked.get("harness_last_event_id")).longValue());
                JsonNode events = api(replicaPort, "GET", route, null, null, 200).path("data");
                assertThat(events.valueStream().noneMatch(event -> event.path("terminal").asBoolean())).isTrue();
                assertThat(driverState().path("primaryRequests").asInt()).isEqualTo(1);
                assertThat(replica.isAlive()).isTrue();
                assertThat(store.failure()).isNull();
                Predicate<JsonNode> block = event -> "turn.recovery_blocked".equals(event.path("type").asText());
                JsonNode announced = publicSse(replicaPort, route, 0, block).getLast();
                assertThat(announced.path("terminal").asBoolean()).isFalse();
                assertThat(announced.path("turn_id").asText()).isEqualTo(turn);
                assertThat(announced.at("/data/code").asText()).isEqualTo("hosted_harness_recovery_blocked");
                // The automatic recheck finds the same block. The Harness reports it again, but clients hear of it once.
                await(() -> reports.get() >= 2, 40, "a second report of the same block");
                jdbc.execute("DROP TRIGGER " + trigger);
                List<JsonNode> all = publicSse(replicaPort, route, 0, event -> event.path("terminal").asBoolean());
                assertThat(all).filteredOn(block).containsExactly(announced);
                assertThat(all.getLast().path("turn_id").asText()).isEqualTo(turn);
                assertThat(api(replicaPort, "GET", route, null, null, 200).path("data").valueStream()
                        .filter(event -> event.path("terminal").asBoolean())).hasSize(1);
            } finally {
                jdbc.execute("DROP TRIGGER IF EXISTS " + trigger);
            }
        }

        private void measureEventDelivery() throws Exception {
            startP4(false);
            int replicaPort = reservePort();
            startReplica(replicaPort);
            store.backend(URI.create("http://127.0.0.1:" + replicaPort));
            awaitHealth(replicaPort);
            try (var workers = Executors.newVirtualThreadPerTaskExecutor()) {
                // Warm both replicas and the Harness before recording server-wide DB counters.
                measureTurn(port, replicaPort, createLoadSession(port, "warm-a"));
                measureTurn(replicaPort, port, createLoadSession(replicaPort, "warm-b"));
                int concurrency = 6;
                int waves = 2;
                var firstTextMillis = new ArrayList<Long>();
                var requests = new LongAdder();
                var batches = new LongAdder();
                var measuring = new AtomicBoolean();
                store.fault(new HostedLifecycleRelay.Fault() {
                    @Override
                    public boolean before(HostedLifecycleRelay.Request request) {
                        if (measuring.get() && request.path().startsWith("/internal/managed-session-store/")) {
                            requests.increment();
                            if (request.path().endsWith("/events:ingest")) {
                                batches.increment();
                            }
                        }
                        return true;
                    }
                });
                long waits = 0;
                long waitMillis = 0;
                long measuredNanos = 0;
                for (int wave = 0; wave < waves; wave++) {
                    var go = new CountDownLatch(1);
                    var turns = new ArrayList<Future<Long>>();
                    for (int index = 0; index < concurrency; index++) {
                        int writer = index % 2 == 0 ? port : replicaPort;
                        int reader = index % 2 == 0 ? replicaPort : port;
                        String session = createLoadSession(writer, wave + "-" + index);
                        turns.add(workers.submit(() -> {
                            assertThat(go.await(30, TimeUnit.SECONDS)).isTrue();
                            return measureTurn(writer, reader, session);
                        }));
                    }
                    long waitsBefore = mysqlCounter("Innodb_row_lock_waits");
                    long waitMillisBefore = mysqlCounter("Innodb_row_lock_time");
                    measuring.set(true);
                    long started = System.nanoTime();
                    go.countDown();
                    for (Future<Long> turn : turns) {
                        firstTextMillis.add(turn.get(30, TimeUnit.SECONDS));
                    }
                    measuredNanos += System.nanoTime() - started;
                    measuring.set(false);
                    waits += mysqlCounter("Innodb_row_lock_waits") - waitsBefore;
                    waitMillis += mysqlCounter("Innodb_row_lock_time") - waitMillisBefore;
                }
                double seconds = measuredNanos / 1_000_000_000.0;
                assertThat(requests.sum()).isPositive();
                assertThat(batches.sum()).isPositive();
                assertThat(store.failure()).isNull();
                var sorted = firstTextMillis.stream().sorted().toList();
                var metrics = new LinkedHashMap<String, Object>();
                metrics.put("mode", "ingest");
                metrics.put("concurrency", concurrency);
                metrics.put("turns", sorted.size());
                metrics.put("measuredSeconds", seconds);
                metrics.put("storeRequests", requests.sum());
                metrics.put("storeRequestsPerSecond", requests.sum() / seconds);
                metrics.put("ingestRequests", batches.sum());
                metrics.put("rowLockWaits", waits);
                metrics.put("rowLockWaitMillis", waitMillis);
                metrics.put("firstTextP50Millis", sorted.get((int) Math.ceil(sorted.size() * .50) - 1));
                metrics.put("firstTextP95Millis", sorted.get((int) Math.ceil(sorted.size() * .95) - 1));
                metrics.put("firstTextSamplesMillis", sorted);
                System.out.println("P4_MATCHED_LOAD " + JSON.writeValueAsString(metrics));
            }
        }

        private long mysqlCounter(String name) {
            return jdbc.queryForObject("SHOW GLOBAL STATUS LIKE '" + name + "'", (row, index) -> row.getLong(2));
        }

        private String createLoadSession(int replica, String key) {
            return api(replica, "POST", "/v1/agents/sessions", "p4-measure-" + key, """
                    {"agent_id":"qwen-code","input":[]}
                    """, 202).path("id").asText();
        }

        private long measureTurn(int writer, int reader, String session) throws Exception {
            String route = "/v1/agents/sessions/" + session + "/events";
            long started = System.nanoTime();
            String turn = api(writer, "POST", route, "p4-measure-turn-" + session, """
                    {"type":"agent.session.input.message",
                     "input":[{"type":"input_text","text":"P4_MATCHED_LOAD"}]}
                    """, 202).path("turn_id").asText();
            var firstText = new AtomicLong();
            var events = publicSse(reader, route, 0, event -> {
                if ("item.output_text.delta".equals(event.path("type").asText())) {
                    firstText.compareAndSet(0, System.nanoTime() - started);
                }
                return event.path("terminal").asBoolean();
            });
            assertThat(events.getLast().path("type").asText()).isEqualTo("turn.completed");
            assertThat(events.getLast().path("turn_id").asText()).isEqualTo(turn);
            assertThat(events.stream().filter(event -> "item.output_text.delta".equals(event.path("type").asText()))
                    .map(event -> event.at("/data/text").asText()).collect(java.util.stream.Collectors.joining()))
                    .isEqualTo("L0|L1|L2|L3|L4|L5|L6|L7|");
            assertThat(firstText.get()).isPositive();
            return TimeUnit.NANOSECONDS.toMillis(firstText.get());
        }

        private List<JsonNode> publicSse(int replica, String route, long cursor,
                Predicate<JsonNode> stop) throws Exception {
            return publicSse(replica, route, cursor, stop, 1);
        }

        private List<JsonNode> publicSse(int replica, String route, long cursor,
                Predicate<JsonNode> stop, int connections) throws Exception {
            var frames = new ArrayList<JsonNode>();
            for (int attempt = 0; attempt < connections; attempt++) {
                if (readPublicSse(replica, route, cursor, stop, frames)) {
                    return frames;
                }
                if (!frames.isEmpty()) {
                    cursor = frames.getLast().path("sequence").asLong();
                }
            }
            throw new AssertionError("Public SSE closed before reaching the expected event: " + frames);
        }

        private boolean readPublicSse(int replica, String route, long cursor,
                Predicate<JsonNode> stop, List<JsonNode> frames) throws Exception {
            var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + replica + route))
                    .timeout(Duration.ofSeconds(20)).header("Accept", "text/event-stream")
                    .header("X-Qwen-Tenant-Id", tenant).header("X-Qwen-Actor-Id", "actor")
                    .header("Last-Event-ID", Long.toString(cursor)).build();
            var response = http.send(request, HttpResponse.BodyHandlers.ofLines());
            try (var lines = response.body()) {
                assertThat(response.statusCode()).isEqualTo(200);
                var iterator = lines.iterator();
                String id = "";
                String type = "";
                while (iterator.hasNext()) {
                    String line = iterator.next();
                    if (line.startsWith("id:")) {
                        id = line.substring(3).strip();
                    } else if (line.startsWith("event:")) {
                        type = line.substring(6).strip();
                    } else if (line.startsWith("data:")) {
                        JsonNode frame = JSON.readTree(line.substring(5));
                        assertThat(frame.path("sequence").asText()).isEqualTo(id);
                        assertThat(frame.path("type").asText()).isEqualTo(type);
                        long sequence = frame.path("sequence").asLong();
                        assertThat(sequence).as("public sequence after %s", cursor).isEqualTo(cursor + 1);
                        cursor = sequence;
                        frames.add(frame);
                        if (stop.test(frame)) {
                            return true;
                        }
                    }
                }
            }
            return false;
        }

        private void run() throws Exception {
            startSpring();
            startDriver(false, URI.create("http://127.0.0.1:" + port));
            awaitHealth(port);
            JsonNode created = api("POST", "/v1/agents/sessions", "create", """
                    {"agent_id":"qwen-code","input":[]}
                    """, 202);
            String session = created.path("id").asText();
            JsonNode admitted = api("POST", "/v1/agents/sessions/" + session + "/events", "primary", """
                    {"type":"agent.session.input.message",
                     "input":[{"type":"input_text","text":"COORDINATOR_ONLY"}]}
                    """, 202);
            String turn = admitted.path("turn_id").asText();
            await(() -> {
                JsonNode state = driverState();
                return state.path("firstChunk").asBoolean()
                        && state.path("primaryRequests").asInt() == 1;
            }, 30, "first model chunk");
            await(() -> jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event"
                            + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?"
                            + " AND event_type = 'item.output_text.delta'", Integer.class,
                    tenant, session, turn) == 1, 30, "first persisted delta");
            int loadResponsesBeforeRestart = driverState().path("loadResponses").asInt();
            String originalOwner = jdbc.queryForObject("SELECT dispatch_owner FROM ma_turn"
                    + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?", String.class,
                    tenant, session, turn);
            assertThat(originalOwner).startsWith("harness:");
            long originalLease = jdbc.queryForObject("SELECT dispatch_lease_until FROM ma_turn"
                    + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?", Long.class,
                    tenant, session, turn);

            long killedPid = spring.pid();
            spring.destroyForcibly();
            assertThat(spring.waitFor(10, TimeUnit.SECONDS)).isTrue();
            assertThat(spring.exitValue()).isEqualTo(137);
            JsonNode during = driverState();
            assertThat(during.path("harnessAlive").asBoolean()).isTrue();
            assertThat(during.path("primaryRequests").asInt()).isEqualTo(1);
            assertThat(during.path("released").asBoolean()).isFalse();
            await(() -> System.currentTimeMillis() > originalLease, 10,
                    "original Turn lease expiry while coordinator is down");

            startSpring();
            awaitHealth(port);
            await(() -> driverState().path("loadResponses").asInt() > loadResponsesBeforeRestart,
                    30, "replacement coordinator Harness load");
            await(() -> {
                Long lease = jdbc.queryForObject("SELECT dispatch_lease_until FROM ma_turn"
                        + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                        Long.class, tenant, session, turn);
                return lease != null && lease > originalLease;
            }, 30, "replacement coordinator Turn lease hand-off");
            control("POST", "/release");
            await(() -> "COMPLETED".equals(jdbc.queryForObject("SELECT status FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                    String.class, tenant, session, turn)), 45, "recovered Turn completion");
            assertThat(api("GET", "/v1/agents/sessions/" + session + "/turns/" + turn,
                    null, null, 200).path("status").asText()).isEqualTo("completed");
            await(() -> itemsWhenProjected(session)
                    .map(node -> node.toString().contains("RESTART_OK")).orElse(false), 15,
                    "materialized recovered output");

            JsonNode state = driverState();
            assertThat(state.path("primaryRequests").asInt()).isEqualTo(1);
            assertThat(state.path("harnessAlive").asBoolean()).isTrue();
            List<String> deltas = jdbc.queryForList("SELECT data_json FROM ma_public_event"
                            + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?"
                            + " AND event_type = 'item.output_text.delta' ORDER BY sequence_id",
                    String.class, tenant, session, turn);
            String output = deltas.stream().map(value -> {
                try {
                    return JSON.readTree(value).path("text").asText();
                } catch (Exception error) {
                    throw new IllegalStateException(error);
                }
            }).reduce("", String::concat);
            assertThat(output).isEqualTo("RESTART_OK");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event"
                            + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?"
                            + " AND event_type IN ('turn.completed','turn.failed','turn.cancelled')",
                    Integer.class, tenant, session, turn)).isEqualTo(1);
            assertThat(api("GET", "/v1/agents/sessions/" + session + "/events", null,
                    null, 200).path("data").toString()).contains("RESTART_").contains("OK")
                    .contains("turn.completed");

            JsonNode followup = api("POST", "/v1/agents/sessions/" + session + "/events", "follow-up", """
                    {"type":"agent.session.input.message",
                     "input":[{"type":"input_text","text":"FOLLOW_UP"}]}
                    """, 202);
            String followupTurn = followup.path("turn_id").asText();
            await(() -> "COMPLETED".equals(jdbc.queryForObject("SELECT status FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?",
                    String.class, tenant, session, followupTurn)), 30, "following Turn completion");
            await(() -> itemsWhenProjected(session)
                    .map(node -> node.toString().contains("FOLLOW_UP_OK")).orElse(false), 15,
                    "materialized following output");
            state = driverState();
            assertThat(state.path("primaryRequests").asInt()).isEqualTo(1);
            assertThat(state.path("followupRequests").asInt()).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?"
                            + " AND session_id = ? AND status = 'COMPLETED'", Integer.class,
                    tenant, session)).isEqualTo(2);
            System.out.printf("ISSUE13327 coordinatorPid=%d replacementPid=%d session=%s turn=%s"
                            + " primaryModelRequests=1 output=%s terminal=1 followup=COMPLETED%n",
                    killedPid, spring.pid(), session, turn, output);
        }

        private void startDriver(boolean retract, URI workUrl) throws Exception {
            Path config = root.resolve("coordinator-driver.json");
            Path ready = root.resolve("coordinator-driver-ready.json");
            JSON.writeValue(config.toFile(), Map.of("readyPath", ready.toString(), "workUrl", workUrl.toString(),
                    "retractFirstAttempt", retract, "recoverHarness", recoverHarness));
            Path log = root.resolve("coordinator-driver.log");
            driver = new ProcessBuilder(node, "--import", "tsx",
                    "integration-tests/helpers/hosted-coordinator-restart-driver.ts", config.toString())
                    .directory(cli.getParent().getParent().toFile()).redirectErrorStream(true)
                    .redirectOutput(log.toFile()).start();
            processes.add(driver.toHandle());
            await(() -> Files.exists(ready) || !driver.isAlive(), 30, "coordinator driver readiness");
            assertThat(driver.isAlive()).as("Driver failed: %s", Files.readString(log)).isTrue();
            driverReady = (ObjectNode) JSON.readTree(Files.readString(ready));
        }

        private void startSpring() throws Exception {
            spring = startSpring(root, port, null, "100ms");
        }

        private Process startSpring(Path directory, int serverPort, URI store, String scanDelay)
                throws Exception {
            Path readiness = directory.resolve("ready.json");
            Files.deleteIfExists(readiness);
            String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
            Path log = root.resolve("coordinator-spring-" + ++boots + ".log");
            ProcessBuilder builder = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                    "-cp", classpath, HostedProcessCrashFixtureMain.class.getName(), directory.toString(), node,
                    cli.toString(), tenant, "coordinator-only", Integer.toString(serverPort))
                    .redirectErrorStream(true).redirectOutput(log.toFile());
            builder.environment().put("FG6C_MYSQL_URL", required("mysql.url"));
            builder.environment().put("FG6C_MYSQL_USER", required("mysql.user"));
            builder.environment().put("FG6C_MYSQL_PASSWORD", System.getProperty("mysql.password", ""));
            if (store != null) {
                builder.environment().put("FG6C_STORE_URL", store.toString());
                builder.environment().put("FG6C_HARNESS_RECOVERY", Boolean.toString(recoverHarness));
                builder.environment().put("FG6C_SCAN_DELAY", scanDelay);
            }
            Process process = builder.start();
            processes.add(process.toHandle());
            await(() -> Files.exists(readiness) || !process.isAlive(), 90, "coordinator Spring readiness");
            assertThat(process.isAlive()).as("Spring failed: %s", Files.readString(log)).isTrue();
            assertThat(JSON.readTree(Files.readString(readiness)).path("storeUrl").asText())
                    .isEqualTo("http://127.0.0.1:" + serverPort);
            return process;
        }

        private JsonNode api(String method, String route, String idempotencyKey,
                String body, int expected) {
            return api(port, method, route, idempotencyKey, body, expected);
        }

        private JsonNode api(int serverPort, String method, String route, String idempotencyKey,
                String body, int expected) {
            try {
                HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + serverPort + route))
                        .timeout(java.time.Duration.ofSeconds(10))
                        .header("X-Qwen-Tenant-Id", tenant).header("X-Qwen-Actor-Id", "actor")
                        .header("Accept", "application/json")
                        .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                                : HttpRequest.BodyPublishers.ofString(body));
                if (body != null) {
                    request.header("Content-Type", "application/json");
                }
                if (idempotencyKey != null) {
                    request.header("Idempotency-Key", idempotencyKey);
                }
                HttpResponse<String> response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
                assertThat(response.statusCode()).as("%s %s: %s", method, route, response.body())
                        .isEqualTo(expected);
                return JSON.readTree(response.body());
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }

        // The public reader answers 503 message_projection_pending while
        // projection catches up, and its contract calls that retryable (#15909):
        // a projection lagging behind committed events must be retried, not
        // exported as history. Return empty for that one response so the caller's
        // await() loop polls again, instead of unwinding on the first lagging read
        // taken right after the coordinator restart.
        private java.util.Optional<JsonNode> itemsWhenProjected(String session) {
            try {
                HttpRequest request = HttpRequest.newBuilder(URI.create(
                                "http://127.0.0.1:" + port + "/v1/agents/sessions/" + session
                                        + "/items?limit=100"))
                        .timeout(java.time.Duration.ofSeconds(10))
                        .header("X-Qwen-Tenant-Id", tenant).header("X-Qwen-Actor-Id", "actor")
                        .header("Accept", "application/json")
                        .GET().build();
                HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
                if (response.statusCode() == 503
                        && response.body().contains("message_projection_pending")) {
                    return java.util.Optional.empty();
                }
                assertThat(response.statusCode()).as("GET /items: %s", response.body()).isEqualTo(200);
                return java.util.Optional.of(JSON.readTree(response.body()));
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }

        private JsonNode driverState() {
            return control("GET", "/state");
        }

        private JsonNode control(String method, String route) {
            try {
                HttpRequest request = HttpRequest.newBuilder(URI.create(driverReady.path("controlUrl").asText() + route))
                        .timeout(java.time.Duration.ofSeconds(30))
                        .method(method, HttpRequest.BodyPublishers.noBody()).build();
                HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
                assertThat(response.statusCode()).as("driver %s %s: %s", method, route, response.body())
                        .isEqualTo(200);
                return JSON.readTree(response.body());
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }

        @Override
        public void close() throws Exception {
            if (store != null) {
                store.close();
            }
            if (driver != null && driver.isAlive()) {
                processes.addAll(driver.descendants().toList());
                if (driverReady == null) {
                    driver.destroyForcibly();
                } else {
                    try {
                        control("POST", "/stop");
                        if (!driver.waitFor(10, TimeUnit.SECONDS)) {
                            driver.destroyForcibly();
                        }
                    } catch (RuntimeException ignored) {
                        driver.destroyForcibly();
                    }
                }
            }
            if (spring != null) {
                processes.addAll(spring.descendants().toList());
            }
            processes.forEach(ProcessHandle::destroyForcibly);
            for (ProcessHandle process : processes) {
                HostedProcessLiveness.awaitStopped(process, Duration.ofSeconds(10), "process cleanup");
            }
        }
    }

    private final class Fixture implements AutoCloseable {
        private final JdbcTemplate jdbc;
        private final String fault;
        private final Path root;
        private final Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath().normalize();
        private final String node = required("node.executable");
        private final String tenant = UUID.randomUUID().toString();
        private final Set<ProcessHandle> processes = new LinkedHashSet<>();
        private final AtomicReference<Throwable> controlFailure = new AtomicReference<>();
        private Process spring;
        private Process driver;
        private ObjectNode ready;
        private HttpServer controller;
        private int boots;
        private int injections;
        private Map<String, Object> originalOwner;
        private Map<String, Object> originalMember;
        private final int springPort;
        private final int harnessProxyPort;
        private final int brokerPort;
        private final String brokerToken = "hosted-tools-broker-token-" + UUID.randomUUID();
        private Process brokerSidecar;
        private ProcessHandle residentWorker;

        private Fixture(JdbcTemplate jdbc, String fault) throws Exception {
            this.jdbc = jdbc;
            this.fault = fault;
            root = Files.createDirectory(temporary.resolve(fault)).toRealPath();
            Files.createDirectory(root.resolve("runtime"));
            Files.createDirectories(root.resolve("workspace/child"));
            // Keep initialized-root mtime distinct from birth time without relying on sleeps.
            Files.setLastModifiedTime(root.resolve("workspace"), FileTime.fromMillis(1));
            springPort = reservePort();
            harnessProxyPort = reservePort();
            brokerPort = reservePort();
            if (fault.equals("recovery-settlement")) {
                Files.setPosixFilePermissions(root.resolve("runtime"),
                        java.nio.file.attribute.PosixFilePermissions.fromString("rwx------"));
                Files.createDirectory(root.resolve("coordinator-runtime"),
                        java.nio.file.attribute.PosixFilePermissions.asFileAttribute(
                                java.nio.file.attribute.PosixFilePermissions.fromString("rwx------")));
            }
            assertThat(cli).isRegularFile();
        }

        private void run() throws Exception {
            if (fault.equals("recovery-settlement")) {
                startBrokerSidecar();
            }
            startSpring();
            if (List.of("Linux", "Mac OS X").contains(System.getProperty("os.name"))) {
                WorkspaceTestStorage.prepareNativeRoot(root.resolve("workspace"));
                var storageRegistrationProperties = new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties();
                storageRegistrationProperties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
                storageRegistrationProperties.getRuntimeBroker().setWorkspaceMounts(List.of(
                        new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                                tenant, "storage", root.resolve("workspace").toString())));
                new com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard(jdbc,
                        new org.springframework.jdbc.datasource.DataSourceTransactionManager(jdbc.getDataSource()), storageRegistrationProperties, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader())
                        .register(tenant, "storage", UUID.randomUUID().toString());
            }
            controller = HttpServer.create(new java.net.InetSocketAddress("127.0.0.1", 0), 0);
            controller.createContext("/", exchange -> {
                try {
                    assertThat(exchange.getRequestMethod()).isEqualTo("POST");
                    byte[] response = JSON.writeValueAsBytes(control(exchange.getRequestURI().getPath()));
                    exchange.sendResponseHeaders(200, response.length);
                    exchange.getResponseBody().write(response);
                } catch (Throwable error) {
                    controlFailure.compareAndSet(null, error);
                    byte[] response = error.toString().getBytes(StandardCharsets.UTF_8);
                    exchange.sendResponseHeaders(500, response.length);
                    exchange.getResponseBody().write(response);
                } finally {
                    exchange.close();
                }
            });
            controller.start();
            Path config = root.resolve("driver.json");
            ready.put("controlUrl", "http://127.0.0.1:" + controller.getAddress().getPort());
            ready.put("harnessProxyPort", harnessProxyPort);
            ready.put("brokerToken", brokerToken);
            JSON.writeValue(config.toFile(), ready);
            Path log = root.resolve("driver.log");
            driver = new ProcessBuilder(node, "--import", "tsx",
                    "integration-tests/helpers/hosted-process-crash-driver.ts", config.toString())
                    .directory(cli.getParent().getParent().toFile()).redirectErrorStream(true)
                    .redirectOutput(log.toFile()).start();
            processes.add(driver.toHandle());
            assertThat(driver.waitFor(150, TimeUnit.SECONDS)).as("%s driver timeout: %s", fault, Files.readString(log)).isTrue();
            assertThat(controlFailure.get()).as("%s process controller", fault).isNull();
            assertThat(driver.exitValue()).as("%s driver output: %s", fault, Files.readString(log)).isZero();
            System.out.println(Files.readString(log));
            assertThat(Files.readString(log)).contains("HOSTED_PROCESS_CRASH_OK");
            assertThat(injections).isEqualTo(fault.startsWith("harness-") ? 0 : 1);
            assertThat(boots).isEqualTo(List.of("spring-kill", "recovery-settlement").contains(fault) ? 2 : 1);
            JsonNode report = JSON.readTree(Files.readString(Path.of(config + ".results")));
            if (fault.equals("recovery-settlement")) {
                assertResidentExecution();
                var finalExecutions = executions();
                assertThat(finalExecutions).hasSize(1);
                var originalExecution = finalExecutions.getFirst();
                assertThat(originalExecution.get("execution_call_id")).isEqualTo(report.path("executionCallId").asText());
                assertThat(originalExecution.get("idempotency_key")).isEqualTo(report.path("idempotencyKey").asText());
                assertThat(originalExecution.get("runtime_session_id")).isEqualTo(report.path("promptId").asText());
                assertThat(originalExecution.get("turn_id")).isEqualTo(report.path("promptId").asText());
                assertThat(((Number) originalExecution.get("dispatch_generation")).longValue()).isEqualTo(1);
                assertThat(report.path("modelCalls").asInt()).isEqualTo(2);
                assertThat(report.path("promptSubmissions").asInt()).isEqualTo(2);
                assertThat(report.path("cancelAdmissions").asInt()).isGreaterThanOrEqualTo(2);
                assertThat(report.path("continuationsAfterFailure").asInt()).isZero();
                assertThat(report.path("lateCancelReplays").asInt()).isEqualTo(1);
                assertThat(jdbc.queryForList("SELECT status FROM ma_turn WHERE tenant_id=?"
                        + " AND session_id=? ORDER BY gmt_create", String.class,
                        tenant, ready.path("sessionId").asText())).containsExactly("CANCELLED", "COMPLETED");
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id=?"
                        + " AND session_id=? AND event_type IN ('turn.cancelled', 'turn.completed')"
                        + " AND source_key IS NOT NULL", Integer.class,
                        tenant, ready.path("sessionId").asText())).isEqualTo(2);
            } else {
                assertLedger(report);
            }
        }

        private void startSpring() throws Exception {
            Path readiness = root.resolve("ready.json");
            Files.deleteIfExists(readiness);
            String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
            Path log = root.resolve("spring-" + ++boots + ".log");
            var command = new ArrayList<>(List.of(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                    "-cp", classpath, HostedProcessCrashFixtureMain.class.getName(), root.toString(), node,
                    cli.toString(), tenant, fault));
            command.addAll(List.of(Integer.toString(springPort), Integer.toString(harnessProxyPort),
                    Integer.toString(brokerPort)));
            ProcessBuilder builder = new ProcessBuilder(command).redirectErrorStream(true).redirectOutput(log.toFile());
            builder.environment().put("FG6C_MYSQL_URL", required("mysql.url"));
            builder.environment().put("FG6C_MYSQL_USER", required("mysql.user"));
            builder.environment().put("FG6C_MYSQL_PASSWORD", System.getProperty("mysql.password", ""));
            builder.environment().put("FG6C_BROKER_TOKEN", brokerToken);
            spring = builder.start();
            processes.add(spring.toHandle());
            await(() -> Files.exists(readiness) || !spring.isAlive(), 90, "Spring readiness");
            assertThat(spring.isAlive()).as("Spring failed: %s", Files.readString(log)).isTrue();
            ObjectNode next = (ObjectNode) JSON.readTree(Files.readString(readiness));
            if (ready != null) {
                assertThat(next.path("sessionId")).isEqualTo(ready.path("sessionId"));
            }
            ready = next;
        }

        private void startBrokerSidecar() throws Exception {
            Path log = root.resolve("broker-sidecar.log");
            String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
            var builder = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                    "-cp", classpath, HostedProcessCrashFixtureMain.class.getName(), root.toString(), node,
                    cli.toString(), tenant, "recovery-broker", "0", Integer.toString(harnessProxyPort),
                    Integer.toString(brokerPort)).redirectErrorStream(true).redirectOutput(log.toFile());
            builder.environment().put("FG6C_MYSQL_URL", required("mysql.url"));
            builder.environment().put("FG6C_MYSQL_USER", required("mysql.user"));
            builder.environment().put("FG6C_MYSQL_PASSWORD", System.getProperty("mysql.password", ""));
            builder.environment().put("FG6C_BROKER_TOKEN", brokerToken);
            brokerSidecar = builder.start();
            processes.add(brokerSidecar.toHandle());
            Path readiness = root.resolve("broker-ready.json");
            await(() -> Files.exists(readiness) || !brokerSidecar.isAlive(), 90, "resident Broker readiness");
            assertThat(brokerSidecar.isAlive()).as("Broker failed: %s", Files.readString(log)).isTrue();
            assertThat(JSON.readTree(Files.readString(readiness)).path("brokerUrl").asText())
                    .isEqualTo("http://127.0.0.1:" + brokerPort);
        }

        private void assertResidentExecution() {
            assertThat(brokerSidecar.isAlive()).as("resident Broker survived coordinator restart").isTrue();
            assertThat(spring.children().toList()).as("coordinator must not provision a worker").isEmpty();
            var workers = brokerSidecar.children().filter(process -> Arrays.asList(
                    process.info().arguments().orElse(new String[0])).contains("managed-runtime-worker")).toList();
            assertThat(workers).as("the resident Broker owns the original worker").hasSize(1);
            if (residentWorker == null) {
                residentWorker = workers.getFirst();
            }
            assertThat(workers.getFirst().pid()).isEqualTo(residentWorker.pid());
            assertThat(HostedProcessLiveness.running(residentWorker)).isTrue();
        }

        private Map<String, Object> control(String route) throws Exception {
            if (route.equals("/recovery-pending")) {
                assertResidentExecution();
                var turn = jdbc.queryForMap("SELECT status, error_code FROM ma_turn WHERE tenant_id=?"
                        + " AND session_id=?", tenant, ready.path("sessionId").asText());
                assertThat(turn.get("status")).isEqualTo("RUNNING");
                assertThat(turn.get("error_code")).isEqualTo(AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
                var execution = executions();
                assertThat(execution).hasSize(1);
                assertThat(execution.getFirst().get("execution_state")).isIn("EXECUTING", "CANCEL_REQUESTED");
                assertThat(((Number) execution.getFirst().get("dispatch_generation")).longValue()).isEqualTo(1);
                assertOwner(execution.getFirst());
                return turn;
            }
            if (route.equals("/evidence")) {
                var rows = executions();
                if (rows.isEmpty()) {
                    return Map.of();
                }
                assertThat(rows).hasSize(1);
                var row = rows.getFirst();
                captureOwner(row);
                var evidence = new LinkedHashMap<String, Object>();
                evidence.put("executionState", row.get("execution_state"));
                evidence.put("executionStatus", row.get("execution_status"));
                evidence.put("dispatchGeneration", row.get("dispatch_generation"));
                return evidence;
            }
            assertThat(route).isEqualTo("/" + fault);
            assertThat(injections++).isZero();
            var execution = executions();
            assertThat(execution).hasSize(1);
            if (fault.equals("recovery-settlement")) {
                assertThat(execution.getFirst().get("execution_state")).isIn("EXECUTING", "CANCEL_REQUESTED");
            } else {
                assertThat(execution.getFirst().get("execution_state")).isEqualTo("EXECUTING");
            }
            assertThat(((Number) execution.getFirst().get("dispatch_generation")).longValue()).isEqualTo(1);
            assertOwner(execution.getFirst());
            if (route.equals("/recovery-settlement")) {
                control("/recovery-pending");
                processes.addAll(spring.descendants().toList());
                long pid = spring.pid();
                spring.destroyForcibly();
                assertThat(spring.waitFor(10, TimeUnit.SECONDS)).isTrue();
                assertThat(spring.exitValue()).isEqualTo(137);
                startSpring();
                assertResidentExecution();
                return Map.of("pid", pid, "newPid", spring.pid(), "signal", "SIGKILL",
                        "brokerPid", brokerSidecar.pid(), "workerPid", residentWorker.pid());
            }
            List<ProcessHandle> workers = spring.children().filter(process -> Arrays.asList(
                    process.info().arguments().orElse(new String[0])).contains("managed-runtime-worker")).toList();
            assertThat(workers).as("one actual worker owned by Spring").hasSize(1);
            ProcessHandle worker = workers.getFirst();
            processes.addAll(spring.descendants().toList());
            if (route.equals("/spring-kill")) {
                long pid = spring.pid();
                spring.destroyForcibly();
                assertThat(spring.waitFor(10, TimeUnit.SECONDS)).isTrue();
                assertThat(spring.exitValue()).isEqualTo(137);
                assertThat(HostedProcessLiveness.running(worker)).as("Spring SIGKILL leaves the real worker alive").isTrue();
                // Keep the Store down beyond the Harness's five-second writer lease.
                Thread.sleep(8_000);
                startSpring();
                assertThat(spring.children().toList()).as("restart must not spawn a replacement worker").isEmpty();
                return Map.of("pid", pid, "newPid", spring.pid(), "signal", "SIGKILL",
                        "storeUrl", ready.path("storeUrl").asText(), "brokerUrl", ready.path("brokerUrl").asText());
            }
            if (route.equals("/worker-kill")) {
                assertThat(worker.destroyForcibly()).isTrue();
                HostedProcessLiveness.awaitStopped(worker, Duration.ofSeconds(10), "worker SIGKILL");
                return Map.of("pid", worker.pid(), "signal", "SIGKILL");
            }
            assertThat(route).isEqualTo("/worker-stop");
            Process signal = new ProcessBuilder("kill", "-STOP", Long.toString(worker.pid())).start();
            assertThat(signal.waitFor(5, TimeUnit.SECONDS)).isTrue();
            assertThat(signal.exitValue()).isZero();
            await(() -> stopped(worker), 5, "worker SIGSTOP");
            return Map.of("pid", worker.pid(), "signal", "SIGSTOP");
        }

        private List<Map<String, Object>> executions() {
            return jdbc.queryForList("SELECT " + ManagedSchemaProjection.TOOL_EXECUTION.columns() + " FROM ma_tool_execution WHERE harness_session_id = ?",
                    ready.path("sessionId").asText());
        }

        private Map<String, Object> owner() throws Exception {
            return jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns("o") + " FROM ma_storage_owner o JOIN ma_storage s ON s.physical_id = o.physical_id WHERE s.tenant_id = ? AND s.storage_id = ?",
                    tenant, "storage");
        }

        private void captureOwner(Map<String, Object> execution) throws Exception {
            if (originalOwner == null) {
                originalOwner = owner();
            }
            assertOwner(execution);
        }

        private void assertOwner(Map<String, Object> execution) throws Exception {
            var owner = owner();
            assertThat(originalOwner).as("owner captured before crash").isNotNull();
            assertThat(owner).isEqualTo(originalOwner);
            if (owner.get("holder_id") == null) {
                assertThat(owner.get("holder_id")).isNull();
                assertThat(owner.get("binding_id")).isNull();
                assertThat(owner.get("runtime_generation")).isNull();
                assertThat(owner.get("runtime_session_id")).isNull();
                assertThat(owner.get("maintenance_id")).isNull();
                assertThat(owner.get("storage_kind")).isEqualTo("LOCAL");
                assertThat(owner.get("mount_state")).isEqualTo("READY");
                assertThat(((Number) owner.get("mount_revision")).longValue()).isPositive();
                assertThat(owner.get("mount_root")).isEqualTo(root.resolve("workspace").toString());
                var members = jdbc.queryForList("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns()
                        + " FROM ma_runtime_session WHERE execution_storage_id=?", owner.get("physical_id"));
                assertThat(members).as("the original shared Workspace execution member").hasSize(1);
                var member = members.getFirst();
                if (originalMember == null) {
                    originalMember = new LinkedHashMap<>(member);
                }
                for (String key : List.of("scope_id", "tenant_id", "workspace_id", "workspace_generation",
                        "canonical_cwd", "capability_digest", "isolation_class", "harness_session_id",
                        "runtime_session_id", "binding_id", "runtime_generation", "execution_storage_id")) {
                    assertThat(member.get(key)).as("original Workspace member %s", key).isEqualTo(originalMember.get(key));
                }
                assertThat(member).containsEntry("tenant_id", tenant)
                        .containsEntry("harness_session_id", ready.path("sessionId").asText())
                        .containsEntry("workspace_id", "workspace").containsEntry("isolation_class", "session")
                        .containsEntry("capability_digest", WorkspaceExecutionProfile.CAPABILITY_DIGEST)
                        .containsEntry("canonical_cwd", owner.get("mount_root"))
                        .containsEntry("runtime_session_id", execution.get("runtime_session_id"))
                        .containsEntry("binding_id", execution.get("binding_id"))
                        .containsEntry("runtime_generation", execution.get("runtime_generation"))
                        .containsEntry("session_state", "READY").containsEntry("is_rewind_pending", false);
                assertThat(((Number) member.get("runtime_generation")).longValue()).isEqualTo(1);
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_binding b"
                        + " JOIN ma_runtime_session rs ON rs.binding_id=b.binding_id AND rs.runtime_generation=b.runtime_generation"
                        + " JOIN ma_session s ON s.tenant_id=rs.tenant_id AND s.session_id=rs.harness_session_id"
                        + " JOIN ma_storage st ON st.tenant_id=s.tenant_id AND st.storage_id=s.workspace_storage_id"
                        + " WHERE rs.scope_id=? AND rs.runtime_session_id=? AND b.scope_id=rs.scope_id"
                        + " AND b.tenant_id=rs.tenant_id AND b.workspace_id=rs.workspace_id AND b.workspace_generation=rs.workspace_generation"
                        + " AND b.canonical_cwd=rs.canonical_cwd AND b.capability_digest=rs.capability_digest AND b.isolation_class=rs.isolation_class"
                        + " AND b.provisioner_kind='local-process' AND b.binding_state='READY' AND b.is_drain_requested=FALSE"
                        + " AND s.workspace_id=b.workspace_id AND s.workspace_generation=b.workspace_generation AND s.workspace_storage_id=b.storage_id"
                        + " AND st.physical_id=rs.execution_storage_id AND st.registration_state='REGISTERED' AND st.storage_kind='LOCAL'"
                        + " AND st.registration_revision>0 AND s.workspace_config_ref=? AND s.workspace_policy_ref=? AND s.context_config_ref=?",
                        Integer.class, member.get("scope_id"), member.get("runtime_session_id"),
                        WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF,
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF)).isEqualTo(1);
                return;
            }
            assertThat(owner.get("binding_id")).isEqualTo(execution.get("binding_id"));
            assertThat(owner.get("runtime_generation")).isEqualTo(execution.get("runtime_generation"));
            assertThat(owner.get("runtime_session_id")).isEqualTo(execution.get("runtime_session_id"));
            assertThat(owner.get("holder_id")).isEqualTo(ManagedIdentityRefs.ref(
                    ManagedIdentityRefs.HOLDER_REF_BYTES, "external-workspace-holder/1",
                    execution.get("binding_id").toString(),
                    execution.get("runtime_generation").toString(),
                    execution.get("runtime_session_id").toString()));
        }

        private void assertLedger(JsonNode report) throws Exception {
            assertThat(report.path("fault").asText()).isEqualTo(fault);
            assertThat(report.path("modelCalls").asInt()).isEqualTo(1);
            assertThat(report.path("signalEvidence").isArray()).isTrue();
            assertThat(report.path("signalEvidence").size()).isEqualTo(fault.startsWith("harness-") ? 1 : 2);
            var rows = executions();
            assertThat(rows).hasSize(1);
            var execution = rows.getFirst();
            assertThat(execution.get("execution_call_id")).isEqualTo(report.path("executionCallId").asText());
            assertThat(execution.get("idempotency_key")).isEqualTo(report.path("idempotencyKey").asText());
            assertThat(execution.get("runtime_session_id")).isEqualTo(report.path("promptId").asText());
            assertThat(execution.get("turn_id")).isEqualTo(report.path("promptId").asText());
            boolean prepared = fault.equals("harness-prepare");
            boolean settled = List.of("harness-start", "harness-result", "harness-unknown").contains(fault);
            assertThat(((Number) execution.get("dispatch_generation")).longValue()).isEqualTo(prepared ? 0 : 1);
            assertThat(execution.get("execution_state")).isEqualTo(prepared ? "PREPARED" : settled ? "SETTLED"
                    : fault.equals("spring-kill") ? "EXECUTING" : "UNKNOWN");
            assertThat(execution.get("execution_status")).isEqualTo(settled ? "success" : null);
            if (!settled) {
                assertThat(execution.get("result_json")).isNull();
            }
            assertOwner(execution);
            var session = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session WHERE harness_session_id = ?",
                    ready.path("sessionId").asText());
            assertThat(session.get("session_state")).isEqualTo("READY");
            assertThat(session.get("runtime_session_id")).isEqualTo(execution.get("runtime_session_id"));
            assertThat(session.get("binding_id")).isEqualTo(execution.get("binding_id"));
            assertThat(jdbc.queryForList("SELECT binding_state FROM ma_runtime_binding WHERE tenant_id = ?", String.class,
                    tenant)).containsExactly("READY");
            Path proof = root.resolve("workspace/child/proof.txt");
            assertThat(proof).isRegularFile();
            assertThat(Files.readString(proof)).isEqualTo(settled ? "xx" : "x");
            assertThat(root.resolve("workspace/proof.txt")).doesNotExist();
            assertJournal(report, prepared);
        }

        private void assertJournal(JsonNode report, boolean prepared) throws Exception {
            String session = ready.path("sessionId").asText();
            var journal = jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION_JOURNAL_TX.columns() + " FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ? ORDER BY journal_revision", tenant, session);
            var transactionIds = new HashSet<String>();
            var eventIds = new HashSet<String>();
            var events = new ArrayList<JsonNode>();
            long revision = 0;
            long sequence = 0;
            for (var transaction : journal) {
                assertThat(((Number) transaction.get("journal_revision")).longValue()).isEqualTo(++revision);
                assertThat(transactionIds.add(transaction.get("transaction_id").toString())).isTrue();
                byte[] bytes = (byte[]) transaction.get("record_bytes");
                for (String line : new String(bytes, StandardCharsets.UTF_8).lines().toList()) {
                    JsonNode record = JSON.readTree(line);
                    if (!record.path("subtype").asText().equals("managed_session_event_v1")) {
                        continue;
                    }
                    JsonNode event = record.path("managedSession");
                    assertThat(event.path("sequence").asLong()).isEqualTo(++sequence);
                    assertThat(eventIds.add(event.path("eventId").asText())).isTrue();
                    assertThat(event.path("sessionKey").path("sessionId").asText()).isEqualTo(session);
                    events.add(event);
                }
            }
            var head = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                    tenant, session);
            assertThat(((Number) head.get("journal_revision")).longValue()).isEqualTo(revision);
            assertThat(((Number) head.get("committed_sequence")).longValue()).isEqualTo(sequence);
            Object checkpointId = head.get("latest_checkpoint_resource_id");
            // Led by the indexed session scope key, as in HostedGateTestSupport:
            // the raw tenant+session form scans the lane's accumulated ma_resource rows.
            byte[] checkpoint = jdbc.queryForObject("SELECT inline_bytes FROM ma_resource"
                    + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND tenant_id = ? AND session_id = ?",
                    byte[].class, tenant, session, checkpointId, tenant, session);
            JsonNode saved = JSON.readTree(checkpoint);
            assertThat(saved.path("continuation").path("phase").asText()).isEqualTo(prepared ? "before_model" : "await_runtime");
            assertThat(events.stream().filter(event -> event.path("kind").asText().equals("input.accepted")
                    && event.path("payload").path("turnId").equals(report.path("promptId")))).hasSize(1);
            assertThat(events.stream().filter(event -> event.path("kind").asText().equals("tool.intent"))).hasSize(prepared ? 0 : 1);
            assertThat(events.stream().filter(event -> event.path("kind").asText().equals("turn.settled"))).isEmpty();
            assertThat(events.stream().filter(event -> event.path("kind").asText().equals("message.committed")
                    && event.path("payload").path("role").asText().equals("tool_result"))).isEmpty();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                    + " AND kind = 'managed-tool-outcome' AND tenant_id = ? AND session_id = ?",
                    Integer.class, tenant, session, tenant, session))
                    .isZero();
            JsonNode target = report.path("target");
            if (fault.equals("harness-result")) {
                assertThat(target.path("transactionId").asText()).isNotBlank();
                assertThat(transactionIds).doesNotContain(target.path("transactionId").asText());
            }
            assertThat(report.path("restoreTransactions").isArray()).isTrue();
            assertThat(report.path("restoreTransactions").size()).isPositive();
            for (JsonNode restored : report.path("restoreTransactions")) {
                var matching = journal.stream().filter(transaction -> transaction.get("transaction_id")
                        .equals(restored.path("transactionId").asText())).toList();
                assertThat(matching).hasSize(1);
                assertThat((byte[]) matching.getFirst().get("record_bytes"))
                        .isEqualTo(Base64.getDecoder().decode(restored.path("recordBytesBase64").asText()));
                assertThat(matching.getFirst().get("record_digest")).isEqualTo(restored.path("recordDigest").asText());
            }
        }

        @Override
        public void close() throws Exception {
            if (controller != null) {
                controller.stop(0);
            }
            if (driver != null) {
                processes.addAll(driver.descendants().toList());
            }
            if (spring != null) {
                processes.addAll(spring.descendants().toList());
            }
            if (brokerSidecar != null) {
                processes.addAll(brokerSidecar.descendants().toList());
            }
            processes.forEach(ProcessHandle::destroyForcibly);
            for (ProcessHandle process : processes) {
                HostedProcessLiveness.awaitStopped(process, Duration.ofSeconds(10), "process cleanup");
            }
            if (driver != null) {
                assertThat(driver.waitFor(5, TimeUnit.SECONDS)).isTrue();
            }
            if (spring != null) {
                assertThat(spring.waitFor(5, TimeUnit.SECONDS)).isTrue();
            }
            if (brokerSidecar != null) {
                assertThat(brokerSidecar.waitFor(5, TimeUnit.SECONDS)).isTrue();
            }
        }
    }

    private static boolean stopped(ProcessHandle worker) {
        try {
            Process ps = new ProcessBuilder("ps", "-o", "stat=", "-p", Long.toString(worker.pid())).start();
            if (!ps.waitFor(2, TimeUnit.SECONDS)) {
                ps.destroyForcibly();
                return false;
            }
            return ps.exitValue() == 0 && new String(ps.getInputStream().readAllBytes(), StandardCharsets.UTF_8).trim().startsWith("T");
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }

    private static void await(BooleanSupplier condition, int seconds, String description) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
        while (!condition.getAsBoolean()) {
            assertThat(System.nanoTime()).as(description).isLessThan(deadline);
            Thread.sleep(20);
        }
    }

    private static String required(String key) {
        String value = System.getProperty(key);
        assertThat(value).as("Pass -D%s", key).isNotBlank();
        return value;
    }
}
