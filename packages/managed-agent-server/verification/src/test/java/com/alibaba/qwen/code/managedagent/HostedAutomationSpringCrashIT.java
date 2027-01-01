/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.automation.ManagedAutomationService;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.repository.AutomationShards;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;

// FG11c slice 2 (issue #14446): the Spring-side crash gates for the
// automation domains. The scanner and its lease live in Spring, so the
// control plane runs in its own JVM (HostedAutomationCrashFixtureMain) and
// the IT kills it with a POSIX signal mid-fire. This class starts with the
// fixture plumbing and the first crash window; the remaining windows land
// on top of the same lifecycle.
class HostedAutomationSpringCrashIT {
    private static final String MODEL = "fg11c2-model";
    private static final String TOKEN = "fg11-harness-token";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private final ObjectMapper json = new ObjectMapper();
    private final StringBuilder harnessLog = new StringBuilder();
    private final List<String> modelPrompts =
            Collections.synchronizedList(new ArrayList<>());
    private final AtomicInteger shellSteps = new AtomicInteger();

    @TempDir
    private Path temporary;

    private HttpServer model;
    private int modelPort;
    private Process harness;
    private int brokerPort = -1;
    private Process fixture;
    private Process publisher;
    private JdbcTemplate jdbc;
    private String controlUrl;
    private String internalUrl;
    private String publicUrl;
    private String tenant;
    private int fixtureInternalPort;
    private int fixturePublicPort;
    private String fixtureDatabaseUrl;
    private IsolatedManagedSchemaMySqlTestDatabase isolated;
    private final List<ProcessHandle> workers = new ArrayList<>();

    @AfterEach
    void tearDown() throws Exception {
        stopDurableWorkers();
        if (publisher != null) {
            publisher.destroyForcibly();
            publisher.waitFor(10, TimeUnit.SECONDS);
            publisher = null;
        }
        // A recovered input can start a worker before its handle reaches the ledger.
        if (fixture != null) {
            workers.addAll(fixture.descendants().toList());
            fixture.destroyForcibly();
            fixture.waitFor(10, TimeUnit.SECONDS);
            fixture = null;
        }
        workers.forEach(ProcessHandle::destroyForcibly);
        if (harness != null) {
            harness.descendants().forEach(child -> child.destroyForcibly());
            harness.destroyForcibly();
            harness = null;
        }
        if (model != null) {
            model.stop(0);
            model = null;
        }
        // Drop the owned database only after the children are gone: an open
        // pooled connection would hold the metadata lock DROP DATABASE needs.
        if (isolated != null) {
            isolated.close();
            isolated = null;
        }
        for (var worker : workers) {
            HostedProcessLiveness.awaitStopped(worker, Duration.ofSeconds(10), "automation worker cleanup");
        }
    }

    private void stopDurableWorkers() {
        if (jdbc == null || tenant == null) {
            return;
        }
        try {
            List<String> handles = jdbc.queryForList(
                    "SELECT resource_handle_json FROM ma_runtime_binding"
                            + " WHERE tenant_id = ? AND resource_handle_json IS NOT NULL",
                    String.class, tenant);
            for (String raw : handles) {
                JsonNode handle = json.readTree(raw);
                long pid = handle.path("pid").asLong(-1L);
                if (pid > 0) {
                    ProcessHandle.of(pid).ifPresent(process -> {
                        process.descendants().forEach(ProcessHandle::destroyForcibly);
                        process.destroyForcibly();
                    });
                }
            }
        } catch (Exception ignored) {
            // Best-effort cleanup for durable workers on failed or partial runs.
        }
    }

    @Test
    @Timeout(600)
    void fg11c2ScannerFiresOneOccurrenceOnMySql() throws Exception {
        assertThat(System.getProperty("os.name"))
                .as("FG11c slice 2 sends POSIX signals")
                .doesNotContainIgnoringCase("windows");
        assertThat(System.getProperty("mysql.url"))
                .as("FG11c slice 2 requires -Dmysql.url")
                .startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user"))
                .as("FG11c slice 2 requires -Dmysql.user").isNotBlank();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(
                new DriverManagerDataSource(required("mysql.url"),
                        required("mysql.user"),
                        System.getProperty("mysql.password", "")));
        jdbc.setQueryTimeout(10);
        temporary = temporary.toRealPath();
        String tenantName = UUID.randomUUID().toString();
        startModel();
        Path root = Files.createDirectories(temporary.resolve("fire"));
        startFixture(root, tenantName);
        startHarness();
        // The control plane drives one scanner tick: with no definition
        // armed the tick must succeed and leave the ledger empty, which is
        // the baseline every crash case is measured against.
        control("scan", "");
        assertThat(occurrences(tenant)).as("no definition, no occurrence")
                .isZero();
        assertThat(fixture.isAlive()).as("fixture survived the tick").isTrue();
        assertThat(internalUrl).startsWith("http://127.0.0.1:");

        String session = createSession("fire");
        String definition = apiRequest("POST", "/v1/agent-automations",
                definition(session, "FG11C2_FIRE"), "fg11c2-def", 202)
                .path("id").asText();
        assertThat(definition).startsWith("asch_");
        // One scanner tick must open a slot for the every-minute definition.
        control("scan", "");
        await("occurrence for the definition", 120, () -> {
            Integer count = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_schedule_occurrence"
                            + " WHERE tenant_id = ? AND schedule_id = ?",
                    Integer.class, tenant, definition);
            return count != null && count > 0 ? true : null;
        });
    }

    private int occurrences(String tenant) {
        Integer count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_schedule_occurrence"
                        + " WHERE tenant_id = ?", Integer.class, tenant);
        return count == null ? 0 : count;
    }

    private void control(String endpoint, String query) throws Exception {
        controlAt(controlUrl, endpoint, query);
    }

    private void controlAt(String base, String endpoint, String query)
            throws Exception {
        HttpRequest request = HttpRequest.newBuilder(URI.create(base
                + "/control/" + endpoint + (query.isEmpty() ? "" : "?"
                        + query))).timeout(Duration.ofSeconds(10)).POST(
                HttpRequest.BodyPublishers.noBody()).build();
        HttpResponse<String> response = HttpClient.newHttpClient()
                .send(request, HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as(response.body()).isEqualTo(204);
    }

    private record Child(Process process, String controlUrl,
            String publicUrl) {
    }

    private Child startChild(Path root, String tenant, int internalPort,
            int publicPort, int broker, int storeBasePort) throws Exception {
        return startChild(root, tenant, internalPort, publicPort, broker,
                storeBasePort, null, 0, null, Map.of());
    }

    private Child startChild(Path root, String tenant, int internalPort,
            int publicPort, int broker, int storeBasePort, Path ossDir,
            int publicationPort, String role) throws Exception {
        return startChild(root, tenant, internalPort, publicPort, broker,
                storeBasePort, ossDir, publicationPort, role, Map.of());
    }

    private Child startChild(Path root, String tenant, int internalPort,
            int publicPort, int broker, int storeBasePort, Path ossDir,
            int publicationPort, String role, Map<String, String> extraEnv)
            throws Exception {
        if (fixtureDatabaseUrl == null) {
            // Cases that do not need a private database share the one the
            // pass provided.
            fixtureDatabaseUrl = required("mysql.url");
        }
        Path log = root.resolve("fixture.log");
        Files.deleteIfExists(root.resolve("ready.json"));
        ProcessBuilder builder = new ProcessBuilder(
                Path.of(System.getProperty("java.home"), "bin", "java")
                        .toString(),
                "-cp", System.getProperty("java.class.path"),
                HostedAutomationCrashFixtureMain.class.getName(),
                root.toString(), required("node.executable"),
                cliEntry().toString(), tenant,
                String.valueOf(internalPort), String.valueOf(broker),
                String.valueOf(publicPort), String.valueOf(storeBasePort));
        builder.environment().put("FG11C_MYSQL_URL", fixtureDatabaseUrl);
        builder.environment().put("FG11C_MYSQL_USER", required("mysql.user"));
        builder.environment().put("FG11C_MYSQL_PASSWORD",
                System.getProperty("mysql.password", ""));
        if (ossDir != null) {
            builder.environment().put("FG11F_OSS_DIR", ossDir.toString());
        }
        if (publicationPort > 0) {
            builder.environment().put("FG11F_PUBLICATION_PORT",
                    String.valueOf(publicationPort));
        }
        if (role != null) {
            builder.environment().put("FG11F_ROLE", role);
        }
        builder.environment().putAll(extraEnv);
        Process process = builder.redirectErrorStream(true)
                .redirectOutput(log.toFile()).start();
        try {
            await("fixture ready", 90, () -> {
                if (!process.isAlive()) {
                    return new IllegalStateException("fixture exited:\n"
                            + HostedChannelGateSupport.safeRead(log));
                }
                return Files.exists(root.resolve("ready.json")) ? true : null;
            });
            JsonNode ready = json.readTree(
                    Files.readString(root.resolve("ready.json")));
            String childControlUrl = ready.path("controlUrl").asText();
            if (!"publisher".equals(role) && internalPort != 0
                    && harness != null && harness.isAlive()) {
                await("harness contract ready", 60,
                        () -> harnessContractReady(childControlUrl) ? true : null);
            }
            return new Child(process, childControlUrl,
                    ready.path("publicUrl").asText());
        } catch (Exception | AssertionError failure) {
            process.destroyForcibly();
            if (!process.waitFor(15, TimeUnit.SECONDS)) {
                failure.addSuppressed(new IllegalStateException("fixture did not exit"));
            }
            failure.addSuppressed(new IllegalStateException("fixture log:\n"
                    + HostedChannelGateSupport.safeRead(log)));
            throw failure;
        }
    }

    private void startFixture(Path root, String tenant) throws Exception {
        startFixture(root, tenant, null, 0, Map.of());
    }

    private void startFixture(Path root, String tenant,
            Map<String, String> extraEnv) throws Exception {
        startFixture(root, tenant, null, 0, extraEnv);
    }

    private void startFixture(Path root, String tenant, Path ossDir,
            int publicationPort) throws Exception {
        startFixture(root, tenant, ossDir, publicationPort, Map.of());
    }

    private void startFixture(Path root, String tenant, Path ossDir,
            int publicationPort, Map<String, String> extraEnv)
            throws Exception {
        if (fixtureInternalPort == 0) {
            fixtureInternalPort = reservePort();
            fixturePublicPort = reservePort();
        }
        brokerPort = fixtureInternalPort;
        Child child = startChild(root, tenant, fixtureInternalPort,
                fixturePublicPort, brokerPort, fixtureInternalPort, ossDir,
                publicationPort, null, extraEnv);
        fixture = child.process();
        controlUrl = child.controlUrl();
        publicUrl = child.publicUrl();
        internalUrl = json.readTree(
                Files.readString(root.resolve("ready.json")))
                .path("internalUrl").asText();
        this.tenant = tenant;
    }

    private Child startPublisher(Path root, String tenant,
            int publisherInternalPort, int publisherPublicPort, Path ossDir)
            throws Exception {
        Child child = startChild(root, tenant, publisherInternalPort,
                publisherPublicPort, publisherInternalPort,
                publisherInternalPort, ossDir, publisherInternalPort,
                "publisher");
        publisher = child.process();
        return child;
    }

    private void killPublisher() throws Exception {
        assertThat(publisher).as("a publisher to kill").isNotNull();
        publisher.destroyForcibly();
        assertThat(publisher.waitFor(15, TimeUnit.SECONDS))
                .as("the killed publisher generation exited").isTrue();
        publisher = null;
    }

    private void startModel() throws IOException {
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelPort = model.getAddress().getPort();
        model.createContext("/v1/chat/completions", this::respondToModel);
        model.start();
    }

    private void respondToModel(HttpExchange exchange) throws IOException {
        try {
            JsonNode body = json.readTree(exchange.getRequestBody());
            String prompt = body.toString();
            modelPrompts.add(prompt);
            String lastUser = "";
            for (JsonNode message : body.path("messages")) {
                if ("user".equals(message.path("role").asText())) {
                    lastUser = message.path("content").toString();
                }
            }
            if (lastUser.contains("FG11F_SHELL")
                    && shellSteps.getAndIncrement() == 0) {
                ObjectNode call = json.createObjectNode()
                        .put("id", "fg11f2-fixture")
                        .put("object", "chat.completion.chunk")
                        .put("created", 0).put("model", MODEL);
                ObjectNode callChoice = call.putArray("choices").addObject()
                        .put("index", 0);
                callChoice.putObject("delta").put("role", "assistant")
                        .putArray("tool_calls").addObject()
                        .put("index", 0).put("id", "fg11f2-tool")
                        .put("type", "function")
                        .putObject("function").put("name", "run_shell_command")
                        .put("arguments", json.writeValueAsString(Map.of(
                                "command",
                                "head -c 2097152 /dev/zero | tr '\\0' a",
                                "description",
                                "Write the publication proof")));
                callChoice.putNull("finish_reason");
                String first = "data: " + json.writeValueAsString(call) + "\n\n";
                callChoice.putObject("delta");
                callChoice.put("finish_reason", "tool_calls");
                byte[] toolCall = (first + "data: "
                        + json.writeValueAsString(call)
                        + "\n\ndata: [DONE]\n\n")
                        .getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type",
                        "text/event-stream");
                exchange.sendResponseHeaders(200, toolCall.length);
                exchange.getResponseBody().write(toolCall);
                return;
            }
            ObjectNode chunk = json.createObjectNode();
            chunk.put("id", "fg11c2-fixture")
                    .put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", MODEL);
            ObjectNode choice = chunk.putArray("choices").addObject()
                    .put("index", 0);
            choice.putObject("delta").put("role", "assistant")
                    .put("content", "fg11c2-reply");
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", "stop");
            byte[] response = (first + "data: " + json.writeValueAsString(chunk)
                    + "\n\ndata: [DONE]\n\n").getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type",
                    "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } finally {
            exchange.close();
        }
    }

    private void startHarness() throws Exception {
        Path cli = cliEntry();
        String node = required("node.executable");
        Path home = Files.createDirectories(temporary.resolve("harness-home"));
        Path config = Files.createDirectories(home.resolve(".qwen"));
        Path workspace = Files.createDirectories(
                temporary.resolve("harness-workspace"));
        String modelUrl = "http://127.0.0.1:" + modelPort + "/v1";
        Files.writeString(config.resolve("settings.json"),
                json.writeValueAsString(Map.of("security", Map.of("auth",
                        Map.of("selectedType", "openai")), "model",
                        Map.of("name", MODEL), "telemetry",
                        Map.of("enabled", false), "modelProviders",
                        Map.of("openai", List.of(Map.of("id", MODEL,
                                "envKey", "OPENAI_API_KEY", "baseUrl",
                                modelUrl))))));
        Path healthFile = temporary.resolve("harness-runtime")
                .resolve("hosted-harness-health.json");
        Files.deleteIfExists(healthFile);
        ProcessBuilder builder = new ProcessBuilder(node, cli.toString(),
                "serve", "--profile", "hosted-harness", "--http-bridge",
                "--require-auth", "--no-web", "--workspace",
                workspace.toString(), "--managed-runtime-broker-url",
                "http://127.0.0.1:" + brokerPort,
                "--managed-runtime-broker-token", "fg11-broker-token")
                .directory(workspace.toFile()).redirectErrorStream(true);
        Map<String, String> environment = builder.environment();
        environment.clear();
        for (String name : List.of("PATH", "SystemRoot", "WINDIR", "COMSPEC",
                "PATHEXT")) {
            if (System.getenv(name) != null) {
                environment.put(name, System.getenv(name));
            }
        }
        environment.putAll(Map.of("HOME", home.toString(), "USERPROFILE",
                home.toString(), "QWEN_HOME", config.toString(),
                "QWEN_RUNTIME_DIR", temporary.resolve("harness-runtime").toString(),
                "OPENAI_API_KEY", "fake-local-key", "OPENAI_BASE_URL", modelUrl,
                "OPENAI_MODEL", MODEL, "QWEN_MODEL", MODEL,
                "QWEN_SERVER_TOKEN", TOKEN,
                "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST));
        environment.put("QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString());
        environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", "harness-1");
        environment.put("QWEN_MANAGED_HARNESS_WORK_URL",
                "http://127.0.0.1:" + brokerPort);
        environment.put("TMPDIR", temporary.toString());
        environment.put("TMP", temporary.toString());
        environment.put("TEMP", temporary.toString());
        environment.put("QWEN_CODE_SYSTEM_SETTINGS_PATH",
                temporary.resolve("system-settings.json").toString());
        environment.put("QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                temporary.resolve("system-defaults.json").toString());
        environment.put("QWEN_CODE_TRUSTED_FOLDERS_PATH",
                temporary.resolve("trusted-folders.json").toString());
        harness = builder.start();
        Thread.ofPlatform().daemon().start(() -> {
            try (var reader = harness.inputReader(StandardCharsets.UTF_8)) {
                char[] buffer = new char[2048];
                for (int count; (count = reader.read(buffer)) >= 0;) {
                    synchronized (harnessLog) {
                        harnessLog.append(buffer, 0, count);
                        if (harnessLog.length() > 32_768) {
                            harnessLog.delete(0, harnessLog.length() - 32_768);
                        }
                    }
                }
            } catch (IOException failure) {
                synchronized (harnessLog) {
                    harnessLog.append(failure);
                }
            }
        });
        await("harness ready", 90, () -> {
            if (!harness.isAlive()) {
                return new IllegalStateException("harness exited:\n"
                        + harnessLogSnapshot());
            }
            JsonNode health = HostedGateTestSupport.readHarnessHealth(healthFile);
            return health != null
                    && health.path("pid").asLong(-1L) == harness.pid()
                    && !health.path("bootId").asText("").isBlank()
                    ? true : null;
        });
        await("harness contract ready", 30,
                () -> harnessContractReady(controlUrl) ? true : null);
    }

    private boolean harnessContractReady(String base) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) URI.create(base + "/control/harness-ready")
                    .toURL().openConnection();
            connection.setConnectTimeout(1000);
            connection.setReadTimeout(1000);
            return connection.getResponseCode() == 204;
        } catch (IOException unavailable) {
            return false;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private static Path cliEntry() {
        Path cli = Path.of(System.getProperty("qwen.cli.entry",
                "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).as("Build and bundle the packaged CLI first")
                .isRegularFile();
        return cli;
    }

    private static String required(String name) {
        String value = System.getProperty(name);
        assertThat(value).as("Pass -D" + name).isNotBlank();
        return value;
    }

    private void await(String description, int seconds,
            Supplier<Object> probe) throws Exception {
        Object outcome;
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
        Throwable lastFailure = null;
        while (System.nanoTime() < deadline) {
            try {
                outcome = probe.get();
            } catch (RuntimeException failure) {
                lastFailure = failure;
                outcome = null;
            }
            if (Boolean.TRUE.equals(outcome)) {
                return;
            }
            if (outcome instanceof IllegalStateException failure) {
                throw failure;
            }
            if (outcome instanceof Exception failure) {
                throw failure;
            }
            Thread.sleep(200);
        }
        String suffix = lastFailure == null ? ""
                : "\nlast probe failure: " + lastFailure;
        throw new AssertionError(description + " timed out; harness log:\n"
                + harnessLogSnapshot() + suffix, lastFailure);
    }

    private boolean watermarkReached(String base) {
        try {
            HttpRequest request = HttpRequest.newBuilder(
                            URI.create(base
                                    + "/control/watermark-reached"))
                    .timeout(Duration.ofSeconds(5)).GET().build();
            HttpResponse<String> response = HttpClient.newHttpClient()
                    .send(request, HttpResponse.BodyHandlers.ofString());
            return response.statusCode() == 200
                    && response.body().contains("\"reached\":true");
        } catch (Exception unavailable) {
            return false;
        }
    }

    private Long watermarkSlot(String scheduleId) {
        return jdbc.queryForObject(
                "SELECT watermark_slot FROM ma_schedule WHERE tenant_id = ?"
                        + " AND schedule_id = ?", Long.class, tenant,
                scheduleId);
    }

    @Test
    @Timeout(600)
    void fg11c2SpringKillBeforeWatermarkNeverFiresTwice() throws Exception {
        assertThat(System.getProperty("os.name"))
                .as("FG11c slice 2 sends POSIX signals")
                .doesNotContainIgnoringCase("windows");
        assertThat(System.getProperty("mysql.url"))
                .as("FG11c slice 2 requires -Dmysql.url")
                .startsWith("jdbc:mysql:");
        String databaseUrl = freshDatabaseUrl();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(
                new DriverManagerDataSource(databaseUrl,
                        required("mysql.user"),
                        System.getProperty("mysql.password", "")));
        jdbc.setQueryTimeout(10);
        temporary = temporary.toRealPath();
        String tenantName = UUID.randomUUID().toString();
        startModel();
        Path root = Files.createDirectories(
                temporary.resolve("kill-watermark"));
        startFixture(root, tenantName);
        startHarness();
        String session = createSession("kill-watermark");
        String definition = apiRequest("POST", "/v1/agent-automations",
                definition(session, "FG11C2_KILL_WATERMARK"),
                "fg11c2-kw-def", 202).path("id").asText();
        control("arm-watermark", "");
        control("scan", "");
        await("the watermark advance reached the hold", 120,
                () -> watermarkReached(controlUrl) ? true : null);
        assertThat(occurrenceOutcome(definition)).isEqualTo("firing");
        assertThat(committedRuns(session)).isZero();
        Long before = watermarkSlot(definition);
        killFixture();
        startFixture(root, tenantName);
        await("the watermark catches up without a second fire", 240, () -> {
            Integer chains = jdbc.queryForObject(
                    "SELECT COUNT(DISTINCT run_id) FROM ma_schedule_occurrence"
                            + " WHERE tenant_id = ? AND schedule_id = ?"
                            + " AND outcome = 'fired'",
                    Integer.class, tenant, definition);
            Long after = watermarkSlot(definition);
            return after != null && (before == null || after > before)
                    && chains != null && chains == 1 ? true : null;
        });
        String runId = runIdOf(definition);
        assertThat(committedRuns(session))
                .as("one committed automation_run across the crash")
                .isEqualTo(1);
        assertThat(acceptedInputs(session, runId))
                .as("one accepted input across the crash")
                .isEqualTo(1);
        // The kill also drops the Harness's Session connection, so the
        // wake turn may be aborted before its model call; no Turn is asserted.
        assertThat(occurrenceOutcome(definition)).isEqualTo("fired");
    }

    private String freshDatabaseUrl() {
        // The owned database is created through an admin connection and
        // dropped on close; the Hosted lane creates only its own catalog.
        isolated = new IsolatedManagedSchemaMySqlTestDatabase();
        fixtureDatabaseUrl = isolated.url();
        return fixtureDatabaseUrl;
    }

    private void killFixture() throws Exception {
        assertThat(fixture).as("a fixture to kill").isNotNull();
        // Keep crash semantics: reap this generation's workers only at teardown.
        workers.addAll(fixture.descendants().toList());
        fixture.destroyForcibly();
        assertThat(fixture.waitFor(15, TimeUnit.SECONDS))
                .as("the killed Spring generation exited").isTrue();
        fixture = null;
    }

    @Test
    @Timeout(600)
    void fg11c2SpringKillBeforeAnswerNeverFiresTwice() throws Exception {
        assertThat(System.getProperty("os.name"))
                .as("FG11c slice 2 sends POSIX signals")
                .doesNotContainIgnoringCase("windows");
        assertThat(System.getProperty("mysql.url"))
                .as("FG11c slice 2 requires -Dmysql.url")
                .startsWith("jdbc:mysql:");
        String databaseUrl = freshDatabaseUrl();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(
                new DriverManagerDataSource(databaseUrl,
                        required("mysql.user"),
                        System.getProperty("mysql.password", "")));
        jdbc.setQueryTimeout(10);
        temporary = temporary.toRealPath();
        String tenantName = UUID.randomUUID().toString();
        startModel();
        Path root = Files.createDirectories(temporary.resolve("kill-answer"));
        startFixture(root, tenantName);
        startHarness();
        String session = createSession("kill-answer");
        String definition = apiRequest("POST", "/v1/agent-automations",
                definition(session, "FG11C2_KILL_ANSWER"), "fg11c2-ka-def", 202)
                .path("id").asText();
        control("arm-fire", "");
        control("scan", "");
        await("the scanner's fire reached the hold", 120,
                () -> fireReached() ? true : null);
        assertThat(occurrenceOutcome(definition)).isEqualTo("firing");
        // Kill Spring with the answer in flight: the occurrence is committed,
        // the answer never lands.
        killFixture();
        startFixture(root, tenantName);
        await("one run chain for the re-driven slot", 240, () -> {
            Integer chains = jdbc.queryForObject(
                    "SELECT COUNT(DISTINCT run_id) FROM ma_schedule_occurrence"
                            + " WHERE tenant_id = ? AND schedule_id = ?"
                            + " AND outcome = 'fired'",
                    Integer.class, tenant, definition);
            return "fired".equals(occurrenceOutcome(definition))
                    && chains != null && chains == 1 ? true : null;
        });
        String runId = runIdOf(definition);
        assertThat(committedRuns(session))
                .as("one committed automation_run for the re-driven slot")
                .isEqualTo(1);
        assertThat(acceptedInputs(session, runId))
                .as("one accepted input for the re-driven slot")
                .isEqualTo(1);
        // The kill also drops the Harness's Session connection, so the wake
        // turn may be aborted before its model call. This case owns the
        // committed run and its accepted input, not a Turn count.
    }

    private boolean fireReached() {
        try {
            HttpRequest request = HttpRequest.newBuilder(
                            URI.create(controlUrl + "/control/fire-reached"))
                    .timeout(Duration.ofSeconds(5)).GET().build();
            HttpResponse<String> response = HttpClient.newHttpClient()
                    .send(request, HttpResponse.BodyHandlers.ofString());
            return response.statusCode() == 200
                    && response.body().contains("\"reached\":true");
        } catch (Exception unavailable) {
            return false;
        }
    }

    private String runIdOf(String schedule) {
        List<String> runIds = jdbc.queryForList(
                "SELECT run_id FROM ma_schedule_occurrence WHERE tenant_id = ?"
                        + " AND schedule_id = ?"
                        + " AND outcome IN ('firing', 'fired')"
                        + " ORDER BY slot DESC LIMIT 1", String.class, tenant,
                schedule);
        assertThat(runIds)
                .as("a firing or fired occurrence for %s carries a run id",
                        schedule)
                .isNotEmpty();
        return runIds.get(0);
    }

    private int committedRuns(String sessionId) {
        Integer count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_record WHERE tenant_id = ?"
                        + " AND session_id = ? AND domain = 'automation_run'",
                Integer.class, tenant, sessionId);
        return count == null ? 0 : count;
    }

    private int acceptedInputs(String sessionId, String runId)
            throws Exception {
        int count = 0;
        for (byte[] record : jdbc.queryForList(
                "SELECT record_bytes FROM ma_session_journal_tx"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY journal_revision",
                byte[].class, tenant, sessionId)) {
            for (String line : new String(record, StandardCharsets.UTF_8)
                    .lines().toList()) {
                JsonNode entry = json.readTree(line);
                if ("managed_session_event_v1".equals(
                        entry.path("subtype").asText())
                        && "input.accepted".equals(entry.path(
                                "managedSession").path("kind").asText())
                        && entry.path("managedSession").path("eventId")
                                .asText().startsWith(runId + ":")) {
                    count++;
                }
            }
        }
        return count;
    }

    private String occurrenceOutcome(String schedule) {
        List<String> outcomes = jdbc.queryForList(
                "SELECT outcome FROM ma_schedule_occurrence WHERE tenant_id = ?"
                        + " AND schedule_id = ?"
                        + " AND outcome IN ('firing', 'fired')"
                        + " ORDER BY slot DESC LIMIT 1", String.class,
                tenant, schedule);
        // The waiters poll this helper before the slot row exists, so an
        // absent row must read as a value they can compare, not a throw.
        return outcomes.isEmpty() ? "absent" : outcomes.get(0);
    }

    @Test
    @Timeout(600)
    void fg11c2TwoScannerRaceFiresOnce() throws Exception {
        assertThat(System.getProperty("mysql.url"))
                .as("FG11c slice 2 requires -Dmysql.url")
                .startsWith("jdbc:mysql:");
        String databaseUrl = freshDatabaseUrl();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(
                new DriverManagerDataSource(databaseUrl,
                        required("mysql.user"),
                        System.getProperty("mysql.password", "")));
        jdbc.setQueryTimeout(10);
        temporary = temporary.toRealPath();
        String tenantName = UUID.randomUUID().toString();
        startModel();
        Path rootA = Files.createDirectories(temporary.resolve("race-a"));
        Path rootB = Files.createDirectories(temporary.resolve("race-b"));
        startFixture(rootA, tenantName);
        startHarness();
        // The store is the primary child's. The second child binds no
        // internal listener (port 0) and points its store base URL at the
        // primary, or the Harness rejects every load with a store mismatch.
        Child second = startChild(rootB, tenantName, 0, reservePort(),
                reservePort(), fixtureInternalPort);
        try {
            String session = createSession("race");
            String definition = apiRequest("POST", "/v1/agent-automations",
                    definition(session, "FG11C2_RACE"), "fg11c2-race-def",
                    202).path("id").asText();
            // Two scanners, one due slot: the first claims it, and the
            // second's tick must leave the ledger alone.
            control("scan", "");
            controlAt(second.controlUrl(), "scan", "");
            await("one occurrence and one run chain", 180, () -> {
                Integer occurrences = jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_schedule_occurrence"
                                + " WHERE tenant_id = ? AND schedule_id = ?"
                                + " AND outcome = 'fired'",
                        Integer.class, tenant, definition);
                Integer chains = jdbc.queryForObject(
                        "SELECT COUNT(DISTINCT run_id) FROM"
                                + " ma_schedule_occurrence WHERE tenant_id = ?"
                                + " AND schedule_id = ? AND outcome = 'fired'",
                        Integer.class, tenant, definition);
                return occurrences != null && occurrences == 1
                        && chains != null && chains == 1
                        && "fired".equals(occurrenceOutcome(definition))
                        ? true : null;
            });
            String runId = runIdOf(definition);
            assertThat(committedRuns(session))
                    .as("one committed automation_run for the raced slot")
                    .isEqualTo(1);
            assertThat(acceptedInputs(session, runId))
                    .as("one accepted input for the raced slot")
                    .isEqualTo(1);
            await("one model Turn for the raced slot", 120,
                    () -> modelPrompts.stream().anyMatch(prompt -> prompt
                            .contains("FG11C2_RACE")) ? true : null);
            long turns = modelPrompts.stream()
                    .filter(prompt -> prompt.contains("FG11C2_RACE"))
                    .count();
            assertThat(turns).as("one model Turn for the raced slot")
                    .isEqualTo(1);
        } finally {
            second.process().destroyForcibly();
            second.process().waitFor(15, TimeUnit.SECONDS);
        }
    }

    @Test
    @Timeout(600)
    void shardedSurvivorRecoversOneAcceptedInputAfterOwnerDeath() throws Exception {
        freshDatabaseUrl();
        jdbc = new JdbcTemplate(isolated.source());
        jdbc.setQueryTimeout(10);
        temporary = temporary.toRealPath();
        startModel();
        var env = Map.of("QWEN_MANAGED_AGENT_AUTOMATION_SHARDING_ENABLED", "true",
                "FG11C_SCAN_DELAY", "5m", "FG11C_LEASE", "10m", "FG11C_LATE_TOLERANCE", "5m");
        startFixture(Files.createDirectories(temporary.resolve("survivor")), UUID.randomUUID().toString(), env);
        startHarness();
        control("scan", "");
        String survivor = jdbc.queryForObject("SELECT node_id FROM ma_automation_scheduler", String.class);
        Child peer = startChild(Files.createDirectories(temporary.resolve("owner")), tenant,
                0, reservePort(), reservePort(), fixtureInternalPort, null, 0, null, env);
        try {
            controlAt(peer.controlUrl(), "scan", "");
            String owner = jdbc.queryForObject("SELECT node_id FROM ma_automation_scheduler WHERE node_id <> ?",
                    String.class, survivor);
            var shards = AutomationShards.ownedBy(List.of(survivor, owner), owner);
            String key = java.util.stream.IntStream.range(0, 256).mapToObj(i -> "sharded-" + i)
                    .filter(k -> shards.ids().contains(AutomationShards.shardFor(
                            ManagedAutomationService.scheduleIdFor(tenant, k))))
                    .findFirst().orElseThrow();
            String session = createSession("sharded");
            long slot = Math.floorDiv(System.currentTimeMillis(), 60_000L) * 60_000L;
            var utc = Instant.ofEpochMilli(slot).atZone(ZoneOffset.UTC);
            String cron = utc.getMinute() + " " + utc.getHour() + " * * *";
            String id = apiRequest("POST", "/v1/agent-automations",
                    definition(session, "SHARD_TAKEOVER", cron), key, 202).path("id").asText();
            assertThat(jdbc.update("UPDATE ma_schedule SET armed_at = ? WHERE tenant_id = ? AND schedule_id = ?",
                    slot - 1_000L, tenant, id)).isEqualTo(1);
            controlAt(peer.controlUrl(), "arm-watermark", "");
            controlAt(peer.controlUrl(), "scan", "");
            await("shard owner persisted firing before watermark", 60, () -> watermarkReached(peer.controlUrl()));
            assertThat(occurrenceOutcome(id)).isEqualTo("firing");
            assertThat(watermarkSlot(id)).isNull();
            assertThat(committedRuns(session)).isZero();
            peer.process().destroyForcibly();
            assertThat(peer.process().waitFor(15, TimeUnit.SECONDS)).isTrue();
            assertThat(jdbc.update("UPDATE ma_schedule SET lease_until = 0 WHERE tenant_id = ?"
                    + " AND schedule_id = ? AND lease_owner = ?", tenant, id, owner)).isEqualTo(1);
            assertThat(jdbc.update("UPDATE ma_automation_scheduler SET lease_until = 0 WHERE node_id = ?", owner))
                    .isEqualTo(1);
            control("scan", "");
            await("surviving scanner settled the orphaned occurrence", 120,
                    () -> "fired".equals(occurrenceOutcome(id))
                            && jdbc.queryForObject("SELECT lease_owner FROM ma_schedule"
                                    + " WHERE tenant_id = ? AND schedule_id = ?", String.class, tenant, id) == null);
            // Recovery does not derive slots. The next scan must cover the
            // persisted slot without submitting a second input.
            await("next scan advanced the watermark", 60, () -> {
                try {
                    control("scan", "");
                } catch (Exception error) {
                    return error;
                }
                Long watermark = watermarkSlot(id);
                return watermark != null && watermark >= slot;
            });
            assertThat(jdbc.queryForList("SELECT node_id FROM ma_automation_scheduler", String.class))
                    .containsExactly(survivor);
            assertThat(occurrences(tenant)).isOne();
            String runId = jdbc.queryForObject("SELECT run_id FROM ma_schedule_occurrence WHERE tenant_id = ?"
                    + " AND schedule_id = ? AND slot = ?", String.class, tenant, id, slot);
            assertThat(committedRuns(session)).isOne();
            assertThat(acceptedInputs(session, runId)).isOne();
        } finally {
            if (peer.process().isAlive()) {
                peer.process().destroyForcibly();
                assertThat(peer.process().waitFor(15, TimeUnit.SECONDS)).isTrue();
            }
        }
    }

    // FG11c slice 2 (issue #15750): stale-lease takeover by a second scanner.
    // Scanner A claims the schedule lease (fence 1) and parks right before
    // recordOccurrence. Once its lease expires, scanner B claims the schedule
    // under a higher fence (fence 2) and also parks before recordOccurrence.
    // A's fenced insert fails, so it skips the watermark and cannot clear
    // B's lease. B records the slot and delivers it once under a fresh lease.
    @Test
    @Timeout(600)
    void fg11c2StaleLeaseTakeoverFencesFirstScannerOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url"))
                .as("FG11c slice 2 requires -Dmysql.url")
                .startsWith("jdbc:mysql:");
        String databaseUrl = freshDatabaseUrl();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(
                new DriverManagerDataSource(databaseUrl,
                        required("mysql.user"),
                        System.getProperty("mysql.password", "")));
        jdbc.setQueryTimeout(10);
        temporary = temporary.toRealPath();
        String tenantName = UUID.randomUUID().toString();
        startModel();
        Map<String, String> scannerEnv = Map.of(
                "FG11C_LEASE", "4s",
                "FG11C_SCAN_DELAY", "10m",
                "FG11C_LATE_TOLERANCE", "180s");
        Path rootA = Files.createDirectories(temporary.resolve("takeover-a"));
        Path rootB = Files.createDirectories(temporary.resolve("takeover-b"));
        startFixture(rootA, tenantName, scannerEnv);
        startHarness();
        Child second = startChild(rootB, tenantName, 0, reservePort(),
                reservePort(), fixtureInternalPort, null, 0, null, scannerEnv);
        try {
            String session = createSession("takeover");
            long slot = Math.floorDiv(System.currentTimeMillis(), 60_000L)
                    * 60_000L;
            ZonedDateTime slotUtc = Instant.ofEpochMilli(slot)
                    .atZone(ZoneOffset.UTC);
            String cron = slotUtc.getMinute() + " " + slotUtc.getHour()
                    + " * * *";
            String definition = apiRequest("POST", "/v1/agent-automations",
                    definition(session, "FG11C2_TAKEOVER", cron),
                    "fg11c2-takeover-def", 202).path("id").asText();
            // Backdate armed_at by 1 s before the current UTC minute so exactly
            // this single daily cron slot is due immediately without waiting on
            // a minute boundary or opening a second slot across lease expiry.
            jdbc.update("UPDATE ma_schedule SET armed_at = ? WHERE tenant_id = ?"
                    + " AND schedule_id = ?", slot - 1_000L, tenant,
                    definition);

            controlAt(controlUrl, "arm-record", "");
            controlAt(controlUrl, "scan", "");
            await("scanner A claimed the lease and reached recordOccurrence",
                    60, () -> recordStatus(controlUrl, "reached"));
            Map<String, Object> leaseA = jdbc.queryForMap(
                    "SELECT lease_owner, fence, lease_until FROM ma_schedule"
                            + " WHERE tenant_id = ? AND schedule_id = ?",
                    tenant, definition);
            String ownerA = (String) leaseA.get("lease_owner");
            long fenceA = ((Number) leaseA.get("fence")).longValue();
            assertThat(ownerA).as("scanner A owns the initial lease")
                    .isNotBlank();
            assertThat(fenceA).as("scanner A holds a positive fence")
                    .isGreaterThanOrEqualTo(1L);
            assertThat(occurrences(tenant))
                    .as("no occurrence exists before scanner A records")
                    .isZero();

            controlAt(second.controlUrl(), "arm-record", "");
            await("scanner A's 4 s lease expired on MySQL clock", 30, () -> {
                Integer expired = jdbc.queryForObject(
                        "SELECT CASE WHEN lease_until"
                                + " < FLOOR(UNIX_TIMESTAMP(NOW(3)) * 1000)"
                                + " THEN 1 ELSE 0 END FROM ma_schedule"
                                + " WHERE tenant_id = ? AND schedule_id = ?",
                        Integer.class, tenant, definition);
                return expired != null && expired == 1 ? true : null;
            });
            controlAt(second.controlUrl(), "scan", "");
            await("scanner B took over the lease and reached recordOccurrence",
                    60, () -> recordStatus(second.controlUrl(), "reached"));
            Map<String, Object> leaseB = jdbc.queryForMap(
                    "SELECT lease_owner, fence FROM ma_schedule"
                            + " WHERE tenant_id = ? AND schedule_id = ?",
                    tenant, definition);
            String ownerB = (String) leaseB.get("lease_owner");
            long fenceB = ((Number) leaseB.get("fence")).longValue();
            assertThat(ownerB).as("scanner B took over the lease")
                    .isNotBlank().isNotEqualTo(ownerA);
            assertThat(fenceB).as("scanner B moved the fence")
                    .isGreaterThan(fenceA);

            // Keep B parked until A has tried both its insert and its release.
            controlAt(controlUrl, "release-record", "");
            await("stale scanner A attempted to release its fence", 60,
                    () -> recordStatus(controlUrl, "finished"));
            assertThat(occurrences(tenant))
                    .as("stale scanner A inserted no occurrence").isZero();
            Map<String, Object> afterStale = jdbc.queryForMap(
                    "SELECT lease_owner, fence, watermark_slot FROM ma_schedule"
                            + " WHERE tenant_id = ? AND schedule_id = ?",
                    tenant, definition);
            assertThat(afterStale.get("lease_owner"))
                    .as("stale scanner A did not clear scanner B's lease")
                    .isEqualTo(ownerB);
            assertThat(((Number) afterStale.get("fence")).longValue())
                    .as("scanner B's fence stands").isEqualTo(fenceB);
            assertThat(afterStale.get("watermark_slot"))
                    .as("stale scanner A did not advance the watermark")
                    .isNull();
            assertThat(committedRuns(session))
                    .as("stale scanner A committed no run").isZero();
            assertThat(modelPrompts).filteredOn(prompt -> prompt
                    .contains("FG11C2_TAKEOVER"))
                    .as("stale scanner A started no model Turn").isEmpty();

            // Delivery takes a new lease after the decision is durable.
            controlAt(second.controlUrl(), "release-record", "");
            await("scanner B settled the occurrence and released delivery", 120,
                    () -> "fired".equals(occurrenceOutcome(definition))
                            && jdbc.queryForObject("SELECT lease_owner FROM ma_schedule"
                                    + " WHERE tenant_id = ? AND schedule_id = ?",
                                    String.class, tenant, definition) == null);
            List<Map<String, Object>> rows = jdbc.queryForList(
                    "SELECT outcome, fence, run_id FROM ma_schedule_occurrence"
                            + " WHERE tenant_id = ? AND schedule_id = ?",
                    tenant, definition);
            assertThat(rows).as("one occurrence written by scanner B")
                    .hasSize(1);
            assertThat(rows.get(0)).containsEntry("outcome", "fired");
            assertThat(((Number) rows.get(0).get("fence")).longValue())
                    .as("occurrence carries scanner B's fence")
                    .isEqualTo(fenceB);
            assertThat(watermarkSlot(definition))
                    .as("scanner B advanced the watermark")
                    .isNotNull().isGreaterThanOrEqualTo(slot);
            assertThat(jdbc.queryForObject(
                    "SELECT lease_owner FROM ma_schedule WHERE tenant_id = ?"
                            + " AND schedule_id = ?", String.class, tenant,
                    definition)).as("scanner B released its lease").isNull();
            String runId = (String) rows.get(0).get("run_id");
            assertThat(committedRuns(session))
                    .as("one committed automation_run after takeover")
                    .isEqualTo(1);
            assertThat(acceptedInputs(session, runId))
                    .as("one accepted input after takeover").isEqualTo(1);
            await("one model Turn for the taken-over slot", 120,
                    () -> modelPrompts.stream().anyMatch(prompt -> prompt
                            .contains("FG11C2_TAKEOVER")) ? true : null);
            assertThat(modelPrompts).filteredOn(prompt -> prompt
                    .contains("FG11C2_TAKEOVER"))
                    .as("one model Turn for the taken-over slot").hasSize(1);
        } finally {
            try {
                controlAt(controlUrl, "release-record", "");
            } catch (Exception ignored) {
                // Best-effort unblock before teardown.
            }
            try {
                controlAt(second.controlUrl(), "release-record", "");
            } catch (Exception ignored) {
                // Best-effort unblock before teardown.
            }
            second.process().destroyForcibly();
            second.process().waitFor(15, TimeUnit.SECONDS);
        }
    }

    private boolean recordStatus(String base, String field) {
        try {
            HttpRequest request = HttpRequest.newBuilder(
                            URI.create(base + "/control/record-status"))
                    .timeout(Duration.ofSeconds(5)).GET().build();
            HttpResponse<String> response = HttpClient.newHttpClient()
                    .send(request, HttpResponse.BodyHandlers.ofString());
            return response.statusCode() == 200
                    && json.readTree(response.body()).path(field).asBoolean();
        } catch (Exception unavailable) {
            return false;
        }
    }

    // FG11f slice 2 (docs/design/2026-10-19-automation-publication-fault-gates.md):
    // kill the publisher JVM after the first object write committed to durable
    // storage but before its SQL receipt updated. On restart the store must
    // reconcile the IN_FLIGHT OBJECT_PUT by reading the object back (no second
    // physical PUT, no second Shell execution) and settle the run once.
    @Test
    @Timeout(600)
    void fg11f2PublisherDeathAfterWriteReconcilesOnMySql() throws Exception {
        runPublisherDeath("after-write");
    }

    // FG11f slice 2: kill the publisher JVM before the first object write lands
    // in storage. On restart the store finds no object behind the IN_FLIGHT
    // OBJECT_PUT and refuses with 409 tool_output_put_unresolved without
    // rewriting the object or re-running the Shell; the run still settles once.
    @Test
    @Timeout(600)
    void fg11f2PublisherDeathBeforeWriteRefusesOnMySql() throws Exception {
        runPublisherDeath("before-write");
    }

    private void runPublisherDeath(String mode) throws Exception {
        assertThat(System.getProperty("os.name"))
                .as("FG11f slice 2 sends POSIX signals")
                .doesNotContainIgnoringCase("windows");
        assertThat(System.getProperty("mysql.url"))
                .as("FG11f slice 2 requires -Dmysql.url")
                .startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user"))
                .as("FG11f slice 2 requires -Dmysql.user").isNotBlank();
        shellSteps.set(0);
        String databaseUrl = freshDatabaseUrl();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(
                new DriverManagerDataSource(databaseUrl,
                        required("mysql.user"),
                        System.getProperty("mysql.password", "")));
        jdbc.setQueryTimeout(10);
        temporary = temporary.toRealPath();
        String tenantName = UUID.randomUUID().toString();
        startModel();
        Path root = Files.createDirectories(
                temporary.resolve("publisher-" + mode));
        Path ossDir = Files.createDirectories(root.resolve("oss"));
        int publisherInternalPort = reservePort();
        int publisherPublicPort = reservePort();
        startFixture(root, tenantName, ossDir, publisherInternalPort);
        Child firstPublisher = startPublisher(
                Files.createDirectories(root.resolve("pub-1")),
                tenantName, publisherInternalPort, publisherPublicPort, ossDir);
        startHarness();
        String session = createShellSession("pub-" + mode);
        controlAt(firstPublisher.controlUrl(), "arm-put", "mode=" + mode);
        String definition = apiRequest("POST", "/v1/agent-automations",
                definition(session, "FG11F_SHELL"),
                "fg11f2-def-" + mode, 202).path("id").asText();
        Set<String> answeredActions = ConcurrentHashMap.newKeySet();
        Thread approver = Thread.ofVirtual().start(() -> {
            for (int attempt = 0; attempt < 360
                    && !Thread.currentThread().isInterrupted(); attempt++) {
                try {
                    JsonNode page = apiRequest("POST",
                            "/api/agent/web-shell/v1/actions/query",
                            Map.of("sessionId", session),
                            "fg11f2-actions-" + attempt, 200);
                    for (JsonNode action : page.path("data")) {
                        String actionId = action.path("actionId").asText();
                        if (!answeredActions.add(actionId)) {
                            continue;
                        }
                        apiRequest("POST",
                                "/api/agent/web-shell/v1/actions/respond",
                                Map.of("sessionId", session,
                                        "actionId", actionId,
                                        "idempotencyKey",
                                        "fg11f2-respond-" + actionId,
                                        "requestId", "fg11f2-shell",
                                        "response", Map.of(
                                                "kind", "permission",
                                                "optionId", "allow",
                                                "inputRevision",
                                                action.path("inputRevision")
                                                        .asLong(),
                                                "policyRevision",
                                                action.path("policyRevision")
                                                        .asText())),
                                "fg11f2-respond-" + actionId, 202);
                    }
                    Thread.sleep(500);
                } catch (InterruptedException stopped) {
                    return;
                } catch (Exception transientFailure) {
                    // Action may not exist yet; keep polling.
                }
            }
        });
        try {
            AtomicReference<String> parkedKey = new AtomicReference<>("");
            await("object put reached hold (" + mode + ")", 180, () -> {
                String key = putReachedKey(firstPublisher.controlUrl());
                if (key == null) {
                    return null;
                }
                parkedKey.set(key);
                return true;
            });
            String key = parkedKey.get();
            assertThat(key).as("the parked OBJECT_PUT key").isNotBlank();
            assertThat(jdbc.queryForObject(
                    "SELECT state FROM ma_operation WHERE tenant_id = ?"
                            + " AND operation_kind = 'OBJECT_PUT'"
                            + " AND target_id = ?",
                    String.class, tenant, key))
                    .as("the parked OBJECT_PUT is IN_FLIGHT before SIGKILL")
                    .isEqualTo("IN_FLIGHT");
            Path parkedObject = HostedAutomationCrashFixtureMain
                    .objectFile(ossDir, key);
            if ("after-write".equals(mode)) {
                assertThat(parkedObject)
                        .as("object already committed before SIGKILL")
                        .isRegularFile();
            } else {
                assertThat(parkedObject)
                        .as("no object written before SIGKILL")
                        .doesNotExist();
            }

            // SIGKILL the publisher JVM mid-put, then boot a fresh publisher
            // JVM on the same port, MySQL catalog, and durable OSS store.
            killPublisher();
            startPublisher(Files.createDirectories(root.resolve("pub-2")),
                    tenantName, publisherInternalPort, publisherPublicPort,
                    ossDir);

            await("run settled once after publisher restart", 240, () -> {
                if (!"fired".equals(occurrenceOutcome(definition))) {
                    return null;
                }
                String state = runState(runIdOf(definition));
                return state != null && List.of(
                        "completed", "failed", "cancelled").contains(state)
                        ? true : null;
            });
            String runId = runIdOf(definition);
            assertThat(committedRuns(session))
                    .as("one automation_run across publisher death")
                    .isEqualTo(1);
            assertThat(acceptedInputs(session, runId))
                    .as("one accepted input across publisher death")
                    .isEqualTo(1);
            assertThat(journalCommands(session, "settleRun"))
                    .filteredOn(command -> command.startsWith(runId + ":"))
                    .as("the run settled once from the journal")
                    .containsExactly(runId + ":3");
            // An interrupted wake Turn fails its run first and settles last.
            await("wake Turn settled", 60, () -> {
                try {
                    return journalEvents(session, "turn.settled").stream()
                            .anyMatch(event -> event.contains(runId))
                            ? true : null;
                } catch (Exception failure) {
                    return failure;
                }
            });
            assertThat(journalEvents(session, "turn.settled"))
                    .filteredOn(event -> event.contains(runId))
                    .as("one wake Turn settled in the journal")
                    .containsExactly("turn:" + runId + ":input");
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(DISTINCT run_id) FROM ma_schedule_occurrence"
                            + " WHERE tenant_id = ? AND schedule_id = ?"
                            + " AND outcome = 'fired'",
                    Integer.class, tenant, definition))
                    .as("one fired occurrence chain")
                    .isEqualTo(1);
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_tool_execution"
                            + " WHERE harness_session_id = ?",
                    Integer.class, session))
                    .as("Shell was not re-executed after publisher death")
                    .isEqualTo(1);

            List<Map<String, Object>> puts = jdbc.queryForList(
                    "SELECT target_id, state, result_json FROM ma_operation"
                            + " WHERE tenant_id = ?"
                            + " AND operation_kind = 'OBJECT_PUT'",
                    tenant);
            Map<String, Integer> physicalPuts = readPutCounts(ossDir);
            assertThat(physicalPuts.get(key))
                    .as("parked key was never physically written twice")
                    .isEqualTo(1);
            if ("after-write".equals(mode)) {
                assertThat(runState(runId))
                        .as("reconciled publication lets the wake run complete")
                        .isEqualTo("completed");
                assertThat(puts)
                        .as("committed objects reconcile to RETURNED")
                        .isNotEmpty()
                        .allSatisfy(row -> assertThat(row.get("state"))
                                .isEqualTo("RETURNED"));
                Map<String, Object> reconciled = puts.stream()
                        .filter(row -> key.equals(row.get("target_id")))
                        .findFirst().orElseThrow();
                assertThat(String.valueOf(reconciled.get("result_json")))
                        .as("parked OBJECT_PUT reconciled by reading the original object")
                        .contains("original_object");
                assertThat(physicalPuts)
                        .as("every object was physically written once")
                        .isNotEmpty()
                        .allSatisfy((objectKey, count) -> assertThat(count)
                                .as(objectKey).isEqualTo(1));
                long retainedPayloadBytes = retainedPayloadBytes(ossDir);
                assertThat(retainedPayloadBytes)
                        .as("the retained payload is the Shell's 2 MiB")
                        .isEqualTo(2L * 1024 * 1024);
            } else {
                Map<String, Object> unresolved = puts.stream()
                        .filter(row -> key.equals(row.get("target_id")))
                        .findFirst().orElseThrow();
                assertThat(unresolved.get("state"))
                        .as("absent object put is refused and stays IN_FLIGHT")
                        .isEqualTo("IN_FLIGHT");
                assertThat(unresolved.get("result_json"))
                        .as("absent object put never records a reconcile proof")
                        .isNull();
                assertThat(parkedObject)
                        .as("absent object was never rewritten after restart")
                        .doesNotExist();
                assertThat(puts)
                        .filteredOn(row -> String.valueOf(row.get("target_id"))
                                .contains("/segment:"))
                        .as("no captured segment object settled RETURNED")
                        .isNotEmpty()
                        .allSatisfy(row -> assertThat(row.get("state"))
                                .isNotEqualTo("RETURNED"));
                assertThat(retainedPayloadBytes(ossDir))
                        .as("none of the Shell's 2 MiB payload was stored")
                        .isZero();
            }

            // Retire the schedule and verify the wake turn's Workspace lease
            // is released with no leftover READY runtime owner holding it.
            apiRequest("DELETE", "/v1/agent-automations/" + definition, null,
                    "fg11f2-retire-" + mode, 202);
            await("wake turn Workspace lease released", 60, () -> {
                Integer readySessions = jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_runtime_session"
                                + " WHERE tenant_id = ?"
                                + " AND harness_session_id = ?"
                                + " AND session_state = 'READY'",
                        Integer.class, tenant, session);
                Integer heldOwners = jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_storage_owner"
                                + " WHERE tenant_id = ?"
                                + " AND storage_id = 'storage-0'"
                                + " AND holder_id IS NOT NULL",
                        Integer.class, tenant);
                return readySessions != null && readySessions == 0
                        && heldOwners != null && heldOwners == 0
                        ? true : null;
            });
        } finally {
            approver.interrupt();
        }
    }

    private String createShellSession(String name) throws Exception {
        String definition = apiRequest("POST", "/v1/agents", Map.of(
                "model", Map.of(),
                "instructions", "Run the Shell command the prompt names.",
                "tools", List.of(Map.of("type", "hosted_profile",
                        "profile", "hosted-workspace-shell/1")),
                "permission_policy", Map.of("approval_mode", "default")),
                "fg11f2-agent-" + name, 202).path("id").asText();
        String session = apiRequest("POST",
                "/api/agent/web-shell/v1/sessions/create", Map.of(
                        "agentId", definition,
                        "idempotencyKey", "fg11f2-session-" + name,
                        "input", List.of(),
                        "workspace", Map.of("workspaceId", "workspace-0",
                                "cwdRelative", "child")),
                "fg11f2-session-" + name, 202).path("sessionId").asText();
        await("shell session active", 90, () -> "ACTIVE".equals(
                jdbc.queryForObject("SELECT status FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                        String.class, tenant, session)) ? true : null);
        apiRequest("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.input.message",
                        "input", List.of(Map.of("type", "input_text",
                                "text", "FG11F2_WARM " + name))),
                "fg11f2-warm-" + name, 202);
        await("shell warm turn completed", 120, () -> jdbc.queryForList(
                "SELECT status FROM ma_turn WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, tenant, session)
                .contains("COMPLETED") ? true : null);
        return session;
    }

    private String putReachedKey(String base) {
        try {
            HttpRequest request = HttpRequest.newBuilder(
                            URI.create(base + "/control/put-reached"))
                    .timeout(Duration.ofSeconds(5)).GET().build();
            HttpResponse<String> response = HttpClient.newHttpClient()
                    .send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                return null;
            }
            JsonNode body = json.readTree(response.body());
            return body.path("reached").asBoolean()
                    ? body.path("key").asText("") : null;
        } catch (Exception unavailable) {
            return null;
        }
    }

    private String runState(String runId) {
        List<String> states = jdbc.queryForList(
                "SELECT task_state FROM ma_session_record WHERE tenant_id = ?"
                        + " AND domain = 'automation_run' AND record_id = ?",
                String.class, tenant, runId);
        return states.isEmpty() ? null : states.get(0);
    }

    private List<String> journalCommands(String sessionId, String operation) {
        return jdbc.queryForList(
                "SELECT CAST(command_id AS CHAR) FROM ma_session_journal_tx"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND operation = ? ORDER BY journal_revision",
                String.class, tenant, sessionId, operation);
    }

    private List<String> journalEvents(String sessionId, String kind)
            throws Exception {
        List<String> ids = new ArrayList<>();
        for (byte[] record : jdbc.queryForList(
                "SELECT record_bytes FROM ma_session_journal_tx"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " ORDER BY journal_revision",
                byte[].class, tenant, sessionId)) {
            for (String line : new String(record, StandardCharsets.UTF_8)
                    .lines().toList()) {
                JsonNode entry = json.readTree(line);
                if ("managed_session_event_v1".equals(
                        entry.path("subtype").asText())
                        && kind.equals(entry.path("managedSession")
                                .path("kind").asText())) {
                    ids.add(entry.path("managedSession")
                            .path("eventId").asText());
                }
            }
        }
        return ids;
    }

    private static Map<String, Integer> readPutCounts(Path ossDir)
            throws IOException {
        Path putsLog = ossDir.resolve("puts.log");
        Map<String, Integer> counts = new HashMap<>();
        if (!Files.exists(putsLog)) {
            return counts;
        }
        for (String line : Files.readAllLines(putsLog, StandardCharsets.UTF_8)) {
            if (!line.isBlank()) {
                counts.merge(line.trim(), 1, Integer::sum);
            }
        }
        return counts;
    }

    private static List<Path> storedObjects(Path ossDir) throws IOException {
        try (var entries = Files.list(ossDir)) {
            return entries
                    .filter(path -> path.getFileName().toString().endsWith(".bin"))
                    .toList();
        }
    }

    private static long retainedPayloadBytes(Path ossDir) throws IOException {
        long total = 0L;
        for (Path object : storedObjects(ossDir)) {
            byte[] bytes = Files.readAllBytes(object);
            if (bytes.length < 64 * 1024) {
                continue;
            }
            boolean allA = true;
            for (byte value : bytes) {
                if (value != 'a') {
                    allA = false;
                    break;
                }
            }
            if (allA) {
                total += bytes.length;
            }
        }
        return total;
    }

    private String createSession(String name) throws Exception {
        String session = apiRequest("POST", "/v1/agents/sessions",
                Map.of("agent_id", "qwen-code", "input", List.of(),
                        "workspace", Map.of("workspace_id", "workspace-0",
                                "cwd_relative", "child")),
                "fg11c2-session-" + name, 202).path("id").asText();
        await("session active", 90, () -> "ACTIVE".equals(jdbc.queryForObject(
                "SELECT status FROM ma_session WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, tenant,
                session)) ? true : null);
        // The automation verbs load the Session on the Harness, never create
        // it, so the Session runs one Turn first.
        apiRequest("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.input.message", "input",
                        List.of(Map.of("type", "input_text", "text",
                                "FG11C2_WARM " + name))),
                "fg11c2-warm-" + name, 202);
        await("warm turn completed", 120, () -> jdbc.queryForList(
                "SELECT status FROM ma_turn WHERE tenant_id = ?"
                        + " AND session_id = ?", String.class, tenant, session)
                .contains("COMPLETED") ? true : null);
        return session;
    }

    private Map<String, Object> definition(String session, String goal) {
        return definition(session, goal, "* * * * *");
    }

    private Map<String, Object> definition(String session, String goal,
            String cron) {
        return Map.of("session_id", session, "goal", goal,
                "cron", cron, "timezone", "UTC",
                "prompt", goal + " reply with FG11C2_DONE.");
    }

    private JsonNode apiRequest(String method, String path, Object body,
            String key, int expected) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(
                        URI.create(publicUrl + path))
                .timeout(Duration.ofSeconds(60))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("x-qwen-actor", "actor")
                .header("Accept", "application/json")
                .header("Content-Type", "application/json")
                .method(method, body == null
                        ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(
                                json.writeValueAsString(body)));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        HttpResponse<String> response = HttpClient.newHttpClient()
                .send(request.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode())
                .as("%s %s: %s", method, path, response.body())
                .isEqualTo(expected);
        return json.readTree(response.body());
    }

    private String harnessLogSnapshot() {
        synchronized (harnessLog) {
            return harnessLog.toString();
        }
    }
}
