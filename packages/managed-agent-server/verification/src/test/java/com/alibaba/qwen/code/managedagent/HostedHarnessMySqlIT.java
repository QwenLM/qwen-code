package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.DaemonEvent;
import com.alibaba.qwen.code.daemon.GetHarnessTranscript;
import com.alibaba.qwen.code.daemon.HarnessEventStream;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.daemon.ManagedSessionStoreConnection;
import com.alibaba.qwen.code.daemon.PromptReceipt;
import com.alibaba.qwen.code.daemon.StreamHarnessEvents;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.hostaction.HostTurnActionExecutor;
import com.alibaba.qwen.code.managedagent.contracts.hostaction.HostTurnActionInvocation;
import com.alibaba.qwen.code.managedagent.contracts.hostaction.HostTurnActionResult;
import com.alibaba.qwen.code.managedagent.contracts.hostaction.HostTurnActionSpec;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.ExternalStorageIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration.StorageAlias;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationStore;
import com.alibaba.qwen.code.managedagent.persistence.ExternalWorkspaceMaterializationStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.BooleanNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

class HostedHarnessMySqlIT {
    private static final String MODEL = "hosted-mysql-fixture";
    private static final String TOKEN = "hosted-mysql-private-token";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    private static final String HOST_ACTION_PROMPT = "MYSQL_HOST_ACTION";
    private static final String HOST_ACTION_NAME = "post_pr_comment";
    private static final String HOST_ACTION_COMMENT = "ic-4201";
    private static final String HOST_ACTION_CONTEXT = "task-run:pr-42";
    private static final Pattern LISTENING = Pattern.compile(
            "listening on http://127\\.0\\.0\\.1:(\\d+)");
    // The CI job's MySQL service container can stall journal writes for tens
    // of seconds when its InnoDB redo log fills under fork load (MY-014084);
    // a 30s settlement poll expires mid-stall (#13780). 60s keeps a fully
    // stalled run of this class inside the shared 900s failsafe fork budget
    // (hosted-harness-mysql profile), so the sibling classes still report.
    private static final int SETTLEMENT_POLL_SECONDS = 60;
    private final ObjectMapper json = new ObjectMapper();
    private final List<JsonNode> modelRequests = new CopyOnWriteArrayList<>();
    private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
    private final CountDownLatch cancellationRequested = new CountDownLatch(1);
    private final CountDownLatch releaseCancellation = new CountDownLatch(1);
    private final StringBuilder output = new StringBuilder();
    private final String tenant = UUID.randomUUID().toString();
    private final String sessionId = UUID.randomUUID().toString();
    private final ScheduledExecutorService watchdog =
            Executors.newSingleThreadScheduledExecutor();
    private final ExecutorService modelExecutor =
            Executors.newCachedThreadPool();

    @TempDir
    private Path temporary;
    private ServletWebServerApplicationContext spring;
    private HttpServer model;
    private Process child;
    private Thread outputReader;
    private JdbcTemplate jdbc;
    private int harnessPort;
    private int springPort;
    private int modelPort;

    @Test
    @Timeout(120)
    void externalFilesTurnExecutesAHostActionThroughTheCliAndPersistsTheMySqlReceipt() throws Exception {
        Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath();
        assertThat(cli).isRegularFile();
        springPort = reservePort();
        List<HostTurnActionInvocation> invocations = new CopyOnWriteArrayList<>();
        HostTurnActionExecutor executor = invocation -> {
            invocations.add(invocation);
            return HostTurnActionResult.success(Map.of("commentId", HOST_ACTION_COMMENT));
        };
        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(context -> {
                    context.getBeanFactory().registerSingleton("hostActionExecutor", executor);
                    context.getBeanFactory().registerSingleton("externalRuntimeClient", mock(ExternalRuntimeClient.class));
                }).run(
                        "--server.address=127.0.0.1", "--server.port=" + springPort,
                        "--spring.datasource.url=" + required("mysql.url"),
                        "--spring.datasource.username=" + required("mysql.user"),
                        "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                        "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                        "--qwen.managed-agent.session-store.enabled=true",
                        "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + springPort,
                        "--qwen.managed-agent.session-store.binding-key=" + "k".repeat(32),
                        "--qwen.managed-agent.harness.enabled=true",
                        "--qwen.managed-agent.harness.workspace-files-enabled=true",
                        "--qwen.managed-agent.harness.token=" + TOKEN,
                        "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                        "--qwen.managed-agent.runtime-broker.enabled=true",
                        "--qwen.managed-agent.runtime-broker.host=127.0.0.1",
                        "--qwen.managed-agent.runtime-broker.token=" + TOKEN,
                        "--qwen.managed-agent.runtime-broker.credential-key-id=fixture",
                        "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                        "--qwen.managed-agent.runtime-broker.provisioner=external-workspace",
                        "--qwen.managed-agent.runtime-broker.external-provider-id=provider",
                        "--qwen.managed-agent.runtime-broker.workspace-id=ws-ext",
                        "--qwen.managed-agent.runtime-broker.workspace-cwd=" + temporary,
                        "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("broker"),
                        "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false");
        ReflectionTestUtils.setField(spring.getBean(HarnessCoordinator.class), "runtimeWarmer", mock(RuntimeWarmer.class));
        jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
        assertThat(jdbc.queryForObject("SELECT VERSION()", String.class)).startsWith("8.4.");

        String workspaceId = "ws-ext";
        String actorId = "actor-1";
        spring.getBean(ExternalStorageRegistrationStore.class).registerExternalStorage(
                tenant, "register-external", new ExternalStorageRegistration(
                        new ExternalStorageIdentity("provider", tenant, 1),
                        new StorageAlias(workspaceId, "/aliases/" + tenant, "/worker/workspace")));
        spring.getBean(ExternalWorkspaceMaterializationStore.class)
                .materialize(tenant, workspaceId, "External Files", actorId, "materialize-external", null);
        startModel();
        startHarness(cli, "http://127.0.0.1:" + springPort);

        HostTurnActionSpec action = new HostTurnActionSpec(HOST_ACTION_NAME, "Post a host comment",
                Map.of("type", "object", "properties", Map.of("score", Map.of("type", "number")),
                        "required", List.of("score")), HOST_ACTION_CONTEXT);
        ManagedAgentService service = spring.getBean(ManagedAgentService.class);
        var admission = service.createWorkspaceSession(tenant, actorId, "create-external", "qwen-code", null,
                "Host action", null, List.of(new InputBlock("text", HOST_ACTION_PROMPT)),
                new WorkspaceSelection(workspaceId, "."), "default", null,
                null, null, null, null, null, null, WorkspaceToolProfiles.EXTERNAL_FILES, List.of(action));
        await(() -> {
            var turn = service.getPublicTurn(tenant, actorId, admission.sessionId(), admission.turnId());
            assertThat(turn.errorCode()).as("Hosted Turn error; CLI output: %s", logs()).isNull();
            assertThat(modelFailure.get()).isNull();
            return "completed".equals(turn.status());
        }, 40, "Hosted host-action turn completion");
        assertThat(modelRequests).hasSize(2);
        assertThat(modelRequests.getFirst().path("tools").findValuesAsText("name")).contains(HOST_ACTION_NAME);
        List<JsonNode> toolResults = new ArrayList<>();
        modelRequests.get(1).path("messages").forEach(message -> {
            if ("tool".equals(message.path("role").asText())) {
                toolResults.add(message);
            }
        });
        assertThat(toolResults).hasSize(1);
        JsonNode toolResult = toolResults.getFirst();
        assertThat(toolResult.path("tool_call_id").asText()).isEqualTo("call-host-action");
        JsonNode content = toolResult.path("content");
        String resultText = content.isArray() ? content.path(0).path("text").asText() : content.asText();
        assertThat(json.readTree(resultText).at("/output/commentId").asText())
                .isEqualTo(HOST_ACTION_COMMENT);
        assertThat(modelRequests.toString()).doesNotContain(HOST_ACTION_CONTEXT);
        assertThat(invocations).singleElement().satisfies(invocation -> {
            assertThat(invocation.turnId()).isEqualTo(admission.turnId());
            assertThat(invocation.contextRef()).isEqualTo(HOST_ACTION_CONTEXT);
            assertThat(invocation.arguments()).containsEntry("score", 1e-7);
        });
        assertThat(service.listTurnHostActionReceipts(tenant, actorId, admission.sessionId(), admission.turnId()))
                .singleElement().satisfies(receipt -> {
                    assertThat(receipt.state()).isEqualTo("COMPLETED");
                    assertThat(receipt.callId()).isEqualTo(invocations.getFirst().callId());
                    assertThat(receipt.result().output()).containsEntry("commentId", HOST_ACTION_COMMENT);
                });
    }

    @Test
    @Timeout(120)
    void javaClientUsesPackagedHarnessAndSpringStoreOnMySql() throws Exception {
        Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath();
        assertThat(cli).as("Build and bundle the packaged CLI first").isRegularFile();
        DriverManagerDataSource dataSource = new DriverManagerDataSource(
                required("mysql.url"), required("mysql.user"),
                System.getProperty("mysql.password", ""));
        Properties timeouts = new Properties();
        timeouts.setProperty("connectTimeout", "5000");
        timeouts.setProperty("socketTimeout", "10000");
        dataSource.setConnectionProperties(timeouts);
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        jdbc.setQueryTimeout(10);
        Map<String, Object> database = jdbc.queryForMap(
                "SELECT VERSION() AS version, @@version_comment AS engine");
        System.out.println("HOSTED_MYSQL_DATABASE " + json.writeValueAsString(database));
        assertThat(database.get("version").toString()).doesNotContainIgnoringCase("mariadb");
        try (var connection = dataSource.getConnection()) {
            assertThat(connection.getMetaData().getDatabaseProductName()).isEqualTo("MySQL");
        }

        spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class).run(
                "--server.address=127.0.0.1", "--server.port=0",
                "--spring.datasource.url=" + required("mysql.url"),
                "--spring.datasource.username=" + required("mysql.user"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.druid.max-active=3",
                "--spring.datasource.druid.max-wait=5000",
                "--spring.datasource.druid.connect-properties.connectTimeout=5000",
                "--spring.datasource.druid.connect-properties.socketTimeout=10000",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.harness.enabled=false",
                "--qwen.managed-agent.runtime-broker.enabled=false");
        springPort = spring.getWebServer().getPort();
        startModel();
        startHarness(cli);

        try (HostedHarnessClient client = HostedHarnessClient.builder()
                .baseUri(URI.create("http://127.0.0.1:" + harnessPort))
                .bearerToken(TOKEN).capabilityDigest(DIGEST)
                .connectTimeout(Duration.ofSeconds(3))
                .requestTimeout(Duration.ofSeconds(10))
                .heartbeatInterval(Duration.ZERO).build()) {
            ManagedSessionStoreConnection store = ManagedSessionStoreConnection.builder()
                    .baseUri(URI.create("http://127.0.0.1:" + springPort))
                    .tenantId(tenant).workspaceId("hosted-mysql-workspace")
                    .writerId(client.capabilities().getBootId()).build();
            HarnessSessionRef session = client.createSession(CreateHarnessSession.builder()
                    .harnessSessionId(sessionId).managedSessionStore(store).build());
            assertThat(session.getHarnessSessionId()).isEqualTo(sessionId);
            assertWriter("ACTIVE", 1);
            SubmitHarnessTurn first = prompt(session, "MYSQL_FIRST");
            PromptReceipt receipt = client.submitTurn(first);
            List<JsonNode> events = awaitTurn(client, session, receipt);
            assertCompleted(events, "MYSQL_REPLY_1");
            assertThat(modelRequests.size()).isEqualTo(1);
            JsonNode initialStatistics = modelStatistics();
            assertThat(initialStatistics.at("/totals/requests/total").asLong()).isEqualTo(1);

            PromptReceipt replay = client.submitTurn(first);
            assertThat(replay.getPromptId()).isEqualTo(receipt.getPromptId());
            assertThat(replay.getLastEventId()).isEqualTo(receipt.getLastEventId());
            assertThat(replay.getEventEpoch()).isEqualTo(receipt.getEventEpoch());
            assertThat(awaitTurn(client, session, replay)).isEqualTo(events);
            assertThat(readEvents(client, session, events.getFirst().path("id").asLong(),
                    receipt.getEventEpoch(), events.size() - 1))
                    .isEqualTo(events.subList(1, events.size()));
            assertThat(modelRequests.size()).isEqualTo(1);
            assertThat(modelStatistics()).isEqualTo(initialStatistics);

            client.closeSession(session);
            assertWriter("SEALED", 1);
            HarnessSessionRef loaded = client.loadSession(new LoadHarnessSession(sessionId, store));
            assertThat(loaded.getHarnessClientId()).isNotEqualTo(session.getHarnessClientId());
            assertWriter("ACTIVE", 2);
            assertTranscriptPrefix(events, transcript(client, loaded, receipt.getLastEventId()));
            assertThat(modelStatistics()).isEqualTo(initialStatistics);

            PromptReceipt cancelled = client.submitTurn(prompt(loaded, "MYSQL_CANCEL"));
            assertThat(cancellationRequested.await(15, TimeUnit.SECONDS))
                    .as("The cancellation must reach the actual model request").isTrue();
            client.cancelTurn(loaded);
            await(() -> !client.getStatus(loaded).hasActivePrompt(), 5, "Explicit cancellation");
            List<JsonNode> cancelledEvents = awaitTurn(client, loaded, cancelled);
            JsonNode cancellation = terminal(cancelledEvents);
            assertThat(cancellation.path("type").asText()).isEqualTo("turn_complete");
            assertThat(cancellation.path("data").path("stopReason").asText())
                    .isEqualTo("cancelled");
            assertThat(cancelledEvents).noneMatch(event ->
                    "session_update".equals(event.path("type").asText()));
            releaseCancellation.countDown();

            assertCompleted(awaitTurn(client, loaded,
                    client.submitTurn(prompt(loaded, "MYSQL_AFTER_CANCEL"))), "MYSQL_REPLY_3");
            assertCompleted(awaitTurn(client, loaded,
                    client.submitTurn(prompt(loaded, "MYSQL_NEXT"))), "MYSQL_REPLY_4");
            assertThat(modelRequests.size()).isEqualTo(4);
            JsonNode finalStatistics = modelStatistics();
            assertThat(finalStatistics.at("/totals/requests/total").asLong()).isEqualTo(4);
            assertThat(finalStatistics.at("/totals/requests/success").asLong()).isEqualTo(3);
            assertThat(finalStatistics.at("/totals/requests/cancelled").asLong()).isEqualTo(1);
            assertHistory(2, "MYSQL_FIRST", "MYSQL_REPLY_1", "MYSQL_AFTER_CANCEL");
            assertHistory(3, "MYSQL_FIRST", "MYSQL_REPLY_1", "MYSQL_AFTER_CANCEL",
                    "MYSQL_REPLY_3", "MYSQL_NEXT");
            for (JsonNode request : modelRequests) {
                assertThat(request.path("model").asText()).isEqualTo(MODEL);
                assertThat(request.path("tools").isMissingNode()
                        || request.path("tools").isArray() && request.path("tools").isEmpty()).isTrue();
            }
            List<JsonNode> committed = transcript(client, loaded, 0);
            client.detachSession(loaded);
            assertWriter("SEALED", 2);
            HarnessSessionRef reattached = client.loadSession(new LoadHarnessSession(sessionId, store));
            assertWriter("ACTIVE", 3);
            assertTranscriptPrefix(committed, transcript(client, reattached, 0));
            client.closeSession(reattached);
            assertWriter("SEALED", 3);
            assertThat(modelStatistics()).isEqualTo(finalStatistics);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                    + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, sessionId))
                    .isGreaterThan(4);
            assertThat(modelFailure.get()).isNull();
        } catch (Exception | AssertionError failure) {
            System.err.println("HOSTED_MYSQL_HARNESS_LOG\n" + logs());
            throw failure;
        }
    }

    private JsonNode modelStatistics() {
        var snapshots = jdbc.query("SELECT DISTINCT u.inline_bytes FROM ma_resource u JOIN ma_resource_ref r"
                        + " ON r.tenant_id = u.tenant_id AND r.session_id = u.session_id AND r.resource_id = u.resource_id"
                        + " WHERE u.tenant_id = ? AND u.session_id = ? AND r.owner_kind = 'JOURNAL'"
                        + " AND u.kind IN ('managed-hosted-model-usage-v2', 'managed-hook-model-usage-v2', 'managed-session-model-stats')",
                (row, index) -> {
                    try {
                        return json.readTree(row.getBytes(1)).get("statistics");
                    } catch (IOException error) {
                        throw new UncheckedIOException(error);
                    }
                }, tenant, sessionId);
        assertThat(snapshots).as("Committed diagnostic resources from the packaged Harness").isNotEmpty();
        assertThat(jdbc.queryForObject("SELECT has_activity_diagnostics FROM ma_session_head"
                        + " WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'",
                Boolean.class, tenant, sessionId)).isTrue();
        return snapshots.stream().max(java.util.Comparator.comparingLong(value -> value.path("snapshotRevision").asLong())).orElseThrow();
    }

    @Test
    @Timeout(240)
    void lifecycleOperationsCloseThePackagedHarnessSession() throws Exception {
        Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath();
        assertThat(cli).as("Build and bundle the packaged CLI first").isRegularFile();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(new DriverManagerDataSource(required("mysql.url"),
                required("mysql.user"), System.getProperty("mysql.password", "")));
        startModel();
        // The Harness writes to the Store and polls work through Spring, so Spring's address
        // must be known before it starts.
        springPort = reservePort();
        spring = startHostedControlPlane(springPort, "100ms");
        startHarness(cli, "http://127.0.0.1:" + springPort);
        HostedGateTestSupport.awaitHarnessContract(spring);
        try {
            String id = api("POST", "/v1/agents/sessions", "create", """
                    {"agent_id":"qwen-code",
                     "input":[{"type":"input_text","text":"LIFECYCLE_FIRST"}]}
                    """, 202).path("id").asText();
            await(() -> api("GET", "/v1/agents/sessions/" + id + "/events", null, null, 200)
                    .path("data").toString().contains("\"turn.completed\""),
                    SETTLEMENT_POLL_SECONDS, "Turn completion");
            assertThat(writerState(id)).isEqualTo("ACTIVE");

            JsonNode close = api("POST", "/v1/agents/sessions/" + id + "/close", "close",
                    null, 202);
            assertThat(close.path("status").asText()).isEqualTo("pending");
            JsonNode closed = awaitOperation(id, close.path("id").asText());
            assertThat(closed.path("admission_stage").asText()).isEqualTo("harness_confirmed");
            // The Harness settled the Session before the operation completed.
            assertThat(writerState(id)).isEqualTo("SEALED");
            assertThat(api("GET", "/v1/agents/sessions/" + id, null, null, 200)
                    .path("status").asText()).isEqualTo("closed");

            String deleteId = api("DELETE", "/v1/agents/sessions/" + id, "delete", null, 202)
                    .path("id").asText();
            assertThat(awaitOperation(id, deleteId).path("admission_stage").asText())
                    .isEqualTo("java_durable");
            api("GET", "/v1/agents/sessions/" + id, null, null, 404);
            assertThat(writerState(id)).isEqualTo("DELETED");
            assertThat(modelRequests).hasSize(1);
            cancelAutomationOccurrence();
            assertThat(modelFailure.get()).isNull();
        } catch (Exception | AssertionError failure) {
            System.err.println("HOSTED_MYSQL_HARNESS_LOG\n" + logs());
            throw failure;
        }
    }

    @Test
    @Timeout(160)
    void twoControlPlanesReuseAndCancelOnTheOriginalHarness() throws Exception {
        Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath();
        assertThat(cli).isRegularFile();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(
                new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                        System.getProperty("mysql.password", "")));
        startModel();
        springPort = reservePort();
        spring = startHostedControlPlane(springPort, "120s");
        startHarness(cli, "http://127.0.0.1:" + springPort);
        HostedGateTestSupport.awaitHarnessContract(spring);
        // Keep the cold replica's background dispatch scan quiet so it does not
        // race spring's immediate dispatch and attach the cancelled session.
        try (var replica = startHostedControlPlane(0, "120s")) {
            HarnessConnector original = spring.getBean(HarnessConnector.class);
            HarnessConnector cold = replica.getBean(HarnessConnector.class);
            int replicaPort = replica.getWebServer().getPort();
            String sessions = "/v1/agents/sessions";
            String id = api("POST", sessions, "empty-session", """
                    {"agent_id":"qwen-code"}
                    """, 202).path("id").asText();
            var resident = HarnessClaimWait.awaiting(() -> original.createOrLoad(tenant, id, false));
            assertThat(resident.bootId()).isNotBlank();
            assertThat(jdbc.queryForObject("SELECT harness_owner_boot_id FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, id)).isEqualTo(resident.bootId());
            assertThat(cold.attachedSessions()).isEmpty();

            api(replicaPort, "POST", sessions + "/" + id + "/events", "first-turn", """
                    {"type":"agent.session.input.message",
                     "input":[{"type":"input_text","text":"FIRST_FROM_REPLICA"}]}
                    """, 202);
            await(() -> api("GET", sessions + "/" + id + "/events", null, null, 200)
                    .path("data").toString().contains("\"turn.completed\""),
                    SETTLEMENT_POLL_SECONDS, "First Turn from the cold replica");
            assertThat(jdbc.queryForObject("SELECT harness_boot_id FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, id)).isEqualTo(resident.bootId());
            assertThat(cold.attachedSessions()).anyMatch(attachment -> id.equals(attachment.sessionId()));
            assertThat(modelRequests).hasSize(1);
            assertThat(jdbc.queryForObject("SELECT writer_generation FROM ma_session_head WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'",
                    Long.class, tenant, id)).isEqualTo(1L);

            String cancelled = api("POST", sessions, "cancel-session", """
                    {"agent_id":"qwen-code",
                     "input":[{"type":"input_text","text":"MYSQL_CANCEL"}]}
                    """, 202).path("id").asText();
            assertThat(cancellationRequested.await(15, TimeUnit.SECONDS)).isTrue();
            assertThat(cold.attachedSessions()).noneMatch(attachment -> cancelled.equals(attachment.sessionId()));
            String promptId = jdbc.queryForObject("SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, cancelled);
            cold.cancelOriginalTurn(tenant, cancelled, promptId);
            releaseCancellation.countDown();
            await(() -> api("GET", sessions + "/" + cancelled + "/events", null, null, 200)
                    .path("data").toString().contains("\"turn.cancelled\""),
                    SETTLEMENT_POLL_SECONDS, "Original Turn cancelled from the cold replica");
            assertThat(modelRequests).hasSize(2);
        } catch (Exception | AssertionError failure) {
            System.err.println("HOSTED_MYSQL_HARNESS_LOG\n" + logs());
            throw failure;
        }
    }

    @Test
    @Timeout(100)
    void twoControlPlanesAgreeOnRecoveryWithoutAttachingTheColdReplica() throws Exception {
        Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath();
        assertThat(cli).isRegularFile();
        var source = new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                System.getProperty("mysql.password", ""));
        jdbc = new ManagedSchemaJdbcTemplate(source);
        startModel();
        springPort = reservePort();
        spring = startHostedControlPlane(springPort, "120s");
        startHarness(cli, "http://127.0.0.1:" + springPort);
        HostedGateTestSupport.awaitHarnessContract(spring);
        try (var replica = startHostedControlPlane(0, "120s")) {
            HarnessConnector warm = spring.getBean(HarnessConnector.class);
            HarnessConnector cold = replica.getBean(HarnessConnector.class);
            int replicaPort = replica.getWebServer().getPort();
            String sessions = "/v1/agents/sessions";
            String id = api("POST", sessions, "recovery-session", """
                    {"agent_id":"qwen-code","input":[{"type":"input_text","text":"RECOVERY_FIXTURE"}]}
                    """, 202).path("id").asText();
            String path = sessions + "/" + id;
            await(() -> api("GET", path + "/events", null, null, 200)
                    .path("data").toString().contains("\"turn.completed\""),
                    SETTLEMENT_POLL_SECONDS, "Harness commits the original Turn");
            String promptId = jdbc.queryForObject("SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, id);
            await(() -> {
                var status = warm.inspectRecovery(tenant, id, promptId);
                return status != null && status.nextTurnAllowed();
            }, 15, "Resident Harness permits continuation");
            assertThat(cold.attachedSessions()).isEmpty();

            // Seed a persisted external Session view after the real Harness commits its prompt.
            // This models a control plane that has not projected the Harness terminal yet.
            var manager = new DataSourceTransactionManager(source);
            new ExternalStorageRegistrationStore(jdbc, manager).registerExternalStorage(tenant, "register",
                    new ExternalStorageRegistration(
                            new ExternalStorageRegistration.ExternalStorageIdentity("provider", "physical", 1),
                            new ExternalStorageRegistration.StorageAlias("external", "/aliases/external", "/remote/external")));
            new ExternalWorkspaceMaterializationStore(jdbc, manager)
                    .materialize(tenant, "external", "External", "actor", "materialize", null);
            assertThat(jdbc.update("""
                    UPDATE ma_session SET workspace_id = 'external', workspace_generation = 1,
                        workspace_storage_id = 'external', cwd_relative = '.', context_config_ref = ?,
                        context_revision = 1, workspace_config_ref = ?, workspace_policy_ref = ?, tool_profile = ?
                    WHERE tenant_id = ? AND session_id = ?
                    """, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF, WorkspaceToolProfiles.EXTERNAL_FILES, tenant, id)).isEqualTo(1);
            assertThat(jdbc.update("""
                    UPDATE ma_public_event SET source_key = NULL
                    WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION'
                        AND is_terminal = 1 AND source_key IS NOT NULL
                    """, tenant, id)).isPositive();
            assertThat(jdbc.update("""
                    UPDATE ma_turn SET status = 'RUNNING', completed_at = NULL, error_code = ?
                    WHERE tenant_id = ? AND session_id = ?
                    """, TurnExecutionStore.RUNTIME_RECOVERY_BLOCKED, tenant, id)).isEqualTo(1);

            var active = api("GET", path + "/recovery", null, null, 200);
            assertThat(active.path("reasonCode").asText()).isEqualTo("recovery_evidence_unavailable");
            assertThat(active.path("nextTurnAllowed")).isEqualTo(BooleanNode.FALSE);
            assertThat(api(replicaPort, "GET", path + "/recovery", null, null, 200)).isEqualTo(active);
            assertThat(api("GET", path, null, null, 200).path("recovery")).isEqualTo(active);
            assertThat(api(replicaPort, "GET", path, null, null, 200).path("recovery")).isEqualTo(active);

            var journal = jdbc.queryForMap("""
                    SELECT state, writer_id, writer_generation FROM ma_session_head
                    WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'
                    """, tenant, id);
            assertThat(jdbc.update("""
                    UPDATE ma_turn SET status = 'FAILED', completed_at = gmt_modified
                    WHERE tenant_id = ? AND session_id = ?
                    """, tenant, id)).isEqualTo(1);
            var terminal = api("GET", path + "/recovery", null, null, 200);
            assertThat(terminal.path("reasonCode").asText()).isEqualTo("ready");
            assertThat(terminal.path("nextTurnAllowed")).isEqualTo(BooleanNode.TRUE);
            assertThat(api(replicaPort, "GET", path + "/recovery", null, null, 200)).isEqualTo(terminal);
            assertThat(cold.attachedSessions()).isEmpty();
            assertThat(jdbc.queryForMap("""
                    SELECT state, writer_id, writer_generation FROM ma_session_head
                    WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'
                    """, tenant, id)).isEqualTo(journal);
            assertThat(modelRequests).hasSize(1);
        } catch (Exception | AssertionError failure) {
            System.err.println("HOSTED_MYSQL_HARNESS_LOG\n" + logs());
            throw failure;
        }
    }

    private ServletWebServerApplicationContext startHostedControlPlane(int port, String scanDelay) {
        return (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class).run(
                "--server.address=127.0.0.1", "--server.port=" + port,
                "--spring.datasource.url=" + required("mysql.url"),
                "--spring.datasource.username=" + required("mysql.user"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.druid.max-active=3",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + springPort,
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-store.workspace-id=hosted-lifecycle-workspace",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.token=" + TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                "--qwen.managed-agent.trusted-actor-header=X-Qwen-Actor-Id",
                "--qwen.managed-agent.runtime-broker.enabled=false",
                "--qwen.managed-agent.dispatch.scan-delay=" + scanDelay);
    }

    private void cancelAutomationOccurrence() throws Exception {
        String id = api("POST", "/v1/agents/sessions", "automation-session", """
                {"agent_id":"qwen-code",
                 "input":[{"type":"input_text","text":"AUTOMATION_INIT"}]}
                """, 202).path("id").asText();
        String sessionPath = "/v1/agents/sessions/" + id;
        await(() -> api("GET", sessionPath + "/events", null, null, 200)
                .path("data").toString().contains("\"turn.completed\""),
                SETTLEMENT_POLL_SECONDS, "Automation Session ready");
        // Public Automation creation requires a bound Workspace; prepare
        // this text-only fixture through the real Harness instead.
        HarnessConnector harness = spring.getBean(HarnessConnector.class);
        String schedule = "asch_" + UUID.randomUUID().toString().replace("-", "");
        Map<String, Object> definition = Map.of(
                "operationId", UUID.randomUUID().toString(),
                "kind", "define_schedule", "scheduleId", schedule,
                "definition", Map.of("goal", "Cancel one occurrence", "cron", "0 0 1 1 *",
                        "timezone", "UTC", "prompt", "MYSQL_CANCEL"));
        harness.runAutomationOperation(tenant, id, definition);
        harness.runAutomationOperation(tenant, id, Map.of(
                "operationId", UUID.randomUUID().toString(),
                "kind", "fire_run", "scheduleId", schedule,
                "definitionRevision", 1, "occurrenceKey", "manual:cancel",
                "trigger", "manual", "firedAt", System.currentTimeMillis()));
        assertThat(cancellationRequested.await(15, TimeUnit.SECONDS))
                .as("The automation wake reaches the actual model request").isTrue();
        JsonNode tasks = api("GET", sessionPath + "/tasks", null, null, 200).path("data");
        JsonNode task = java.util.stream.StreamSupport.stream(tasks.spliterator(), false)
                .filter(value -> "automation_run".equals(value.path("kind").asText()))
                .findFirst().orElseThrow();
        assertThat(task.path("action_capabilities").toString()).contains("cancel");
        String taskPath = sessionPath + "/tasks/" + task.path("id").asText();
        JsonNode admitted = api("POST", taskPath + "/cancel", "automation-cancel", null, 202);
        assertThat(admitted.path("type").asText()).isEqualTo("task_cancel");
        JsonNode completed = awaitOperation(id, admitted.path("id").asText());
        assertThat(completed.path("admission_stage").asText()).isEqualTo("harness_confirmed");
        assertThat(api("GET", taskPath, null, null, 200).path("state").asText())
                .isEqualTo("cancelled");
        assertThat(api("POST", taskPath + "/cancel", "automation-cancel", null, 202)
                .path("id").asText()).isEqualTo(admitted.path("id").asText());
        JsonNode preserved = json.valueToTree(harness.runAutomationOperation(tenant, id,
                Map.of("operationId", UUID.randomUUID().toString(),
                        "kind", "define_schedule", "scheduleId", schedule,
                        "definition", Map.of())).get("schedule"));
        assertThat(preserved.path("enabled").asBoolean()).isTrue();
        assertThat(preserved.path("revision").asLong()).isEqualTo(1);
        releaseCancellation.countDown();
        JsonNode closing = api("POST", sessionPath + "/close", "automation-close", null, 202);
        awaitOperation(id, closing.path("id").asText());
    }

    private JsonNode awaitOperation(String session, String operationId)
            throws InterruptedException {
        AtomicReference<JsonNode> operation = new AtomicReference<>();
        await(() -> {
            operation.set(api("GET", "/v1/agents/sessions/" + session + "/operations/"
                    + operationId, null, null, 200));
            return "completed".equals(operation.get().path("status").asText());
        }, SETTLEMENT_POLL_SECONDS, "Operation " + operationId);
        return operation.get();
    }

    private JsonNode api(String method, String path, String idempotencyKey, String body,
            int expected) {
        return api(springPort, method, path, idempotencyKey, body, expected);
    }

    private JsonNode api(int port, String method, String path, String idempotencyKey, String body,
            int expected) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(
                    URI.create("http://127.0.0.1:" + port + path))
                    .timeout(Duration.ofSeconds(10))
                    .header("X-Qwen-Tenant-Id", tenant)
                    .header("X-Qwen-Actor-Id", "actor")
                    .header("Accept", "application/json")
                    .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                            : HttpRequest.BodyPublishers.ofString(body));
            if (body != null) {
                request.header("Content-Type", "application/json");
            }
            if (idempotencyKey != null) {
                request.header("Idempotency-Key", idempotencyKey);
            }
            HttpResponse<String> response = HttpClient.newHttpClient().send(request.build(),
                    HttpResponse.BodyHandlers.ofString());
            assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body())
                    .isEqualTo(expected);
            return json.readTree(response.body());
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(failure);
        }
    }

    private String writerState(String session) {
        return jdbc.queryForObject("SELECT state FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", String.class, tenant, session);
    }

    private void startModel() throws IOException {
        model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        modelPort = model.getAddress().getPort();
        model.setExecutor(modelExecutor);
        model.createContext("/v1/chat/completions", this::respondToModel);
        model.start();
    }

    private void respondToModel(HttpExchange exchange) throws IOException {
        try {
            JsonNode request = json.readTree(exchange.getRequestBody());
            modelRequests.add(request);
            if (request.path("messages").toString().contains("MYSQL_CANCEL")) {
                cancellationRequested.countDown();
                assertThat(releaseCancellation.await(30, TimeUnit.SECONDS)).isTrue();
                return;
            }
            ObjectNode chunk = json.createObjectNode();
            chunk.put("id", "mysql-fixture").put("object", "chat.completion.chunk")
                    .put("created", 0).put("model", MODEL);
            ObjectNode choice = chunk.putArray("choices").addObject().put("index", 0);
            ObjectNode delta = choice.putObject("delta").put("role", "assistant");
            boolean callsHost = modelRequests.size() == 1 && request.path("messages").toString().contains(HOST_ACTION_PROMPT);
            if (callsHost) {
                delta.putArray("tool_calls").addObject().put("index", 0).put("id", "call-host-action")
                        .put("type", "function").putObject("function").put("name", HOST_ACTION_NAME)
                        .put("arguments", "{\"score\":1e-7}");
            } else {
                delta.put("content", "MYSQL_REPLY_" + modelRequests.size());
            }
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", callsHost ? "tool_calls" : "stop");
            byte[] body = (first + "data: " + json.writeValueAsString(chunk)
                    + "\n\ndata: [DONE]\n\n").getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
        } catch (Exception | AssertionError failure) {
            modelFailure.compareAndSet(null, failure);
        } finally {
            exchange.close();
        }
    }

    private void startHarness(Path cli) throws Exception {
        startHarness(cli, null);
    }

    private void startHarness(Path cli, String workUrl) throws Exception {
        Path home = Files.createDirectory(temporary.resolve("home"));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        Path workspace = Files.createDirectory(temporary.resolve("workspace"));
        String modelUrl = "http://127.0.0.1:" + modelPort + "/v1";
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "model", Map.of("name", MODEL), "telemetry", Map.of("enabled", false),
                "modelProviders", Map.of("openai", List.of(Map.of("id", MODEL,
                        "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
        List<String> args = new ArrayList<>(List.of(System.getProperty("qwen.node", "node"),
                cli.toString(), "serve", "--profile", "hosted-harness", "--http-bridge"));
        if (workUrl == null) {
            args.addAll(List.of("--port", "0", "--hostname", "127.0.0.1"));
        }
        args.addAll(List.of("--require-auth", "--no-web", "--workspace", workspace.toString()));
        Path healthFile = temporary.resolve("runtime").resolve("hosted-harness-health.json");
        ProcessBuilder builder = new ProcessBuilder(args).directory(workspace.toFile())
                .redirectErrorStream(true);
        Map<String, String> environment = builder.environment();
        environment.clear();
        for (String name : List.of("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT")) {
            if (System.getenv(name) != null) {
                environment.put(name, System.getenv(name));
            }
        }
        environment.putAll(Map.of("HOME", home.toString(), "USERPROFILE", home.toString(),
                "QWEN_HOME", config.toString(), "QWEN_RUNTIME_DIR", temporary.resolve("runtime").toString(),
                "OPENAI_API_KEY", "fake-local-key", "OPENAI_BASE_URL", modelUrl,
                "OPENAI_MODEL", MODEL, "QWEN_MODEL", MODEL,
                "QWEN_SERVER_TOKEN", TOKEN, "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST));
        environment.put("QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString());
        if (workUrl != null) {
            environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", "harness-1");
            environment.put("QWEN_MANAGED_HARNESS_WORK_URL", workUrl);
        }
        environment.put("TMPDIR", temporary.toString());
        environment.put("TMP", temporary.toString());
        environment.put("TEMP", temporary.toString());
        environment.put("QWEN_CODE_SYSTEM_SETTINGS_PATH", temporary.resolve("system-settings.json").toString());
        environment.put("QWEN_CODE_SYSTEM_DEFAULTS_PATH", temporary.resolve("system-defaults.json").toString());
        environment.put("QWEN_CODE_TRUSTED_FOLDERS_PATH", temporary.resolve("trusted-folders.json").toString());
        child = builder.start();
        watchdog.schedule(this::killChild, 300, TimeUnit.SECONDS);
        outputReader = Thread.ofPlatform().daemon().start(() -> {
            try (var reader = child.inputReader(StandardCharsets.UTF_8)) {
                char[] buffer = new char[2048];
                for (int count; (count = reader.read(buffer)) >= 0;) {
                    synchronized (output) {
                        output.append(buffer, 0, count);
                        if (output.length() > 16_384) {
                            output.delete(0, output.length() - 16_384);
                        }
                    }
                }
            } catch (IOException failure) {
                synchronized (output) {
                    output.append(failure);
                }
            }
        });
        if (workUrl != null) {
            harnessPort = 0;
            await(() -> {
                assertThat(child.isAlive()).as("Hosted Harness exited:\n%s", logs()).isTrue();
                JsonNode health = HostedGateTestSupport.readHarnessHealth(healthFile);
                return health != null
                        && health.path("pid").asLong(-1L) == child.pid()
                        && !health.path("bootId").asText("").isBlank();
            }, 30, "Hosted Harness pull startup");
        } else {
            await(() -> {
                assertThat(child.isAlive()).as("Hosted Harness exited:\n%s", logs()).isTrue();
                var match = LISTENING.matcher(logs());
                if (!match.find()) {
                    return false;
                }
                harnessPort = Integer.parseInt(match.group(1));
                return true;
            }, 30, "Hosted Harness startup");
            await(this::harnessReady, 15, "Hosted Harness readiness");
        }
    }

    private boolean harnessReady() {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) URI.create("http://127.0.0.1:"
                    + harnessPort + "/capabilities").toURL().openConnection();
            connection.setRequestProperty("Authorization", "Bearer " + TOKEN);
            connection.setConnectTimeout(1000);
            connection.setReadTimeout(1000);
            return connection.getResponseCode() == 200;
        } catch (IOException unavailable) {
            return false;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private SubmitHarnessTurn prompt(HarnessSessionRef session, String text) {
        List<Map<String, Object>> content = List.of(Map.of("type", "text", "text", text));
        return SubmitHarnessTurn.builder().session(session).promptId(UUID.randomUUID().toString())
                .payloadDigest(SubmitHarnessTurn.computePayloadDigest(content))
                .addContent(content.getFirst()).build();
    }

    private List<JsonNode> awaitTurn(HostedHarnessClient client, HarnessSessionRef session,
            PromptReceipt receipt) throws Exception {
        await(() -> !client.getStatus(session).hasActivePrompt(), 30, "Hosted turn settlement");
        List<JsonNode> committed = transcript(client, session, receipt.getLastEventId());
        assertThat(committed).isNotEmpty();
        assertThat(terminal(committed).path("promptId").asText()).isEqualTo(receipt.getPromptId());
        for (JsonNode event : committed) {
            assertThat(event.path("data").path("sessionId").asText()).isEqualTo(sessionId);
            if (event.has("promptId")) {
                assertThat(event.path("promptId").asText()).isEqualTo(receipt.getPromptId());
            }
        }
        List<JsonNode> streamed = readEvents(client, session, receipt.getLastEventId(),
                receipt.getEventEpoch(), committed.size());
        assertThat(streamed).isEqualTo(committed);
        return streamed;
    }

    private List<JsonNode> transcript(HostedHarnessClient client, HarnessSessionRef session,
            long after) {
        var page = client.getTranscript(GetHarnessTranscript.builder().session(session)
                .cursor(Long.toString(after)).limit(256).build());
        assertThat(page.hasMore()).isFalse();
        return page.getEvents().stream().map(value -> (JsonNode) json.valueToTree(value)).toList();
    }

    private List<JsonNode> readEvents(HostedHarnessClient client, HarnessSessionRef session,
            long after, String epoch, int count) throws IOException {
        // Stream.close queues on the stream lock and cannot interrupt the client's blocking read.
        var deadline = watchdog.schedule(this::killChild, 10, TimeUnit.SECONDS);
        try (HarnessEventStream stream = client.streamEvents(StreamHarnessEvents.builder()
                .session(session).lastEventId(after).eventEpoch(epoch).build())) {
            List<JsonNode> result = new ArrayList<>();
            for (int i = 0; i < count; i++) {
                DaemonEvent event = stream.next();
                assertThat(event).isNotNull();
                ObjectNode envelope = json.createObjectNode().put("v", event.getVersion())
                        .put("id", event.getId()).put("type", event.getType());
                envelope.set("data", json.valueToTree(event.getData()));
                if (event.getPromptId() != null) {
                    envelope.put("promptId", event.getPromptId());
                }
                result.add(json.readTree(envelope.toString()));
            }
            return result;
        } finally {
            deadline.cancel(false);
        }
    }

    private void assertCompleted(List<JsonNode> events, String text) {
        JsonNode completed = terminal(events);
        assertThat(completed.path("type").asText()).isEqualTo("turn_complete");
        assertThat(completed.path("data").path("stopReason").asText()).isEqualTo("end_turn");
        assertThat(events.stream().filter(event -> "session_update".equals(event.path("type").asText()))
                .map(event -> event.path("data").path("update").path("content").path("text").asText()))
                .containsExactly(text);
        assertThat(events.stream().filter(event -> "session_update".equals(event.path("type").asText()))
                .mapToLong(event -> event.path("id").asLong()).max().orElseThrow())
                .isLessThan(completed.path("id").asLong());
    }

    private void assertHistory(int index, String... retained) {
        String history = modelRequests.get(index).path("messages").toString();
        for (String text : retained) {
            assertThat(history.contains(text))
                    .as("Model request %s after cancellation must retain %s", index + 1, text).isTrue();
        }
        assertThat(history.contains("MYSQL_CANCEL"))
                .as("Model request %s must not replay the cancelled prompt", index + 1).isFalse();
    }

    private JsonNode terminal(List<JsonNode> events) {
        List<JsonNode> terminals = events.stream().filter(event ->
                "turn_complete".equals(event.path("type").asText())
                        || "turn_error".equals(event.path("type").asText())).toList();
        assertThat(terminals).hasSize(1);
        return terminals.getFirst();
    }

    private void assertTranscriptPrefix(List<JsonNode> before, List<JsonNode> after) {
        assertThat(after).startsWith(before.toArray(JsonNode[]::new));
        for (int index = before.size(); index < after.size(); index++) {
            JsonNode event = after.get(index);
            assertThat(event.path("type").asText()).isEqualTo("managed_journal_event");
            assertThat(event.path("promptId").isMissingNode()).isTrue();
            assertThat(event.path("data")).isEqualTo(json.valueToTree(Map.of("sessionId", sessionId)));
            assertThat(event.path("id").asLong()).isEqualTo(after.get(index - 1).path("id").asLong() + 1);
        }
    }

    private void assertWriter(String state, long generation) {
        Map<String, Object> head = jdbc.queryForMap("SELECT state, writer_generation"
                + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                tenant, sessionId);
        assertThat(head.get("state")).isEqualTo(state);
        assertThat(((Number) head.get("writer_generation")).longValue()).isEqualTo(generation);
    }

    private void await(BooleanSupplier predicate, int seconds, String label) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
        while (System.nanoTime() < deadline) {
            if (predicate.getAsBoolean()) {
                return;
            }
            Thread.sleep(50);
        }
        throw new AssertionError(label + " timed out\n" + logs());
    }

    private String logs() {
        synchronized (output) {
            return output.toString();
        }
    }

    private void killChild() {
        child.descendants().forEach(ProcessHandle::destroyForcibly);
        child.destroyForcibly();
    }

    @AfterEach
    void cleanup() throws Exception {
        releaseCancellation.countDown();
        watchdog.shutdownNow();
        try {
            if (child != null) {
                child.descendants().forEach(ProcessHandle::destroyForcibly);
                child.destroy();
                if (!child.waitFor(5, TimeUnit.SECONDS)) {
                    child.destroyForcibly();
                }
                assertThat(child.waitFor(5, TimeUnit.SECONDS)).as("Hosted child must exit").isTrue();
            }
        } finally {
            try {
                if (model != null) {
                    model.stop(0);
                }
            } finally {
                modelExecutor.shutdownNow();
                if (spring != null) {
                    spring.close();
                }
                if (outputReader != null) {
                    outputReader.join(1000);
                }
            }
        }
        for (int port : List.of(harnessPort, modelPort, springPort)) {
            if (port != 0) {
                try (ServerSocket socket = new ServerSocket()) {
                    socket.setReuseAddress(true);
                    socket.bind(new InetSocketAddress("127.0.0.1", port));
                }
            }
        }
    }

    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException("Required integration prerequisite: -D" + name);
        }
        return value;
    }
}
