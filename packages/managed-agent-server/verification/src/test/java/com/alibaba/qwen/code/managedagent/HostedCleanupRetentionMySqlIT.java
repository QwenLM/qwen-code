package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.ManagedRuntimeRetentionGuard;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.managedagent.workspace.runtime.RuntimeRetentionJob;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeRetention;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;

class HostedCleanupRetentionMySqlIT extends HostedCleanupRetentionTest {
    private static final String HARNESS_TOKEN = "cleanup-retention-e2e-token";
    private static final String CAPABILITY_DIGEST = "sha256:" + "a".repeat(64);
    private static final String CREDENTIAL_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

    private IsolatedManagedSchemaMySqlTestDatabase database;

    @TempDir
    private Path temporary;

    @Test
    @Timeout(240)
    @ExtendWith(OutputCaptureExtension.class)
    void replacementHarnessReplaysOriginalReleaseAfterRetentionAndCompletesNextTurnOnMySql(
            CapturedOutput output) throws Exception {
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js"))
                .toAbsolutePath().normalize();
        assertThat(cli).as("Build and bundle dist/cli.js first").isRegularFile();
        String node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with an absolute Node.js 22+ path").isNotBlank();
        String tenant = UUID.randomUUID().toString();
        var json = new ObjectMapper();
        Path root = Files.createDirectory(temporary.toRealPath().resolve("hosted-replay"));
        Path workspace = Files.createDirectories(root.resolve("workspace/child")).getParent();
        Path decoy = Files.createDirectory(root.resolve("decoy"));
        Path brokerDir = Files.createDirectory(root.resolve("broker"),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        WorkspaceTestStorage.prepareNativeRoot(workspace);
        Files.setLastModifiedTime(workspace, FileTime.fromMillis(1));
        Files.writeString(workspace.resolve("child/proof.txt"), "before");
        var modelFailure = new AtomicReference<Throwable>();
        var withholdRelease = new AtomicBoolean(true);
        var releaseWithheld = new CountDownLatch(1);
        var withheldReleases = new AtomicInteger();
        var replayedReleaseSuccesses = new AtomicInteger();
        var originalReleasePath = new AtomicReference<String>();
        var originalReleaseRequest = new AtomicReference<JsonNode>();
        var replayedReleaseRequest = new AtomicReference<JsonNode>();
        var replayedReleaseResponse = new AtomicReference<JsonNode>();
        HttpServer model = startCleanupReplayModel(json, modelFailure);
        List<Process> harnesses = new ArrayList<>();
        try (var fresh = new IsolatedManagedSchemaMySqlTestDatabase();
                var storeRelay = new HostedLifecycleRelay();
                var brokerRelay = new HostedLifecycleRelay();
                var http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build()) {
            assertMySqlServer(fresh.source());
            boolean verifiedRecovery = List.of("Linux", "Mac OS X").contains(System.getProperty("os.name"));
            var app = new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                    .initializers(context -> ((GenericApplicationContext) context).registerBean(
                            "cleanupRetentionFixtureAuth",
                            org.springframework.boot.web.servlet.FilterRegistrationBean.class,
                            () -> HostedGateTestSupport.authentication(tenant, "cleanup-retention-e2e")));
            try (var spring = (ServletWebServerApplicationContext) app.run(
                    "--server.address=127.0.0.1", "--server.port=0",
                    "--spring.datasource.url=" + fresh.url(),
                    "--spring.datasource.username=" + System.getProperty("mysql.user"),
                    "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                    "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                    "--qwen.managed-agent.session-store.enabled=true",
                    "--qwen.managed-agent.session-store.base-url=" + storeRelay.uri(),
                    "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                    "--qwen.managed-agent.session-store.workspace-id=unused-global-workspace",
                    "--qwen.managed-agent.session-store.writer-lease-duration=6s",
                    "--qwen.managed-agent.dispatch.scan-delay=500ms",
                    "--qwen.managed-agent.dispatch.lease-duration=5s",
                    "--qwen.managed-agent.dispatch.lease-renew-interval=1s",
                    "--qwen.managed-agent.harness.enabled=true",
                    "--qwen.managed-agent.harness.token=" + HARNESS_TOKEN,
                    "--qwen.managed-agent.harness.capability-digest=" + CAPABILITY_DIGEST,
                    "--qwen.managed-agent.harness.workspace-files-enabled=true",
                    "--qwen.managed-agent.harness.approval-mode=yolo",
                    "--qwen.managed-agent.harness.heartbeat-interval=1s",
                    "--qwen.managed-agent.harness.request-timeout=10s",
                    "--qwen.managed-agent.runtime-broker.enabled=true",
                    "--qwen.managed-agent.runtime-broker.token=" + HARNESS_TOKEN,
                    "--qwen.managed-agent.runtime-broker.durable-local-process=true",
                    "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=" + verifiedRecovery,
                    "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                    "--qwen.managed-agent.runtime-broker.workspace-cwd=" + decoy,
                    "--qwen.managed-agent.runtime-broker.state-directory=" + brokerDir,
                    "--qwen.managed-agent.runtime-broker.credential-key-id=cleanup-e2e",
                    "--qwen.managed-agent.runtime-broker.credential-key=" + CREDENTIAL_KEY,
                    "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                    "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                    "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                    "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                    "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + workspace,
                    "--qwen.managed-agent.runtime-broker.retention.enabled=true",
                    "--qwen.managed-agent.runtime-broker.retention.max-age=30d",
                    "--qwen.managed-agent.runtime-broker.retention.scan-delay=500ms",
                    "--qwen.managed-agent.runtime-broker.retention.batch-size=100")) {
                int springPort = spring.getWebServer().getPort();
                URI springUri = URI.create("http://127.0.0.1:" + springPort);
                storeRelay.backend(springUri);
                brokerRelay.backend(springUri);
                JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
                jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, 'workspace', 1,"
                        + " 'storage', 'Cleanup Retention E2E', ?, ?, 'ACTIVE')", tenant,
                        WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
                jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant,
                        "actor".getBytes(StandardCharsets.UTF_8));
                if (verifiedRecovery) {
                    spring.getBean(WorkspaceStorageGuard.class).register(tenant, "storage",
                            UUID.randomUUID().toString());
                }
                brokerRelay.fault(new HostedLifecycleRelay.Fault() {
                    @Override
                    public byte[] rewriteResponse(HostedLifecycleRelay.Request request, int status,
                            byte[] responseBody) throws Exception {
                        if (!"POST".equals(request.method()) || !request.path().endsWith(":release")
                                || request.path().endsWith(":release-mount")) {
                            return responseBody;
                        }
                        JsonNode reqJson = json.readTree(request.body());
                        JsonNode resJson = json.readTree(responseBody);
                        if (withholdRelease.get()) {
                            assertThat(status).as("Broker must succeed before reply is withheld").isEqualTo(200);
                            assertThat(resJson.path("released").asBoolean()).isTrue();
                            originalReleasePath.compareAndSet(null, request.path());
                            originalReleaseRequest.compareAndSet(null, reqJson);
                            withheldReleases.incrementAndGet();
                            releaseWithheld.countDown();
                            return null;
                        }
                        if (request.path().equals(originalReleasePath.get())) {
                            replayedReleaseRequest.compareAndSet(null, reqJson);
                            replayedReleaseResponse.compareAndSet(null, resJson);
                            if (status == 200 && resJson.path("released").asBoolean()) {
                                replayedReleaseSuccesses.incrementAndGet();
                            }
                        }
                        return responseBody;
                    }
                });
                String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1";
                Process firstHarness = startHostedHarness(node, cli, root, "harness-1", decoy,
                        brokerRelay.uri(), storeRelay.uri(), modelUrl, json);
                harnesses.add(firstHarness);
                HostedGateTestSupport.awaitHarnessContract(spring);

                String sessionId = sendJson(http, json, springPort, tenant, "POST", "/v1/agents/sessions",
                        Map.of("agent_id", "qwen-code", "input", List.of(),
                                "workspace", Map.of("workspace_id", "workspace", "cwd_relative", "child")),
                        "create-cleanup-retention", 202).path("id").asText();
                sendJson(http, json, springPort, tenant, "POST", "/v1/agents/sessions/" + sessionId + "/events",
                        Map.of("type", "agent.session.input.message", "input",
                                List.of(Map.of("type", "input_text", "text", "FIRST_TURN_CLEANUP_RETENTION"))),
                        "turn-1", 202);
                assertThat(releaseWithheld.await(60, TimeUnit.SECONDS))
                        .as("Original release reply must be withheld after Broker returned released:true")
                        .isTrue();
                await().atMost(Duration.ofSeconds(45))
                        .failFast(() -> modelFailure.get() != null || brokerRelay.failure() != null)
                        .untilAsserted(() -> assertThat(jdbc.queryForObject(
                                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                                        + " ORDER BY gmt_create ASC LIMIT 1",
                                String.class, tenant, sessionId)).isEqualTo("COMPLETED"));
                assertThat(Files.readString(workspace.resolve("child/proof.txt"))).isEqualTo("after");

                killProcess(firstHarness);
                assertThat(brokerRelay.failure()).isNull();
                assertThat(modelFailure.get()).isNull();
                String firstPromptId = jdbc.queryForObject(
                        "SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                                + " ORDER BY gmt_create ASC LIMIT 1",
                        String.class, tenant, sessionId);
                assertThat(confirmedCleanupCount(jdbc, tenant, sessionId, firstPromptId)).isZero();
                assertThat(owedCleanupRefCount(jdbc, tenant, sessionId)).isEqualTo(1);
                Map<String, Object> originalSession = jdbc.queryForMap(
                        "SELECT binding_id, runtime_generation, session_state FROM ma_runtime_session"
                                + " WHERE tenant_id = ? AND harness_session_id = ? AND runtime_session_id = ?",
                        tenant, sessionId, firstPromptId);
                String originalBindingId = originalSession.get("binding_id").toString();
                long originalGeneration = ((Number) originalSession.get("runtime_generation")).longValue();
                assertThat(originalSession.get("session_state")).isEqualTo("RELEASED");
                assertThat(originalReleaseRequest.get().path("harnessSessionId").asText()).isEqualTo(sessionId);
                assertThat(originalReleaseRequest.get().path("cleanupBindingId").asText()).isEqualTo(originalBindingId);
                assertThat(originalReleaseRequest.get().path("cleanupGeneration").asText())
                        .isEqualTo(Long.toString(originalGeneration));

                await().atMost(Duration.ofSeconds(15)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                        "SELECT IF(writer_lease_until IS NULL OR writer_lease_until <= "
                                + ManagedSchemaTime.SQL_NOW + ", 1, 0) FROM ma_session_head"
                                + " WHERE tenant_id = ? AND session_id = ?",
                        Integer.class, tenant, sessionId)).isEqualTo(1));

                EmbeddedRuntimeBroker broker = spring.getBean(EmbeddedRuntimeBroker.class);
                RuntimeBindingRepository bindingRepository = spring.getBean(RuntimeBindingRepository.class);
                String retireOpId = UUID.randomUUID().toString();
                bindingRepository.requestStorageFence(tenant, "storage", retireOpId);
                broker.service().retireStorageBinding(tenant, "storage", retireOpId,
                        originalBindingId, originalGeneration).toCompletableFuture().get(30, TimeUnit.SECONDS);
                RuntimeBindingRecord retired = bindingRepository.findById(originalBindingId);
                assertThat(retired).isNotNull();
                assertThat(retired.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
                assertThat(retired.getDrainReceipt()).isNotNull();
                assertThat(retired.getDrainReceipt().matches(retired)).isTrue();
                assertThat(jdbc.queryForObject(
                        "SELECT drain_receipt_json FROM ma_runtime_binding WHERE binding_id = ?",
                        String.class, originalBindingId)).isNotBlank();
                jdbc.update("UPDATE ma_storage SET fence_operation_id = NULL WHERE tenant_id = ? AND storage_id = ?",
                        tenant, "storage");

                int outputBeforeAge = output.getAll().length();
                ageBindingFamily(jdbc, originalBindingId, Instant.now().minus(Duration.ofDays(40)));
                assertThat(bindingRepository.findById(originalBindingId).hasLiveOperationAt(Instant.now())).isFalse();
                assertThat(jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_runtime_slot WHERE active_binding_id = ?",
                        Integer.class, originalBindingId)).isZero();

                await().atMost(Duration.ofSeconds(15)).untilAsserted(() -> assertThat(
                        output.getAll().substring(outputBeforeAge))
                        .contains("runtime_retention bindings_scanned=1 children_scanned=0 skipped=1"
                                + " executions_deleted=0 sessions_deleted=0 bindings_deleted=0"));
                assertThat(jdbc.queryForObject(
                        "SELECT binding_state FROM ma_runtime_binding WHERE binding_id = ?",
                        String.class, originalBindingId)).isEqualTo("RELEASED");
                assertThat(jdbc.queryForObject(
                        "SELECT session_state FROM ma_runtime_session WHERE tenant_id = ?"
                                + " AND harness_session_id = ? AND runtime_session_id = ?",
                        String.class, tenant, sessionId, firstPromptId)).isEqualTo("RELEASED");
                assertThat(owedCleanupRefCount(jdbc, tenant, sessionId)).isEqualTo(1);

                assertReleaseConflict(() -> broker.service().releaseOriginal(
                        sessionId, firstPromptId, "never-existed-" + UUID.randomUUID(), originalGeneration)
                        .toCompletableFuture().join());
                assertReleaseConflict(() -> broker.service().releaseOriginal(
                        "foreign-" + UUID.randomUUID(), firstPromptId, originalBindingId, originalGeneration)
                        .toCompletableFuture().join());
                assertReleaseConflict(() -> broker.service().releaseOriginal(
                        sessionId, firstPromptId, originalBindingId, originalGeneration + 1)
                        .toCompletableFuture().join());

                withholdRelease.set(false);
                Process replacementHarness = startHostedHarness(node, cli, root, "harness-2", decoy,
                        brokerRelay.uri(), storeRelay.uri(), modelUrl, json);
                harnesses.add(replacementHarness);

                await().atMost(Duration.ofSeconds(60))
                        .failFast(() -> !replacementHarness.isAlive() || brokerRelay.failure() != null)
                        .untilAsserted(() -> {
                            assertThat(replayedReleaseSuccesses.get()).isGreaterThanOrEqualTo(1);
                            assertThat(confirmedCleanupCount(jdbc, tenant, sessionId, firstPromptId)).isEqualTo(1);
                            assertThat(owedCleanupRefCount(jdbc, tenant, sessionId)).isZero();
                            assertThat(jdbc.queryForObject(
                                    "SELECT COUNT(*) FROM ma_hosted_cleanup_retry"
                                            + " WHERE tenant_id = ? AND session_id = ?",
                                    Integer.class, tenant, sessionId)).isZero();
                        });
                assertThat(replayedReleaseRequest.get().path("harnessSessionId").asText()).isEqualTo(sessionId);
                assertThat(replayedReleaseRequest.get().path("cleanupBindingId").asText())
                        .isEqualTo(originalBindingId);
                assertThat(replayedReleaseRequest.get().path("cleanupGeneration").asText())
                        .isEqualTo(Long.toString(originalGeneration));
                assertThat(replayedReleaseResponse.get().path("released").asBoolean()).isTrue();

                await().atMost(Duration.ofSeconds(15)).untilAsserted(() -> {
                    assertThat(jdbc.queryForObject(
                            "SELECT COUNT(*) FROM ma_runtime_binding WHERE binding_id = ?",
                            Integer.class, originalBindingId)).isZero();
                    assertThat(jdbc.queryForObject(
                            "SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ?",
                            Integer.class, originalBindingId)).isZero();
                    assertThat(jdbc.queryForObject(
                            "SELECT COUNT(*) FROM ma_tool_execution WHERE binding_id = ?",
                            Integer.class, originalBindingId)).isZero();
                    assertThat(output.getAll().substring(outputBeforeAge))
                            .contains("executions_deleted=1 sessions_deleted=1 bindings_deleted=1");
                });
                assertReleaseConflict(() -> broker.service().releaseOriginal(
                        sessionId, firstPromptId, originalBindingId, originalGeneration)
                        .toCompletableFuture().join());

                sendJson(http, json, springPort, tenant, "POST", "/v1/agents/sessions/" + sessionId + "/events",
                        Map.of("type", "agent.session.input.message", "input",
                                List.of(Map.of("type", "input_text", "text", "SECOND_TURN_AFTER_RETENTION"))),
                        "turn-2", 202);
                await().atMost(Duration.ofSeconds(60))
                        .failFast(() -> !replacementHarness.isAlive() || modelFailure.get() != null
                                || brokerRelay.failure() != null)
                        .untilAsserted(() -> assertThat(jdbc.queryForList(
                                "SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                                        + " ORDER BY gmt_create ASC",
                                String.class, tenant, sessionId)).containsExactly("COMPLETED", "COMPLETED"));
                String secondPromptId = jdbc.queryForObject(
                        "SELECT prompt_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                                + " ORDER BY gmt_create DESC LIMIT 1",
                        String.class, tenant, sessionId);
                await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> {
                    assertThat(confirmedCleanupCount(jdbc, tenant, sessionId, firstPromptId)).isEqualTo(1);
                    assertThat(confirmedCleanupCount(jdbc, tenant, sessionId, secondPromptId)).isEqualTo(1);
                    assertThat(owedCleanupRefCount(jdbc, tenant, sessionId)).isZero();
                });

                JsonNode events = sendJson(http, json, springPort, tenant, "GET",
                        "/v1/agents/sessions/" + sessionId + "/events?after=0&limit=200", null, null, 200);
                List<String> terminalTypes = new ArrayList<>();
                var visibleText = new StringBuilder();
                for (JsonNode event : events.path("data")) {
                    String type = event.path("type").asText();
                    assertThat(type).isNotEqualTo("turn.failed");
                    assertThat(event.toString()).doesNotContain("turn_blocked")
                            .doesNotContain("managed_runtime_recovery_blocked");
                    if ("item.output_text.delta".equals(type)) {
                        visibleText.append(event.path("data").path("text").asText());
                    }
                    if (event.path("terminal").asBoolean()) {
                        terminalTypes.add(type);
                    }
                }
                assertThat(terminalTypes).containsExactly("turn.completed", "turn.completed");
                assertThat(visibleText.toString()).contains("TURN_ONE_DONE").contains("TURN_TWO_DONE");
                assertThat(Files.readString(workspace.resolve("child/proof.txt"))).isEqualTo("after-turn-2");
                Map<String, Object> secondSession = jdbc.queryForMap(
                        "SELECT binding_id, runtime_generation, session_state FROM ma_runtime_session"
                                + " WHERE tenant_id = ? AND harness_session_id = ? AND runtime_session_id = ?",
                        tenant, sessionId, secondPromptId);
                assertThat(secondSession.get("binding_id")).isNotEqualTo(originalBindingId);
                assertThat(((Number) secondSession.get("runtime_generation")).longValue())
                        .isGreaterThan(originalGeneration);
                assertThat(secondSession.get("session_state")).isEqualTo("RELEASED");
                assertThat(modelFailure.get()).isNull();
                assertThat(brokerRelay.failure()).isNull();
                System.out.println("HOSTED_CLEANUP_RETENTION_REPLAY_OK withheld=" + withheldReleases.get()
                        + " replayed=" + replayedReleaseSuccesses.get()
                        + " originalBinding=" + originalBindingId
                        + " nextBinding=" + secondSession.get("binding_id"));
            } finally {
                for (Process process : harnesses) {
                    killProcess(process);
                }
                HostedDurableWorkers.stop(brokerDir, json);
            }
        } finally {
            model.stop(0);
        }
    }

    @Test
    @Timeout(120)
    @ExtendWith(OutputCaptureExtension.class)
    void retentionToggleRollbackAndSweepRollbackPreserveOwedCleanupOnMySql(
            CapturedOutput output) throws Exception {
        var json = new ObjectMapper();
        try (var fresh = new IsolatedManagedSchemaMySqlTestDatabase()) {
            assertMySqlServer(fresh.source());
            String eligibleSession = "session-eligible";
            String owedSession = "session-owed";
            String rollbackSession = "session-rollback";
            var directJdbc = new ManagedSchemaJdbcTemplate(fresh.source());
            var transactions = new TransactionTemplate(new DataSourceTransactionManager(fresh.source()));
            RuntimeBindingRecord eligibleBinding;
            RuntimeBindingRecord owedBinding;
            ExtensionRecordJournal owedJournal;
            String[] enabledArgs = staticBrokerSpringArgs(fresh.url(), true);
            try (var spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                    ManagedAgentServerApplication.class).run(enabledArgs)) {
                assertThat(spring.getBeansOfType(RuntimeRetentionJob.class)).hasSize(1);
                JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
                var bindingRepo = (JdbcRuntimeBindingRepository) spring.getBean(RuntimeBindingRepository.class);
                var sessionRepo = spring.getBean(RuntimeSessionRepository.class);
                var executionRepo = spring.getBean(ToolExecutionRepository.class);

                ExtensionRecordJournal eligibleJournal = transactions.execute(ignored -> new ExtensionRecordJournal(
                        VerificationFixtures.managedSessionStore(directJdbc),
                        "tenant", "workspace", eligibleSession).open());
                owedJournal = transactions.execute(ignored -> new ExtensionRecordJournal(
                        VerificationFixtures.managedSessionStore(directJdbc),
                        "tenant", "workspace", owedSession).open());
                assertThat(eligibleJournal).isNotNull();

                owedBinding = seedReleasedFamily(bindingRepo, sessionRepo, executionRepo,
                        owedSession, "prompt-owed");
                var owedRequest = cleanupCommitRequest(json, owedJournal, owedBinding,
                        "debt-owed", "prompt-owed", "owed");
                transactions.executeWithoutResult(ignored -> owedJournal.commit(owedRequest));
                owedJournal.committed(owedRequest);
                assertThat(owedCleanupRefCount(jdbc, "tenant", owedSession)).isEqualTo(1);
                ageBindingFamily(jdbc, owedBinding.getBindingId(), Instant.now().minus(Duration.ofDays(40)));

                eligibleBinding = seedReleasedFamily(bindingRepo, sessionRepo, executionRepo,
                        eligibleSession, "prompt-eligible");
                ageBindingFamily(jdbc, eligibleBinding.getBindingId(), Instant.now().minus(Duration.ofDays(40)));

                await().atMost(Duration.ofSeconds(15)).untilAsserted(() -> {
                    assertThat(bindingRepo.findById(eligibleBinding.getBindingId())).isNull();
                    assertThat(bindingRepo.findById(owedBinding.getBindingId())).isNotNull();
                    assertThat(owedCleanupRefCount(jdbc, "tenant", owedSession)).isEqualTo(1);
                });
            }

            int outputLengthBeforeRollback = output.getAll().length();
            String[] rolledBackArgs = staticBrokerSpringArgs(fresh.url(), false);
            try (var spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                    ManagedAgentServerApplication.class).run(rolledBackArgs)) {
                assertThat(spring.getBeansOfType(RuntimeRetentionJob.class)).isEmpty();
                JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
                var bindingRepo = (JdbcRuntimeBindingRepository) spring.getBean(RuntimeBindingRepository.class);
                var sessionRepo = spring.getBean(RuntimeSessionRepository.class);
                var executionRepo = spring.getBean(ToolExecutionRepository.class);
                var broker = spring.getBean(EmbeddedRuntimeBroker.class);

                assertThat(bindingRepo.findById(eligibleBinding.getBindingId())).isNull();
                assertReleaseConflict(() -> broker.service().releaseOriginal(
                        eligibleSession, "prompt-eligible",
                        eligibleBinding.getBindingId(), eligibleBinding.getGeneration())
                        .toCompletableFuture().join());

                assertThat(bindingRepo.findById(owedBinding.getBindingId())).isNotNull();
                assertThat(broker.service().releaseOriginal(
                        owedSession, "prompt-owed",
                        owedBinding.getBindingId(), owedBinding.getGeneration())
                        .toCompletableFuture().join()).isTrue();
                var confirmedRequest = cleanupCommitRequest(json, owedJournal, owedBinding,
                        "debt-owed", "prompt-owed", "confirmed");
                transactions.executeWithoutResult(ignored -> owedJournal.commit(confirmedRequest));
                owedJournal.committed(confirmedRequest);
                assertThat(owedCleanupRefCount(jdbc, "tenant", owedSession)).isZero();

                Thread.sleep(1500);
                assertThat(output.getAll().substring(outputLengthBeforeRollback))
                        .as("No retention ticks may run after rolling back retention.enabled to false")
                        .doesNotContain("runtime_retention");
                assertThat(bindingRepo.findById(owedBinding.getBindingId()))
                        .as("Disabling retention prevents collection even after cleanup is confirmed")
                        .isNotNull();
                assertThat(jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ?",
                        Integer.class, owedBinding.getBindingId())).isEqualTo(1);

                ExtensionRecordJournal rollbackJournal = transactions.execute(ignored -> new ExtensionRecordJournal(
                        VerificationFixtures.managedSessionStore(directJdbc),
                        "tenant", "workspace", rollbackSession).open());
                assertThat(rollbackJournal).isNotNull();
                RuntimeBindingRecord rollbackBinding = seedReleasedFamily(bindingRepo, sessionRepo, executionRepo,
                        rollbackSession, "prompt-rollback");
                ageBindingFamily(jdbc, rollbackBinding.getBindingId(), Instant.now().minus(Duration.ofDays(45)));
                var injectedFailure = new AtomicBoolean();
                var failingGuard = new JdbcRuntimeRetention.ReferenceGuard() {
                    private final ManagedRuntimeRetentionGuard delegate = new ManagedRuntimeRetentionGuard();

                    @Override
                    public boolean bindingReferenced(Connection connection, RuntimeBindingRecord binding)
                            throws SQLException {
                        boolean referenced = delegate.bindingReferenced(connection, binding);
                        if (binding.getBindingId().equals(rollbackBinding.getBindingId())
                                && !hasAnyRow(connection, "ma_tool_execution", rollbackBinding.getBindingId())
                                && !hasAnyRow(connection, "ma_runtime_session", rollbackBinding.getBindingId())) {
                            injectedFailure.set(true);
                            throw new SQLException("Injected mid-sweep rollback failure");
                        }
                        return referenced;
                    }

                    @Override
                    public boolean executionReferenced(Connection connection, String executionCallId)
                            throws SQLException {
                        return delegate.executionReferenced(connection, executionCallId);
                    }
                };
                DataSource managedDataSource = spring.getBean("managedAgentDataSource", DataSource.class);
                var failingRetention = new JdbcRuntimeRetention(managedDataSource, bindingRepo, failingGuard);
                assertThatThrownBy(() -> failingRetention.sweep(Duration.ofDays(30), 100, null))
                        .hasRootCauseMessage("Injected mid-sweep rollback failure");
                assertThat(injectedFailure.get()).isTrue();
                assertThat(jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_tool_execution WHERE binding_id = ?",
                        Integer.class, rollbackBinding.getBindingId())).isEqualTo(1);
                assertThat(jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ?",
                        Integer.class, rollbackBinding.getBindingId())).isEqualTo(1);
                assertThat(jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_runtime_binding WHERE binding_id = ?",
                        Integer.class, rollbackBinding.getBindingId())).isEqualTo(1);
                var cleanRetention = new JdbcRuntimeRetention(
                        managedDataSource, bindingRepo, new ManagedRuntimeRetentionGuard());
                var swept = cleanRetention.sweep(Duration.ofDays(30), 100, null);
                assertThat(swept.bindingsDeleted()).isGreaterThanOrEqualTo(1);
                assertThat(bindingRepo.findById(rollbackBinding.getBindingId())).isNull();
                assertThat(jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ?",
                        Integer.class, rollbackBinding.getBindingId())).isZero();
                assertThat(jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_tool_execution WHERE binding_id = ?",
                        Integer.class, rollbackBinding.getBindingId())).isZero();
            }
        }
    }

    @Test
    @Timeout(60)
    void cleanupAdmissionConflictIsReturnedOverHttpOnMySql() throws Exception {
        assertCollected();
        var before = journalState();
        var json = new ObjectMapper();
        var request = cleanupRequest("late-http", "prompt", "owed");
        try (var spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class).run(
                "--server.address=127.0.0.1", "--server.port=0",
                "--spring.datasource.url=" + database.url(),
                "--spring.datasource.username=" + System.getProperty("mysql.user"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.harness.enabled=false",
                "--qwen.managed-agent.runtime-broker.enabled=false");
                var client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build()) {
            for (String route : List.of("transactions:commit", "transactions:commit-v2")) {
                var response = client.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:"
                                + spring.getWebServer().getPort()
                                + "/internal/managed-session-store/v1/sessions/harness/" + route))
                        .timeout(Duration.ofSeconds(10))
                        .header("Content-Type", "application/json")
                        .header(TenantContextFilter.HEADER, "tenant")
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, ExtensionRecordJournal.TOKEN)
                        .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(request))).build(),
                        HttpResponse.BodyHandlers.ofString());
                assertThat(response.statusCode()).as(route).isEqualTo(409);
                assertThat(json.readTree(response.body()).path("error").path("code").asText())
                        .as(route).isEqualTo("managed_session_cleanup_conflict");
                assertThat(journalState()).as(route).isEqualTo(before);
                System.out.println("HOSTED_CLEANUP_HTTP_PROBE route=" + route
                        + " status=409 code=managed_session_cleanup_conflict journal_unchanged=true");
            }
        }
    }

    @Override
    @Test
    @Timeout(60)
    void committedCleanupProtectsBindingFromSweepWaitingForPlacement() throws Exception {
        super.committedCleanupProtectsBindingFromSweepWaitingForPlacement();
    }

    @Override
    @Test
    @Timeout(60)
    void owedCleanupPreservesExactReleasedOwnerAcrossSweepAndReopen() {
        super.owedCleanupPreservesExactReleasedOwnerAcrossSweepAndReopen();
    }

    @Override
    @Test
    @Timeout(60)
    void oneConfirmationCannotReleaseAnotherCleanupDebt() {
        super.oneConfirmationCannotReleaseAnotherCleanupDebt();
    }

    @Override
    @Test
    @Timeout(60)
    void rollbackKeepsTheJournalAndItsCleanupProjectionAtomic() {
        super.rollbackKeepsTheJournalAndItsCleanupProjectionAtomic();
    }

    @Override
    @Test
    @Timeout(60)
    void unverifiedHistoricalJournalRetainsItsBindingWithoutRestamping() {
        super.unverifiedHistoricalJournalRetainsItsBindingWithoutRestamping();
    }

    @Override
    @Test
    @Timeout(60)
    void sharedBindingRetainsItsOriginalSessionUntilCleanupConfirmation() {
        super.sharedBindingRetainsItsOriginalSessionUntilCleanupConfirmation();
    }

    @Override
    @Test
    @Timeout(60)
    void cleanupIdentityCannotChangeItsDescriptor() {
        super.cleanupIdentityCannotChangeItsDescriptor();
    }

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    @AfterEach
    void cleanupDatabase() {
        if (database != null) {
            database.close();
        }
    }

    private static void assertMySqlServer(DataSource source) throws SQLException {
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        String version = jdbc.queryForObject("SELECT VERSION()", String.class);
        assertThat(version).doesNotContainIgnoringCase("mariadb");
        try (var connection = source.getConnection()) {
            assertThat(connection.getMetaData().getDatabaseProductName()).isEqualToIgnoringCase("MySQL");
        }
    }

    private static HttpServer startCleanupReplayModel(ObjectMapper json, AtomicReference<Throwable> failure)
            throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> replyModel(exchange, json, failure));
        server.start();
        return server;
    }

    private static void replyModel(HttpExchange exchange, ObjectMapper json, AtomicReference<Throwable> failure)
            throws IOException {
        try {
            JsonNode request = json.readTree(exchange.getRequestBody());
            JsonNode messages = request.path("messages");
            String history = messages.toString();
            int toolResults = 0;
            for (JsonNode message : messages) {
                if ("tool".equals(message.path("role").asText())) {
                    toolResults++;
                }
            }
            boolean secondTurn = history.contains("SECOND_TURN_AFTER_RETENTION");
            var chunk = json.createObjectNode().put("id", "cleanup-replay")
                    .put("object", "chat.completion.chunk").put("created", 0).put("model", "cleanup-fixture");
            var choice = chunk.putArray("choices").addObject().put("index", 0);
            var delta = choice.putObject("delta").put("role", "assistant");
            boolean callTool;
            if (!secondTurn && toolResults == 0) {
                callTool = true;
                delta.putArray("tool_calls").addObject().put("index", 0).put("id", "edit-turn-1")
                        .put("type", "function").putObject("function").put("name", "edit")
                        .put("arguments", json.writeValueAsString(Map.of(
                                "file_path", "proof.txt", "old_string", "before",
                                "new_string", "after", "replace_all", true)));
            } else if (secondTurn && toolResults < 2) {
                callTool = true;
                delta.putArray("tool_calls").addObject().put("index", 0).put("id", "edit-turn-2")
                        .put("type", "function").putObject("function").put("name", "edit")
                        .put("arguments", json.writeValueAsString(Map.of(
                                "file_path", "proof.txt", "old_string", "after",
                                "new_string", "after-turn-2", "replace_all", true)));
            } else {
                callTool = false;
                delta.put("content", secondTurn ? "TURN_TWO_DONE" : "TURN_ONE_DONE");
            }
            choice.putNull("finish_reason");
            String first = "data: " + json.writeValueAsString(chunk) + "\n\n";
            choice.putObject("delta");
            choice.put("finish_reason", callTool ? "tool_calls" : "stop");
            byte[] response = (first + "data: " + json.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n")
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } catch (Exception | AssertionError error) {
            failure.compareAndSet(null, error);
            byte[] bytes = error.toString().getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(500, bytes.length);
            exchange.getResponseBody().write(bytes);
        } finally {
            exchange.close();
        }
    }

    private static Process startHostedHarness(String node, Path cli, Path root, String instanceId, Path decoy,
            URI brokerUri, URI controlUri, String modelUrl, ObjectMapper json) throws Exception {
        Path home = Files.createDirectory(root.resolve("home-" + instanceId));
        Path config = Files.createDirectory(home.resolve(".qwen"));
        Path runtimeDir = Files.createDirectory(root.resolve("runtime-" + instanceId));
        Files.writeString(config.resolve("settings.json"), json.writeValueAsString(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "model", Map.of("name", "cleanup-fixture"),
                "telemetry", Map.of("enabled", false),
                "ui", Map.of("enableFollowupSuggestions", false),
                "modelProviders", Map.of("openai", List.of(Map.of(
                        "id", "cleanup-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
        Path healthFile = runtimeDir.resolve("hosted-harness-health.json");
        Path harnessLog = root.resolve(instanceId + ".log");
        var builder = new ProcessBuilder(node, cli.toString(), "serve", "--profile", "hosted-harness",
                "--http-bridge", "--require-auth", "--no-web", "--workspace", decoy.toString(),
                "--managed-runtime-broker-url", brokerUri.toString(),
                "--managed-runtime-broker-token", HARNESS_TOKEN)
                .directory(decoy.toFile()).redirectErrorStream(true).redirectOutput(harnessLog.toFile());
        var environment = builder.environment();
        String path = environment.get("PATH");
        environment.clear();
        environment.put("PATH", path);
        environment.put("HOME", home.toString());
        environment.put("QWEN_HOME", config.toString());
        environment.put("QWEN_RUNTIME_DIR", runtimeDir.toString());
        environment.put("QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString());
        environment.put("OPENAI_API_KEY", "fake-local-key");
        environment.put("OPENAI_BASE_URL", modelUrl);
        environment.put("QWEN_SERVER_TOKEN", HARNESS_TOKEN);
        environment.put("QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", CAPABILITY_DIGEST);
        environment.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", instanceId);
        environment.put("QWEN_MANAGED_HARNESS_WORK_URL", controlUri.toString());
        environment.put("TMPDIR", root.toString());
        for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH",
                "QWEN_CODE_SYSTEM_DEFAULTS_PATH", "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
            environment.put(name, root.resolve(name + ".json").toString());
        }
        Process harness = builder.start();
        try {
            HostedGateTestSupport.awaitHarnessHealth(harness, healthFile, harnessLog);
        } catch (Throwable error) {
            killProcess(harness);
            throw error;
        }
        return harness;
    }

    private static JsonNode sendJson(HttpClient http, ObjectMapper json, int port, String tenant, String method,
            String path, Object body, String idempotencyKey, int expectedStatus) throws Exception {
        var builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(15))
                .header(TenantContextFilter.HEADER, tenant)
                .header("Content-Type", "application/json")
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(body)));
        if (idempotencyKey != null) {
            builder.header("Idempotency-Key", idempotencyKey);
        }
        var response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body()).isEqualTo(expectedStatus);
        return json.readTree(response.body());
    }

    private static void killProcess(Process process) throws InterruptedException {
        if (process == null) {
            return;
        }
        process.descendants().forEach(ProcessHandle::destroyForcibly);
        process.destroyForcibly();
        assertThat(process.waitFor(10, TimeUnit.SECONDS)).isTrue();
    }

    private static int confirmedCleanupCount(JdbcTemplate jdbc, String tenant, String sessionId, String promptId) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                + " WHERE tenant_id = ? AND session_id = ? AND command_id = ?",
                Integer.class, tenant, sessionId, "hosted-cleanup:" + promptId + ":" + promptId + ":confirmed");
    }

    private static int owedCleanupRefCount(JdbcTemplate jdbc, String tenant, String sessionId) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref"
                + " WHERE tenant_id = ? AND session_id = ? AND owner_kind = 'HOSTED_CLEANUP'",
                Integer.class, tenant, sessionId);
    }

    private static void assertReleaseConflict(org.assertj.core.api.ThrowableAssert.ThrowingCallable action) {
        assertThatThrownBy(action).rootCause().isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
            assertThat(error.getStatusCode()).isEqualTo(409);
            assertThat(error.getCode()).isEqualTo("runtime_session_conflict");
        });
    }

    private static String[] staticBrokerSpringArgs(String jdbcUrl, boolean retentionEnabled) {
        var args = new ArrayList<>(List.of(
                "--server.address=127.0.0.1", "--server.port=0",
                "--spring.datasource.url=" + jdbcUrl,
                "--spring.datasource.username=" + System.getProperty("mysql.user"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.harness.enabled=false",
                "--qwen.managed-agent.harness.capability-digest=" + CAPABILITY_DIGEST,
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + HARNESS_TOKEN,
                "--qwen.managed-agent.runtime-broker.credential-key-id=rollback-key",
                "--qwen.managed-agent.runtime-broker.credential-key=" + CREDENTIAL_KEY,
                "--qwen.managed-agent.runtime-broker.provisioner=static",
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.workspace-id=workspace",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=/workspace",
                "--qwen.managed-agent.runtime-broker.isolation-class=workspace",
                "--qwen.managed-agent.runtime-broker.static-endpoint=http://127.0.0.1:9",
                "--qwen.managed-agent.runtime-broker.static-token=runtime-token",
                "--qwen.managed-agent.runtime-broker.retention.max-age=30d",
                "--qwen.managed-agent.runtime-broker.retention.scan-delay=500ms",
                "--qwen.managed-agent.runtime-broker.retention.batch-size=100"));
        if (retentionEnabled) {
            args.add("--qwen.managed-agent.runtime-broker.retention.enabled=true");
        }
        return args.toArray(String[]::new);
    }

    private static void ageBindingFamily(JdbcTemplate jdbc, String bindingId, Instant agedAt) {
        long millis = agedAt.toEpochMilli();
        assertThat(jdbc.update("UPDATE ma_runtime_binding SET last_active_at = ?,"
                + " operation_lease_until = CASE WHEN operation_lease_until IS NULL THEN NULL ELSE ? END"
                + " WHERE binding_id = ?", millis, millis, bindingId)).isEqualTo(1);
        assertThat(jdbc.update("UPDATE ma_runtime_session SET last_active_at = ? WHERE binding_id = ?",
                millis, bindingId)).isEqualTo(1);
        assertThat(jdbc.update("UPDATE ma_tool_execution SET settled_at = ?,"
                + " dispatch_lease_until = CASE WHEN dispatch_lease_until IS NULL THEN NULL ELSE ? END"
                + " WHERE binding_id = ?", millis, millis, bindingId)).isEqualTo(1);
    }

    private static RuntimeBindingRecord seedReleasedFamily(RuntimeBindingRepository bindingRepo,
            RuntimeSessionRepository sessionRepo, ToolExecutionRepository executionRepo,
            String harnessSessionId, String promptId) {
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", CAPABILITY_DIGEST, "session");
        var created = bindingRepo.findOrCreate(
                new RuntimeProvisionRequest(scope, harnessSessionId, "local-process", "storage"));
        var claim = bindingRepo.claimOperation(created.getBindingId(), "rollback-fixture", Duration.ofSeconds(1));
        var seed = claim.getProvisionSeed();
        var now = Instant.now();
        var ready = bindingRepo.compareAndSet(claim, claim.withAttestation(
                new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                        seed.getToken(), seed.getLeaseId(), seed.getEpoch()),
                new RuntimeResourceHandle("local-process", 1, Map.of("worker", harnessSessionId)),
                now, now));
        var draining = bindingRepo.compareAndSet(ready, ready.withDrainRequested(true, now));
        var receipt = new RuntimeDrainReceipt(draining.getBindingId(), draining.getGeneration(),
                seed.getProvisionRequestId(), draining.getResourceHandle(), now);
        var retired = bindingRepo.compareAndSet(draining, draining.withDrainReceipt(receipt)
                .withState(RuntimeBindingRecord.State.RELEASED, draining.getLease(), now));
        var session = sessionRepo.findOrCreate(new RuntimeSessionRecord(
                new RuntimeSession(harnessSessionId, promptId, "bootstrap", scope),
                retired.getBindingId(), retired.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, now));
        assertThat(sessionRepo.compareAndSet(session, session.withState(RuntimeSessionRecord.State.RELEASED, now)))
                .isNotNull();
        var prepared = executionRepo.findOrCreate(ToolExecutionRecord.prepared(
                "exec-" + harnessSessionId, "key-" + harnessSessionId,
                retired.getBindingId(), retired.getGeneration(), harnessSessionId, promptId,
                promptId, "call-1", "digest",
                Map.of("sessionId", promptId, "promptId", promptId, "callId", "call-1", "argsDigest", "digest")));
        assertThat(executionRepo.settlePrepared(prepared, Map.of("executionStatus", "success"), now)).isNotNull();
        return retired;
    }

    private static ManagedSessionStoreModels.CommitTransactionRequest cleanupCommitRequest(ObjectMapper json,
            ExtensionRecordJournal journal, RuntimeBindingRecord binding, String cleanupId,
            String promptId, String state) {
        var body = json.createObjectNode().put("v", 1).put("promptId", promptId)
                .put("runtimeSessionId", promptId).put("bindingId", binding.getBindingId())
                .put("generation", Long.toString(binding.getGeneration()))
                .put("workspaceGeneration", "1").put("fileHistoryTurnId", promptId);
        body.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace")
                .put("sessionId", binding.getRequest().getIsolationKey());
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        String resource = ExtensionRecordJournal.resourceId(bytes);
        var descriptor = new ManagedSessionStoreModels.CommitResource(resource, "hosted-turn-cleanup", 1,
                bytes.length, ExtensionRecordJournal.sha256(bytes), Base64.getEncoder().encodeToString(bytes));
        var template = journal.request("hostedCleanup", cleanupId + ":" + state + ":" + promptId,
                "{}".getBytes(StandardCharsets.UTF_8), 1000, event -> {
                    event.put("kind", "hosted.cleanup")
                            .put("eventId", "cleanup:" + cleanupId + ":" + state + ":" + promptId);
                    var payload = event.putObject("payload").put("cleanupId", cleanupId).put("state", state);
                    payload.putObject("descriptorRef").put("resourceId", resource).put("kind", "hosted-turn-cleanup")
                            .put("schemaVersion", 1).put("byteLength", bytes.length).put("digest", descriptor.digest());
                }, records -> records, 0);
        var resources = new ArrayList<>(template.resources());
        resources.add(descriptor);
        return new ManagedSessionStoreModels.CommitTransactionRequest(template.workspaceId(), template.writerId(),
                template.writerGeneration(), template.expectedJournalRevision(), template.expectedCommittedSequence(),
                template.transactionId(), template.operation(), template.commandId(), template.contentDigest(),
                template.firstSequence(), template.lastSequence(), template.eventCount(), template.eventsDigest(),
                template.previousCommitDigest(), template.commitDigest(), template.activationEpoch(),
                template.latestCheckpointResourceId(), template.recordCount(), template.recordBytesBase64(),
                template.recordDigest(), resources);
    }

    private static boolean hasAnyRow(Connection connection, String table, String bindingId) throws SQLException {
        try (var statement = connection.prepareStatement("SELECT 1 FROM " + table + " WHERE binding_id = ? LIMIT 1")) {
            statement.setString(1, bindingId);
            try (var rows = statement.executeQuery()) {
                return rows.next();
            }
        }
    }
}
