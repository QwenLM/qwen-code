package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;

/**
 * Boot-lease phase 1 acceptance (#20215; boot-lease design §8 and §9) on the packaged stack: in-JVM Spring on
 * MySQL, real pull-mode Harnesses whose work channel runs through a relay, and a model stub. A killed Harness's
 * Sessions complete on a survivor within 70 s, held Sessions are writable within 15 s of the first good poll after a
 * 90 s poll outage, and a Harness without boot leases keeps short leases beside one with them.
 */
class HostedBootLeaseFaultGatesIT {
    private static final String TOKEN = "boot-lease-local-fixture";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final String POLL = "/internal/managed-harness-work/v1/poll";
    private static final String BOOT_LEASE = "boot-lease/1";
    // The Harness's own writer lease, and the longer one it takes under a boot lease.
    private static final long SHORT_LEASE_MILLIS = 60_000;
    private static final long BOOT_BOUNDED_LEASE_MILLIS = 300_000;
    private static final int SESSIONS = 3;

    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newHttpClient();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    private final Map<String, Process> harnesses = new ConcurrentHashMap<>();
    private final Map<String, String> boots = new ConcurrentHashMap<>();
    // Instances whose polls the relay rewrites: without boot-lease/1, or without free slots.
    private final Set<String> withoutBootLease = ConcurrentHashMap.newKeySet();
    private final Set<String> withoutSlots = ConcurrentHashMap.newKeySet();
    private volatile boolean outage;
    private volatile boolean outageLifted;
    private final AtomicLong firstPollAfterOutage = new AtomicLong();
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;
    private String tenant;
    private String node;
    private Path cli;
    private Path decoy;
    private int port;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;
    private HttpServer model;
    private ExecutorService modelExecutor;
    private HostedLifecycleRelay relay;

    @Test
    @Timeout(300)
    void aKilledHarnessesSessionsCompleteOnTheSurvivorWithinSeventySecondsOnMySql() throws Exception {
        boot();
        startHarness("harness-a");
        List<String> sessions = warmSessions("kill", SESSIONS);
        for (String session : sessions) {
            assertBootBounded(session, "harness-a");
        }
        startHarness("harness-b");
        until("harness-b accepts claims", Duration.ofSeconds(60), () -> spring.getBean(HarnessConnector.class)
                .acceptsWorkPullClaims("harness-b", boots.get("harness-b")));
        Map<String, Long> epochs = new LinkedHashMap<>();
        for (String session : sessions) {
            epochs.put(session, placement(session).path("epoch").asLong());
        }

        long killed = System.nanoTime();
        kill("harness-a");
        Map<String, String> turns = submit(sessions, "BOOT_LEASE_AFTER_KILL");
        List<Long> elapsed = awaitCompleted(turns, killed, Duration.ofSeconds(150));

        System.out.println("BOOT_LEASE_EVIDENCE case=sigkill-takeover elapsedMsFromKill=" + elapsed);
        assertThat(elapsed).as("each Session's next Turn completes within 70 s of the kill")
                .allMatch(millis -> millis <= 70_000);
        for (String session : sessions) {
            JsonNode moved = placement(session);
            assertThat(moved.path("instance").asText()).isEqualTo("harness-b");
            assertThat(moved.path("boot").asText()).isEqualTo(boots.get("harness-b"));
            assertThat(moved.path("epoch").asLong()).isGreaterThan(epochs.get(session));
            assertBootBounded(session, "harness-b");
        }
        assertFixtureHealthy();
    }

    @Test
    @Timeout(300)
    void heldSessionsAcceptTurnsWithinFifteenSecondsOfTheFirstPollAfterANinetySecondOutageOnMySql() throws Exception {
        boot();
        startHarness("harness-a");
        List<String> sessions = warmSessions("outage", SESSIONS);
        for (String session : sessions) {
            assertBootBounded(session, "harness-a");
        }
        long epochBefore = bootEpoch("harness-a");

        outage = true;
        Thread.sleep(90_000);
        assertThat(bootLeaseRemaining("harness-a")).as("the boot lease lapsed during the outage").isNegative();
        for (String session : sessions) {
            assertThat(writerLeaseRemaining(session)).as("the stored writer lease still runs").isPositive();
        }
        outageLifted = true;
        outage = false;
        until("the first successful poll after the outage", Duration.ofSeconds(60),
                () -> firstPollAfterOutage.get() != 0);
        long firstPoll = firstPollAfterOutage.get();
        Map<String, String> turns = submit(sessions, "BOOT_LEASE_AFTER_OUTAGE");
        List<Long> elapsed = awaitCompleted(turns, firstPoll, Duration.ofSeconds(90));

        System.out.println("BOOT_LEASE_EVIDENCE case=poll-outage elapsedMsFromFirstPoll=" + elapsed);
        assertThat(elapsed).as("each held Session's next Turn completes within 15 s of the first good poll")
                .allMatch(millis -> millis <= 15_000);
        assertThat(bootEpoch("harness-a")).as("the lapsed boot lease came back at a new epoch")
                .isGreaterThan(epochBefore);
        for (String session : sessions) {
            assertThat(placement(session).path("boot").asText()).isEqualTo(boots.get("harness-a"));
            assertBootBounded(session, "harness-a");
        }
        assertFixtureHealthy();
    }

    /**
     * The relay removes boot-lease/1 from one Harness's polls: Java sees a Harness that predates the feature, and that
     * Harness receives exactly what a control plane without it sends, so both sides' fallbacks run.
     */
    @Test
    @Timeout(240)
    void aHarnessWithoutBootLeasesKeepsShortLeasesBesideOneWithThemOnMySql() throws Exception {
        withoutBootLease.add("harness-old");
        boot();
        startHarness("harness-old");
        String older = warmSessions("old", 1).get(0);
        assertShortLease(older, "harness-old");

        withoutSlots.add("harness-old");
        startHarness("harness-new");
        until("harness-new accepts claims", Duration.ofSeconds(60), () -> spring.getBean(HarnessConnector.class)
                .acceptsWorkPullClaims("harness-new", boots.get("harness-new")));
        String newer = warmSessions("new", 1).get(0);
        assertThat(placement(newer).path("instance").asText()).isEqualTo("harness-new");
        assertBootBounded(newer, "harness-new");

        Map<String, String> next = submit(List.of(older), "BOOT_LEASE_OLD_NEXT");
        awaitCompleted(next, System.nanoTime(), Duration.ofSeconds(60));
        assertThat(placement(older).path("boot").asText()).isEqualTo(boots.get("harness-old"));
        assertShortLease(older, "harness-old");
        assertFixtureHealthy();
    }

    private void boot() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("Requires real MySQL").startsWith("jdbc:mysql:");
        tenant = "boot-lease-" + UUID.randomUUID().toString().substring(0, 8);
        cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath();
        assertThat(cli).as("Build and bundle the CLI first").isRegularFile();
        node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with an absolute Node.js 22+ path").isNotBlank();
        temporary = temporary.toRealPath();
        decoy = Files.createDirectory(temporary.resolve("harness-decoy"));
        Files.createDirectory(temporary.resolve("broker"));
        Path root = Files.createDirectory(temporary.resolve("workspace-0"));
        Files.createDirectory(root.resolve("child"));
        port = reservePort();
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelExecutor = Executors.newVirtualThreadPerTaskExecutor();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::modelReply);
        model.start();
        relay = new HostedLifecycleRelay();
        relay.backend(URI.create("http://127.0.0.1:" + port));
        relay.fault(new HostedLifecycleRelay.Fault() {
            @Override
            public HostedLifecycleRelay.DirectResponse respond(HostedLifecycleRelay.Request request) {
                return outage && POLL.equals(request.path())
                        ? new HostedLifecycleRelay.DirectResponse(503, "application/json",
                                "{\"error\":{\"code\":\"fixture_poll_outage\"}}".getBytes(StandardCharsets.UTF_8))
                        : null;
            }

            @Override
            public byte[] rewriteRequest(HostedLifecycleRelay.Request request) throws Exception {
                if (!POLL.equals(request.path()) || request.body().length == 0) {
                    return request.body();
                }
                ObjectNode poll = (ObjectNode) json.readTree(request.body());
                String instance = poll.path("instanceId").asText();
                if (withoutBootLease.contains(instance)) {
                    dropBootLease(poll.path("features"));
                    dropBootLease(poll.path("capabilities").path("features"));
                }
                if (withoutSlots.contains(instance)) {
                    poll.put("freeSlots", 0);
                }
                return json.writeValueAsBytes(poll);
            }

            @Override
            public boolean after(HostedLifecycleRelay.Request request, int status) {
                if (outageLifted && POLL.equals(request.path()) && status == 200) {
                    firstPollAfterOutage.compareAndSet(0, System.nanoTime());
                }
                return true;
            }
        });
        startSpring(root);
    }

    private static void dropBootLease(JsonNode features) {
        if (features instanceof ArrayNode list) {
            for (int index = list.size() - 1; index >= 0; index--) {
                if (BOOT_LEASE.equals(list.get(index).asText())) {
                    list.remove(index);
                }
            }
        }
    }

    private void startSpring(Path root) {
        List<String> arguments = List.of("--server.address=127.0.0.1", "--server.port=" + port,
                "--spring.datasource.url=" + System.getProperty("mysql.url"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username=" + System.getProperty("mysql.user", "root"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + port,
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.harness.request-timeout=10s",
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.durable-local-process=false",
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled="
                        + "Linux".equals(System.getProperty("os.name")),
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + decoy,
                "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("broker"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=boot-lease-fixture",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + root);
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> context.getBeanFactory().registerSingleton("bootLeaseAuthentication",
                        HostedGateTestSupport.authentication(tenant, "boot-lease")))
                .run(arguments.toArray(String[]::new));
        jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES (?, 'workspace-0', 1, 'storage-0',"
                + " 'Boot lease', ?, ?, 'ACTIVE')", tenant, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES (?, 'workspace-0', ?, 'OPERATOR')", tenant, "actor".getBytes(StandardCharsets.UTF_8));
        if ("Linux".equals(System.getProperty("os.name"))) {
            spring.getBean(WorkspaceStorageGuard.class).register(tenant, "storage-0", UUID.randomUUID().toString());
        }
    }

    // A cold pull-only Harness: its own HOME, QWEN_HOME and log.
    private void startHarness(String instance) throws Exception {
        Path home = Files.createDirectory(temporary.resolve(instance + "-home"));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        Path healthFile = home.resolve("hosted-harness-health.json");
        String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")), "model", Map.of("name", "boot-lease"),
                "telemetry", Map.of("enabled", false), "modelProviders", Map.of("openai", List.of(Map.of(
                        "id", "boot-lease", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
        Path log = temporary.resolve(instance + ".log");
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--require-auth", "--no-web", "--workspace", decoy.toString(),
                "--managed-runtime-broker-url", "http://127.0.0.1:" + port,
                "--managed-runtime-broker-token", TOKEN)
                .directory(decoy.toFile()).redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.appendTo(log.toFile()));
        Map<String, String> environment = builder.environment();
        environment.clear();
        for (String name : List.of("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT")) {
            if (System.getenv(name) != null) {
                environment.put(name, System.getenv(name));
            }
        }
        environment.putAll(Map.of("HOME", home.toString(), "USERPROFILE", home.toString(), "QWEN_HOME",
                config.toString(), "QWEN_RUNTIME_DIR", home.resolve("runtime").toString(),
                "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(), "OPENAI_API_KEY",
                "fake-local-key", "OPENAI_BASE_URL", modelUrl, "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST, "TMPDIR", temporary.toString()));
        environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", instance);
        environment.put("QWEN_MANAGED_HARNESS_WORK_URL", relay.uri().toString());
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, temporary.resolve(name + ".json").toString());
        }
        Process process = builder.start();
        harnesses.put(instance, process);
        boots.put(instance, HostedGateTestSupport.awaitHarnessHealth(process, healthFile, log).path("bootId").asText());
        HostedGateTestSupport.awaitHarnessContract(spring);
    }

    private void kill(String instance) throws Exception {
        Process process = harnesses.get(instance);
        process.descendants().forEach(ProcessHandle::destroyForcibly);
        process.destroyForcibly();
        assertThat(process.waitFor(20, TimeUnit.SECONDS)).as("the killed Harness exited").isTrue();
    }

    /** New Sessions, each placed by its first Turn on whichever Harness may claim it. */
    private List<String> warmSessions(String name, int count) throws Exception {
        List<String> sessions = new ArrayList<>();
        for (int index = 0; index < count; index++) {
            String session = request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code",
                    "input", List.of(), "workspace", Map.of("workspace_id", "workspace-0", "cwd_relative", "child")),
                    "session-" + name + "-" + index).path("id").asText();
            sessions.add(session);
        }
        awaitCompleted(submit(sessions, "BOOT_LEASE_WARM"), System.nanoTime(), Duration.ofSeconds(120));
        return sessions;
    }

    private Map<String, String> submit(List<String> sessions, String marker) throws Exception {
        Map<String, String> turns = new LinkedHashMap<>();
        for (String session : sessions) {
            turns.put(session, request("POST", "/v1/agents/sessions/" + session + "/events", Map.of(
                    "type", "agent.session.input.message", "input", List.of(Map.of("type", "input_text",
                            "text", marker))), marker + "-" + session).path("turn_id").asText());
        }
        return turns;
    }

    /** Milliseconds from {@code since} until each Turn was seen completed, in submission order. */
    private List<Long> awaitCompleted(Map<String, String> turns, long since, Duration limit) throws Exception {
        Map<String, Long> seen = new ConcurrentHashMap<>();
        until("Turns " + turns.values() + " complete", limit, () -> {
            for (var turn : turns.entrySet()) {
                String status = jdbc.queryForObject("SELECT status FROM ma_turn WHERE session_id = ? AND turn_id = ?",
                        String.class, turn.getKey(), turn.getValue());
                assertThat(status).as("Turn %s", turn.getValue()).isNotEqualTo("FAILED");
                if ("COMPLETED".equals(status)) {
                    seen.putIfAbsent(turn.getKey(), System.nanoTime());
                }
            }
            return seen.size() == turns.size();
        });
        return turns.keySet().stream().map(session -> TimeUnit.NANOSECONDS.toMillis(seen.get(session) - since))
                .toList();
    }

    /** The writer holds a lease longer than its own, stamped with the boot's current lease epoch. */
    private void assertBootBounded(String session, String instance) {
        Map<String, Object> head = head(session);
        assertThat(head.get("writer_boot_epoch")).as("writer boot epoch of %s", session).isNotNull();
        assertThat(((Number) head.get("writer_boot_epoch")).longValue()).isEqualTo(bootEpoch(instance));
        assertThat(((Number) head.get("remaining")).longValue()).as("writer lease of %s", session)
                .isGreaterThan(SHORT_LEASE_MILLIS).isLessThanOrEqualTo(BOOT_BOUNDED_LEASE_MILLIS);
    }

    /** The writer holds only its own lease, and its boot never got a lease row. */
    private void assertShortLease(String session, String instance) {
        Map<String, Object> head = head(session);
        assertThat(head.get("writer_boot_epoch")).as("writer boot epoch of %s", session).isNull();
        assertThat(((Number) head.get("remaining")).longValue()).as("writer lease of %s", session)
                .isPositive().isLessThanOrEqualTo(SHORT_LEASE_MILLIS);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_boot WHERE boot_id = ?", Long.class,
                boots.get(instance))).isZero();
    }

    private Map<String, Object> head(String session) {
        return jdbc.queryForMap("SELECT writer_boot_epoch, CAST(writer_lease_until AS SIGNED) - ("
                + ManagedSchemaTime.SQL_NOW + ") AS remaining FROM ma_session_head WHERE tenant_id = ?"
                + " AND session_id = ? AND head_kind = 'MANAGED_SESSION'", tenant, session);
    }

    private long writerLeaseRemaining(String session) {
        return ((Number) head(session).get("remaining")).longValue();
    }

    private long bootEpoch(String instance) {
        return jdbc.queryForObject("SELECT lease_epoch FROM ma_harness_boot WHERE boot_id = ?", Long.class,
                boots.get(instance));
    }

    private long bootLeaseRemaining(String instance) {
        return jdbc.queryForObject("SELECT CAST(lease_until AS SIGNED) - (" + ManagedSchemaTime.SQL_NOW
                + ") FROM ma_harness_boot WHERE boot_id = ?", Long.class, boots.get(instance));
    }

    private JsonNode placement(String session) {
        Map<String, Object> row = jdbc.queryForMap("SELECT harness_instance_id, harness_owner_boot_id,"
                + " harness_placement_epoch FROM ma_session WHERE tenant_id = ? AND session_id = ?", tenant, session);
        return json.createObjectNode().put("instance", (String) row.get("harness_instance_id"))
                .put("boot", (String) row.get("harness_owner_boot_id"))
                .put("epoch", ((Number) row.get("harness_placement_epoch")).longValue());
    }

    private JsonNode request(String method, String path, Object body, String key) throws Exception {
        HttpResponse<String> response = http.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(60)).header("X-Qwen-Tenant-Id", tenant)
                .header("Accept", "application/json").header("Content-Type", "application/json")
                .header("Idempotency-Key", key)
                .method(method, HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body))).build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body()).isEqualTo(202);
        return json.readTree(response.body());
    }

    // Answers every Turn at once with text.
    private void modelReply(HttpExchange exchange) throws IOException {
        try (exchange) {
            exchange.getRequestBody().readAllBytes();
            var chunk = json.createObjectNode().put("id", "boot-lease").put("object", "chat.completion.chunk")
                    .put("created", 1).put("model", "boot-lease");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            choice.putObject("delta").put("role", "assistant").put("content", "BOOT_LEASE_DONE");
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", "stop");
            byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        }
    }

    private void assertFixtureHealthy() {
        assertThat(modelFailure.get()).as("model stub").isNull();
        assertThat(relay.failure()).as("work relay").isNull();
    }

    // Sleeps between checks, so the case's @Timeout interrupt ends the wait.
    private static void until(String what, Duration limit, Callable<Boolean> condition) throws Exception {
        long deadline = System.nanoTime() + limit.toNanos();
        while (!condition.call()) {
            assertThat(System.nanoTime()).as("Timed out awaiting %s", what).isLessThan(deadline);
            Thread.sleep(200);
        }
    }

    @AfterEach
    void stop() throws Exception {
        for (Process process : harnesses.values()) {
            process.descendants().forEach(ProcessHandle::destroyForcibly);
            process.destroyForcibly();
            process.waitFor(10, TimeUnit.SECONDS);
        }
        if (spring != null) {
            spring.close();
        }
        if (relay != null) {
            relay.close();
        }
        if (model != null) {
            model.stop(0);
        }
        if (modelExecutor != null) {
            modelExecutor.close();
        }
        // Last, so a failed copy cannot leave this context running into the next class in the fork.
        if (tenant != null) {
            Path cases = Files.createDirectories(Path.of("target", "boot-lease-cases", tenant));
            for (String instance : harnesses.keySet()) {
                Path log = temporary.resolve(instance + ".log");
                if (Files.exists(log)) {
                    Files.copy(log, cases.resolve(instance + ".log"), StandardCopyOption.REPLACE_EXISTING);
                }
            }
        }
    }
}
