package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.function.Executable;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.ConnectException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Predicate;
import java.util.stream.LongStream;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.servedEvent;
import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.sessionLedger;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

// #14921: the byte-identical stream-gap machinery shared by HostedMcpStreamGapIT
// and HostedHookStreamGapIT (Spring boot, Session/Turn API, SSE Observer and
// teardown/evidence capture), parameterized by surface, thread-name prefix and
// evidence path. Per-letter choreography stays in each IT class.
final class HostedStreamGapSupport {
    private final String threadPrefix;
    private final String evidenceBanner;
    private final String tenant;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3)).build();
    private final List<JsonNode> modelRequests;
    private final AtomicReference<Throwable> modelFailure;
    private final List<Observer> observers = new CopyOnWriteArrayList<>();
    private Path temporary;
    private int port;
    private ServletWebServerApplicationContext spring;
    private JdbcTemplate jdbc;

    HostedStreamGapSupport(String threadPrefix, String evidenceBanner,
            String tenant, ObjectMapper json, List<JsonNode> modelRequests,
            AtomicReference<Throwable> modelFailure) {
        this.threadPrefix = threadPrefix;
        this.evidenceBanner = evidenceBanner;
        this.tenant = tenant;
        this.json = json;
        this.modelRequests = modelRequests;
        this.modelFailure = modelFailure;
    }

    // Package-private test hook for unit-testing Observer and API helpers
    // against a lightweight loopback server without booting Spring or MySQL.
    void attachForTest(int serverPort, JdbcTemplate testJdbc, Path tempDir) {
        this.port = serverPort;
        this.jdbc = testJdbc;
        this.temporary = tempDir;
    }

    ServletWebServerApplicationContext spring() {
        return spring;
    }

    JdbcTemplate jdbc() {
        return jdbc;
    }

    void startSpring(int serverPort, String profile, String token,
            String capability, Path tempDir, Path workspace, String node) {
        this.port = serverPort;
        this.temporary = tempDir;
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class).run(
                        "--server.address=127.0.0.1",
                        "--server.port=" + serverPort,
                        "--spring.datasource.url="
                                + System.getProperty("mysql.url"),
                        "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                        "--spring.datasource.username="
                                + System.getProperty("mysql.user"),
                        "--spring.datasource.password="
                                + System.getProperty("mysql.password", ""),
                        "--qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
                        "--qwen.managed-agent.definition-tool-profiles="
                                + profile,
                        "--qwen.managed-agent.session-store.enabled=true",
                        "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:"
                                + serverPort,
                        "--qwen.managed-agent.session-store.binding-key="
                                + HostedGateTestSupport.PULL_BINDING_KEY,
                        "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                        "--qwen.managed-agent.session-store.writer-lease-duration=3s",
                        "--qwen.managed-agent.harness.enabled=true",
                        "--qwen.managed-agent.harness.workspace-files-enabled=true",
                        "--qwen.managed-agent.harness.token=" + token,
                        "--qwen.managed-agent.harness.capability-digest="
                                + capability,
                        "--qwen.managed-agent.runtime-broker.enabled=true",
                        "--qwen.managed-agent.runtime-broker.token=" + token,
                        "--qwen.managed-agent.runtime-broker.durable-local-process=true",
                        "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                        "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=true",
                        "--qwen.managed-agent.runtime-broker.workspace-cwd="
                                + tempDir.resolve("decoy"),
                        "--qwen.managed-agent.runtime-broker.state-directory="
                                + tempDir.resolve("broker"),
                        "--qwen.managed-agent.runtime-broker.credential-key-id=extensions",
                        "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                        "--qwen.managed-agent.runtime-broker.node-executable="
                                + node,
                        "--qwen.managed-agent.runtime-broker.worker-entry="
                                + tempDir.resolve("worker.mjs"),
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id="
                                + tenant,
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                        "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root="
                                + workspace.getParent());
        jdbc = spring.getBean(JdbcTemplate.class);
        spring.getBean(WorkspaceStorageGuard.class).register(tenant, "storage",
                UUID.randomUUID().toString());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                + " workspace_generation, storage_id, display_name, config_ref,"
                + " policy_ref, state) VALUES (?, 'workspace', 1, 'storage',"
                + " 'Stream gap', ?, ?, 'ACTIVE')", tenant,
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES (?, 'workspace', ?,"
                + " 'OPERATOR')", tenant,
                "actor".getBytes(StandardCharsets.UTF_8));
    }

    String createSession(String agent, String key) throws Exception {
        return api("POST", "/v1/agents/sessions", Map.of("agent_id", agent,
                "input", List.of(), "workspace", Map.of("workspace_id",
                        "workspace", "cwd_relative", "child")), key, 202)
                .path("id").asText();
    }

    String submit(String session, String prompt) throws Exception {
        return api("POST", "/v1/agents/sessions/" + session + "/events",
                Map.of("type", "agent.session.input.message", "input",
                        List.of(Map.of("type", "input_text", "text", prompt))),
                prompt, 202).path("turn_id").asText();
    }

    String turnStatus(String session, String turn) {
        return HostedGateTestSupport.turnStatus(jdbc, tenant, session, turn);
    }

    /** A Turn that fails reddens here at once instead of at the timeout. */
    void awaitCompleted(String session, String turn) {
        waitFor(() -> assertThat(turnStatus(session, turn)).isIn("COMPLETED",
                "FAILED", "CANCELLED"));
        assertThat(turnStatus(session, turn)).as("Turn %s", turn)
                .isEqualTo("COMPLETED");
    }

    JsonNode api(String method, String path, Object body, String key,
            int... expected) throws Exception {
        var request = HttpRequest.newBuilder(URI.create(
                "http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(10))
                .header("X-Qwen-Tenant-Id", tenant)
                .header("X-Qwen-Actor-Id", "actor")
                .header("Content-Type", "application/json")
                .method(method, body == null
                        ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(
                                json.writeValueAsString(body)));
        if (key != null) {
            request.header("Idempotency-Key", key);
        }
        var response = http.send(request.build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode())
                .as("%s %s: %s", method, path, response.body())
                .isIn(Arrays.stream(expected).boxed().toList());
        return json.readTree(response.body());
    }

    void waitFor(Executable assertion) {
        await().atMost(Duration.ofSeconds(60))
                .ignoreException(ConnectException.class)
                .failFast(() -> {
                    if (modelFailure.get() != null) {
                        throw new AssertionError("Model fixture: "
                                + temporary, modelFailure.get());
                    }
                }).untilAsserted(assertion::execute);
    }

    Observer openObserver(String surface, String session, long after)
            throws Exception {
        return openObserver(surface, session, after, false);
    }

    Observer openObserver(String surface, String session, long after,
            boolean conflictingAfterZero) throws Exception {
        return new Observer(surface, session, after, conflictingAfterZero);
    }

    void stop(Path evidenceDirectory, List<String> extraEvidenceFiles,
            HttpServer model, ExecutorService modelExecutor, Process harness) {
        for (Observer observer : observers) {
            try {
                observer.client.shutdownNow();
            } catch (RuntimeException ignored) {
                // The client is already closed.
            }
        }
        saveEvidence(evidenceDirectory, extraEvidenceFiles);
        if (model != null) {
            model.stop(0);
        }
        if (modelExecutor != null) {
            modelExecutor.close();
        }
        if (harness != null) {
            harness.destroyForcibly();
            try {
                assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
        if (spring != null) {
            spring.close();
        }
        if (temporary != null) {
            try {
                HostedDurableWorkers.stop(temporary.resolve("broker"), json);
            } catch (Exception stopped) {
                // The worker directory is already gone.
            }
        }
        http.close();
    }

    private void saveEvidence(Path evidenceDirectory,
            List<String> extraEvidenceFiles) {
        if (jdbc == null || evidenceDirectory == null) {
            return;
        }
        try {
            Path destination = Files.createDirectories(evidenceDirectory);
            System.out.println(evidenceBanner + " "
                    + destination.toAbsolutePath());
            json.writeValue(destination.resolve("frames.json").toFile(),
                    observers.stream().map(observer -> Map.of("surface",
                            observer.surface, "frames", observer.frames))
                            .toList());
            json.writeValue(destination.resolve("events.json").toFile(),
                    jdbc.queryForList("SELECT session_id, turn_id,"
                            + " event_type, is_terminal FROM ma_public_event"
                            + " WHERE tenant_id = ? ORDER BY sequence_id",
                            tenant));
            json.writeValue(destination.resolve("model-requests.json")
                    .toFile(), modelRequests);
            if (temporary != null) {
                for (String name : extraEvidenceFiles) {
                    Path source = temporary.resolve(name);
                    if (Files.exists(source)) {
                        Files.copy(source,
                                destination.resolve(source.getFileName()));
                    }
                }
            }
        } catch (IOException ignored) {
            // Evidence is best effort; the assertions already reported.
        }
    }

    /**
     * One client of a Session's public or WebShell event stream. It owns its
     * HttpClient, so {@link #abort} cuts the connection mid-stream the way a
     * lost client does; {@link #frames} is everything it read.
     */
    final class Observer {
        private final List<JsonNode> frames = new CopyOnWriteArrayList<>();
        private final AtomicReference<Throwable> failure =
                new AtomicReference<>();
        private final HttpClient client = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1).build();
        private final String surface;
        private final Thread reader;
        private volatile boolean aborted;

        Observer(String surface, String session, long after,
                boolean conflictingAfterZero) throws Exception {
            this.surface = surface;
            HttpRequest.Builder request;
            if ("public".equals(surface)) {
                String query = after > 0 && conflictingAfterZero
                        ? "stream=true&after=0" : "stream=true";
                request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                        + port + "/v1/agents/sessions/" + session
                        + "/events?" + query)).GET();
                if (after > 0) {
                    request.header("Last-Event-ID", Long.toString(after));
                }
            } else {
                request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                        + port + "/api/agent/web-shell/v1/events/stream"))
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(
                                json.writeValueAsString(Map.of("sessionId",
                                        session, "afterSequence", after))));
            }
            HttpResponse<InputStream> response = client.send(request
                    .header("X-Qwen-Tenant-Id", tenant)
                    .header("X-Qwen-Actor-Id", "actor")
                    .header("Accept", "text/event-stream").build(),
                    HttpResponse.BodyHandlers.ofInputStream());
            assertThat(response.statusCode()).as("%s stream of %s", surface,
                    session).isEqualTo(200);
            assertThat(response.headers().firstValue("content-type")
                    .orElse("")).contains("text/event-stream");
            reader = new Thread(() -> read(response.body()),
                    threadPrefix + "-" + surface + "-" + session);
            reader.setDaemon(true);
            reader.start();
            observers.add(this);
        }

        private void read(InputStream body) {
            try (BufferedReader lines = new BufferedReader(
                    new InputStreamReader(body, StandardCharsets.UTF_8))) {
                String id = null;
                String event = null;
                StringBuilder data = new StringBuilder();
                for (String line = lines.readLine(); line != null;
                        line = lines.readLine()) {
                    if (line.startsWith("id:")) {
                        id = line.substring(3).trim();
                    } else if (line.startsWith("event:")) {
                        event = line.substring(6).trim();
                    } else if (line.startsWith("data:")) {
                        data.append(data.length() == 0 ? "" : "\n")
                                .append(line.substring(5).stripLeading());
                    } else if (line.isEmpty() && data.length() > 0) {
                        JsonNode frame = json.readTree(data.toString());
                        if (!frame.path("sequence").asText().equals(id)
                                || !frame.path("type").asText()
                                        .equals(event)) {
                            throw new IllegalStateException("SSE id/event "
                                    + id + "/" + event + " do not name "
                                    + frame);
                        }
                        frames.add(frame);
                        id = null;
                        event = null;
                        data.setLength(0);
                    }
                }
            } catch (IOException | RuntimeException error) {
                if (!aborted) {
                    failure.compareAndSet(null, error);
                }
            }
        }

        long lastSequence() {
            return frames.isEmpty() ? 0
                    : frames.get(frames.size() - 1).path("sequence").asLong();
        }

        List<JsonNode> frames() {
            return List.copyOf(frames);
        }

        /** The server has served this client at least its first frame. */
        void awaitFirstFrame() {
            await().atMost(Duration.ofSeconds(60))
                    .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                        assertThat(failure.get()).isNull();
                        assertThat(frames).isNotEmpty();
                    });
        }

        /** The stream has delivered a frame of the given event type. */
        void awaitFrameType(String type) {
            await().atMost(Duration.ofSeconds(60))
                    .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                        assertThat(failure.get()).isNull();
                        assertThat(frames.stream().map(frame -> frame.path(
                                "type").asText()).toList())
                                .contains(type);
                    });
        }

        /** The stream has delivered a frame matching the given predicate. */
        void awaitFrameMatching(Predicate<JsonNode> predicate) {
            await().atMost(Duration.ofSeconds(60))
                    .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                        assertThat(failure.get()).isNull();
                        assertThat(frames.stream().anyMatch(predicate))
                                .isTrue();
                    });
        }

        /** The stream has delivered frames through at least the sequence. */
        void awaitSequenceAtLeast(long sequence) {
            await().atMost(Duration.ofSeconds(60))
                    .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                        assertThat(failure.get()).isNull();
                        assertThat(lastSequence())
                                .isGreaterThanOrEqualTo(sequence);
                    });
        }

        void abort() throws InterruptedException {
            aborted = true;
            client.shutdownNow();
            reader.join(10_000);
            assertThat(reader.isAlive()).as("the cut stream stopped").isFalse();
        }

        /**
         * The resumed client's frames after the cut one's, once it read the
         * ledger's tail: one contiguous sequence from 1 with no gap and no
         * duplicate, each frame exactly its committed row. A cursor the
         * server ignores replays the cut client's frames and reddens this on
         * the duplicate, not on a timeout.
         */
        List<JsonNode> continueFrom(Observer cut, String session)
                throws Exception {
            long tail = sessionLedger(jdbc, tenant, session).size();
            await().atMost(Duration.ofSeconds(90))
                    .pollInterval(Duration.ofMillis(250)).untilAsserted(() -> {
                        assertThat(failure.get()).isNull();
                        assertThat(lastSequence()).isGreaterThanOrEqualTo(tail);
                    });
            abort();
            List<JsonNode> view = new ArrayList<>(cut.frames);
            view.addAll(frames);
            List<Long> sequences = view.stream()
                    .map(frame -> frame.path("sequence").asLong()).toList();
            assertThat(sequences).as("%s view of %s: no gap, no duplicate",
                    surface, session).isEqualTo(LongStream
                            .rangeClosed(1, sequences.size()).boxed().toList());
            List<JsonNode> expected = new ArrayList<>();
            for (Map<String, Object> row : sessionLedger(jdbc, tenant, session)
                    .subList(0, view.size())) {
                expected.add(servedEvent(row, surface));
            }
            assertThat(view).as("%s frames of %s are the ledger", surface,
                    session).isEqualTo(expected);
            return view;
        }
    }
}
