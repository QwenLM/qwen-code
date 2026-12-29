package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ToolPublicationController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationVerifier;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.support.AbstractBeanDefinition;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

class HostedWorkspaceToolTurnIT {
    @TempDir
    private Path temporary;

    @Test
    @Timeout(360)
    void packagedHarnessUsesSavedWorkspacesThroughRealBrokerWorkerAndSqlStore() throws Exception {
        Process unrelated = new ProcessBuilder(System.getProperty("node.executable"),
                "-e", "setInterval(() => {}, 60_000)").start();
        try {
            runDriver(List.of("alpha", "beta", "shell", "storage-failure", "raw-reply-loss", "cancel"),
                    "workspace-tool-turn");
            assertThat(unrelated.isAlive()).as("Unrelated fixture survives Broker shutdown").isTrue();
        } finally {
            unrelated.destroyForcibly();
            assertThat(unrelated.waitFor(5, TimeUnit.SECONDS)).isTrue();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"local", "o2"})
    @Timeout(360)
    void malformedShellUnicodeIsCorrectableBeforeAcquisition(String capture) throws Exception {
        runDriver(List.of(capture), "shell-unicode");
    }

    @Test
    @Timeout(360)
    void operatorRecoveryReleasesOnlyTheOriginalQuiescentShellOnMySql() throws Exception {
        assertThat(System.getProperty("os.name")).isEqualTo("Linux");
        assertThat(System.getProperty("mysql.url")).startsWith("jdbc:mysql:");
        runDriver(List.of("compound", "detached", "independent"), "operator-recovery");
    }

    @Test
    @Timeout(180)
    void recordsLatencyWithDelayedRuntimeProvisioning() throws Exception {
        runDriver(List.of("no-tool", "tool"), "latency");
    }

    @Test
    @Timeout(180)
    void lostBrokerRepliesNeverReplayEffectsOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6a requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6a requires -Dmysql.user").isNotBlank();
        String selected = System.getProperty("qwen.fg6a.case");
        List<String> cases = List.of("acquire", "prepare", "prepare-twice", "prepare-refused", "start", "status",
                "cancel", "release", "release-before-forward");
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        runDriver(cases, "broker-reply-loss");
    }

    @Test
    @Timeout(180)
    @ExtendWith(OutputCaptureExtension.class)
    void sessionStoreFailuresNeverReplayEffectsOnMySql(CapturedOutput output) throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6b requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6b requires -Dmysql.user").isNotBlank();
        String selected = System.getProperty("qwen.fg6b.case");
        List<String> cases = List.of("arguments", "intent", "await-runtime", "result-message",
                "result-checkpoint", "result-reply", "turn-reply");
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        runDriver(cases, "store-failure");
        for (String fault : cases) {
            if (!fault.endsWith("-reply")) {
                assertThat(output).contains("java.sql.SQLException: FG6B_" + fault);
            }
        }
    }

    @Test
    @Timeout(180)
    void cancellationRequiresPhysicalSettlementOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6d requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6d requires -Dmysql.user").isNotBlank();
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        List<String> cases = List.of("prepared", "running", "status-unavailable", "status-refused", "cancel-reply");
        String selected = System.getProperty("qwen.fg6d.case");
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        runDriver(cases, "cancellation");
    }

    @Test
    @Timeout(180)
    void disconnectedObserversResumeWithoutReplayingTheToolOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6e requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6e requires -Dmysql.user").isNotBlank();
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        runDriver(List.of("sse-gap"), "sse-gap");
    }

    @Test
    @Timeout(180)
    void publicWorkspaceTurnAdmissionResumesDisconnectedObserversOnMySql() throws Exception {
        new HostedPublicWorkspaceSseGapGateSupport(temporary).run();
    }

    @Test
    @Timeout(240)
    @ExtendWith(OutputCaptureExtension.class)
    void shellOutputFailuresNeverReplayEffectsOnMySql(CapturedOutput output) throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6f requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6f requires -Dmysql.user").isNotBlank();
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        List<String> cases = List.of("publisher-kill", "worker-kill", "receipt-failure", "receipt-reply");
        String selected = System.getProperty("qwen.fg6f.case");
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        runDriver(cases, "shell-output");
        if (cases.contains("receipt-failure")) {
            assertThat(output).contains("java.sql.SQLException: FG6F_receipt-failure");
        }
    }

    @Test
    @Timeout(180)
    void providerRetriesKeepContractsAndCloseAdmissionOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6f provider requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6f provider requires -Dmysql.user").isNotBlank();
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        List<String> cases = List.of("start-retry", "raw-contract", "release-reply");
        String selected = System.getProperty("qwen.fg6f.provider.case");
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        runDriver(cases, "provider-control");
    }

    @Test
    @Timeout(300)
    @EnabledIfSystemProperty(named = "qwen.provider.media.bundle-ready", matches = "true")
    void providerMediaReachesModelAndSurvivesReplyLossAndBrokerRestartOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("M4 requires real MySQL").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("M4 requires -Dmysql.user").isNotBlank();
        runDriver(List.of("png", "jpeg", "webp", "gif", "native-pdf", "pdf-text", "pdf-render",
                "image-disabled", "image-missing", "pdf-too-large", "lost-start", "lost-execute"), "provider-media");
    }

    private static void registerUnicodePublication(GenericApplicationContext context) {
        var objects = new ConcurrentHashMap<String, byte[]>();
        context.registerBean("unicodeObjects", ToolPublicationObjectStore.class, () -> new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                byte[] previous = objects.putIfAbsent(key, bytes.clone());
                if (previous != null && !java.util.Arrays.equals(previous, bytes)) {
                    throw new IllegalStateException("Immutable fixture object changed");
                }
            }
            @Override
            public InputStream open(String key) {
                byte[] bytes = objects.get(key);
                if (bytes == null) {
                    throw new IllegalStateException("Missing fixture object");
                }
                return new ByteArrayInputStream(bytes);
            }
            @Override
            public void validateConfiguration() {}
        });
        context.registerBean("unicodeGrants", ToolPublicationStore.class, () -> new ToolPublicationStore(
                context.getBean("managedJdbcTemplate", JdbcTemplate.class), context.getBean(PlatformTransactionManager.class),
                context.getBean(JdbcManagedSessionStore.class), context.getBean(ToolExecutionRepository.class),
                context.getBean(RuntimeBindingRepository.class),
                new ToolPublicationStore.Capacity(1024 * 1024, 16 * 1024 * 1024, 64 * 1024 * 1024, 4)));
        context.registerBean("unicodeData", ToolPublicationDataStore.class, () -> new ToolPublicationDataStore(
                context.getBean("managedJdbcTemplate", JdbcTemplate.class), context.getBean(PlatformTransactionManager.class),
                context.getBean(ToolPublicationStore.class), context.getBean(JdbcManagedSessionStore.class),
                context.getBean(ToolPublicationObjectStore.class), Duration.ofSeconds(30), Duration.ofSeconds(5),
                new ToolPublicationDataStore.VerificationBudget(1024 * 1024, Duration.ofMinutes(25))));
        context.registerBean("managedToolVerificationScheduler", ThreadPoolTaskScheduler.class, () -> {
            var scheduler = new ThreadPoolTaskScheduler();
            scheduler.setPoolSize(1);
            scheduler.setThreadNamePrefix("unicode-tool-verification-");
            return scheduler;
        }, definition -> ((AbstractBeanDefinition) definition).setDefaultCandidate(false));
        context.registerBean("unicodeVerifier", ToolPublicationVerifier.class,
                () -> new ToolPublicationVerifier(context.getBean(ToolPublicationDataStore.class), 2),
                definition -> definition.setDestroyMethodName("close"));
        context.registerBean("unicodePublicationController", ToolPublicationController.class, () -> {
            var properties = context.getBean(ManagedAgentProperties.class);
            properties.getToolPublication().setEntryConcurrency(4);
            return new ToolPublicationController(context.getBean(ToolPublicationStore.class),
                    context.getBean(ToolPublicationDataStore.class),
                    new ToolPublicationAdmissionStore(context.getBean("managedJdbcTemplate", JdbcTemplate.class),
                            context.getBean(PlatformTransactionManager.class), context.getBean(JdbcManagedSessionStore.class),
                            context.getBean(ToolPublicationDataStore.class)), properties);
        });
    }

    static void holdExecutionResults(EmbeddedRuntimeBroker broker, String harnessSessionId,
            CompletableFuture<Void> gate) {
        Object service = ReflectionTestUtils.getField(broker, "service");
        Object dispatcher = ReflectionTestUtils.getField(service, "executionDispatcher");
        RuntimeTransport transport = (RuntimeTransport) ReflectionTestUtils.getField(dispatcher, "transport");
        RuntimeTransport gated = (RuntimeTransport) Proxy.newProxyInstance(RuntimeTransport.class.getClassLoader(),
                new Class<?>[] {RuntimeTransport.class}, (proxy, method, args) -> {
                    Object result = method.invoke(transport, args);
                    if (method.getName().equals("execute")
                            && ((RuntimeSession) args[1]).getHarnessSessionId().equals(harnessSessionId)) {
                        return ((CompletionStage<?>) result).thenCombine(gate, (value, ignored) -> value);
                    }
                    return result;
                });
        ReflectionTestUtils.setField(dispatcher, "transport", gated);
    }

    private void runDriver(List<String> cases, String driverName) throws Exception {
        boolean latency = driverName.equals("latency");
        boolean unicode = driverName.equals("shell-unicode");
        boolean operatorRecovery = driverName.equals("operator-recovery");
        boolean faults = !driverName.equals("workspace-tool-turn") && !latency && !unicode && !operatorRecovery;
        boolean storeFaults = driverName.equals("store-failure");
        boolean cancellations = driverName.equals("cancellation");
        boolean sseGaps = driverName.equals("sse-gap");
        boolean shellOutput = driverName.equals("shell-output");
        boolean providerControl = driverName.equals("provider-control");
        boolean providerMedia = driverName.equals("provider-media");
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).isRegularFile();
        String node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with an absolute Node.js 22+ path").isNotBlank();
        temporary = temporary.toRealPath();
        Files.createDirectory(temporary.resolve("runtime"));
        if (operatorRecovery) {
            Files.setPosixFilePermissions(temporary.resolve("runtime"),
                    PosixFilePermissions.fromString("rwx------"));
        }
        Path fallbackWorkspace = operatorRecovery
                ? Files.createDirectory(temporary.resolve("legacy-workspace")) : temporary;
        Path root = cli.getParent().getParent();
        Path worker = cli;
        int runtimeProvisioningDelayMs = 15_000;
        if (latency || cancellations || sseGaps) {
            worker = temporary.resolve("fixture-worker.mjs");
            ObjectMapper mapper = new ObjectMapper();
            String setup = latency ? "await new Promise(resolve => setTimeout(resolve, "
                    + runtimeProvisioningDelayMs + "));\n" : "await import("
                    + mapper.writeValueAsString(root.resolve("integration-tests/helpers/hosted-file-read-gate.mjs")
                            .toUri().toString()) + ");\n";
            Files.writeString(worker, setup + "process.argv[1] = "
                    + mapper.writeValueAsString(cli.toString()) + ";\nawait import("
                    + mapper.writeValueAsString(cli.toUri().toString()) + ");\n");
        }
        String tenant = UUID.randomUUID().toString();
        List<Path> workspaces = new ArrayList<>();
        for (String name : cases) {
            workspaces.add(Files.createDirectory(temporary.resolve(name)));
        }
        boolean mysql = System.getProperty("mysql.url") != null;
        var arguments = new ArrayList<>(List.of(
                "--server.address=127.0.0.1", "--server.port=0",
                "--spring.datasource.url=" + System.getProperty("mysql.url",
                        "jdbc:h2:mem:hosted-tools;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE"),
                "--spring.datasource.driver-class-name=" + (mysql ? "com.mysql.cj.jdbc.Driver" : "org.h2.Driver"),
                "--spring.datasource.username=" + System.getProperty("mysql.user", "sa"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.harness.enabled=false",
                "--qwen.managed-agent.harness.capability-digest=sha256:" + "a".repeat(64),
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=hosted-tools-broker-token",
                "--qwen.managed-agent.runtime-broker.durable-local-process=" + operatorRecovery,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + fallbackWorkspace,
                "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("runtime"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=test",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + worker));
        if (operatorRecovery) {
            arguments.add("--qwen.managed-agent.runtime-broker.previous-credential-keys["
                    + HostedOperatorRecoveryProbe.RECOVERY_KEY_ID + "]=" + HostedOperatorRecoveryProbe.RECOVERY_KEY);
        }
        for (int index = 0; index < workspaces.size(); index++) {
            String prefix = "--qwen.managed-agent.runtime-broker.workspace-mounts[" + index + "].";
            arguments.add(prefix + "tenant-id=" + tenant);
            arguments.add(prefix + "storage-id=storage-" + index);
            arguments.add(prefix + "root=" + workspaces.get(index));
            Files.createDirectory(workspaces.get(index).resolve("child"));
            // Give initialized roots an unambiguous birth time without a timing-dependent sleep.
            Files.setLastModifiedTime(workspaces.get(index), FileTime.fromMillis(1));
        }
        boolean verifiedRecovery = List.of("Linux", "Mac OS X").contains(System.getProperty("os.name"));
        arguments.add("--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=" + verifiedRecovery);
        var application = new SpringApplicationBuilder(ManagedAgentServerApplication.class);
        if (unicode) {
            application.initializers(context -> registerUnicodePublication((GenericApplicationContext) context));
        }
        if (sseGaps) {
            // Keep SQL polling outside the 10s receive window to require live hub delivery.
            arguments.add("--qwen.managed-agent.events.poll-interval=60s");
            arguments.add("--qwen.managed-agent.events.heartbeat-interval=60s");
            application.initializers(context -> context.getBeanFactory().registerSingleton(
                    "fg6eAuthentication", HostedGateTestSupport.authentication(tenant, "fg6e-fixture")));
        }
        try (var spring = (ServletWebServerApplicationContext) application.run(arguments.toArray(String[]::new))) {
            JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
            if (unicode) {
                spring.getBean(ManagedAgentProperties.class).getToolPublication()
                        .setServiceBaseUrl("http://127.0.0.1:" + spring.getWebServer().getPort());
            }
            if (faults) {
                var metadata = jdbc.queryForMap("SELECT VERSION() AS version, @@version_comment AS engine");
                System.out.println((providerMedia ? "M4_DATABASE " : shellOutput || providerControl ? "FG6F_DATABASE " : sseGaps ? "FG6E_DATABASE " : cancellations ? "FG6D_DATABASE " : storeFaults ? "FG6B_DATABASE " : "FG6A_DATABASE ") + metadata);
                try (var connection = jdbc.getDataSource().getConnection()) {
                    String product = connection.getMetaData().getDatabaseProductName();
                    if (providerMedia) {
                        assertThat(product).isEqualToIgnoringCase("MySQL");
                    } else {
                        assertThat(product).containsAnyOf("MySQL", "MariaDB");
                    }
                }
            }
            ManagedAgentStore store = spring.getBean(ManagedAgentStore.class);
            var sessions = new ArrayList<Map<String, Object>>();
            for (int index = 0; index < workspaces.size(); index++) {
                String workspaceId = "workspace-" + index;
                jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, ?,"
                        + " 'Workspace', ?, ?, 'ACTIVE')", tenant, workspaceId, "storage-" + index,
                        WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
                jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')", tenant, workspaceId, "actor".getBytes(StandardCharsets.UTF_8));
                var created = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor")
                        .idempotencyKey("create-" + index)
                        .requestDigest("sha256:" + "a".repeat(64))
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection(workspaceId, "child"))
                        .build());
                String profile = operatorRecovery ? (index < 2 ? "hosted-workspace-shell/1" : "hosted-workspace-files/1")
                        : !unicode && !shellOutput && (faults || index < 2) ? "hosted-workspace-files/1" : "hosted-workspace-shell/1";
                String secondary = operatorRecovery ? store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor")
                        .idempotencyKey("secondary-" + index)
                        .requestDigest("sha256:" + "a".repeat(64))
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection(workspaceId, "child"))
                        .build()).sessionId() : "";
                sessions.add(Map.of("sessionId", created.sessionId(), "workspaceId", workspaceId,
                        "toolProfile", profile, "secondarySessionId", secondary,
                        "directory", workspaces.get(index).resolve("child").toString(), "fault", cases.get(index)));
                if (faults) {
                    Files.writeString(workspaces.get(index).resolve("child/proof.txt"), "x");
                }
            }
            if (verifiedRecovery) {
                var guard = spring.getBean(WorkspaceStorageGuard.class);
                for (int index = 0; index < workspaces.size(); index++) {
                    guard.register(tenant, "storage-" + index, UUID.randomUUID().toString());
                }
            }
            System.out.println("W1_PHYSICAL_GUARD=" + verifiedRecovery);
            String secondarySessionId = faults || latency ? "" : store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor")
                    .idempotencyKey("create-secondary")
                    .requestDigest("sha256:" + "a".repeat(64))
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection(sessions.getFirst().get("workspaceId").toString(), "child"))
                    .build()).sessionId();
            Path config = temporary.resolve("driver.json");
            Path resultFile = temporary.resolve("shell-output.json");
            EmbeddedRuntimeBroker broker = spring.getBean(EmbeddedRuntimeBroker.class);
            CompletableFuture<Void> statusGate = new CompletableFuture<>();
            HttpServer gateServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            gateServer.createContext("/release", exchange -> {
                statusGate.complete(null);
                exchange.sendResponseHeaders(204, -1);
                exchange.close();
            });
            if (faults && cases.contains("status")) {
                String statusSession = sessions.get(cases.indexOf("status")).get("sessionId").toString();
                holdExecutionResults(broker, statusSession, statusGate);
            }
            HostedCancellationProbe cancellationProbe = cancellations
                    ? new HostedCancellationProbe(jdbc, tenant, sessions, broker, gateServer) : null;
            HostedSseGapProbe sseProbe = sseGaps ? new HostedSseGapProbe(jdbc, tenant, sessions.getFirst(), broker,
                    store, spring.getBean(HarnessEventProjector.class), gateServer) : null;
            HostedShellOutputProbe shellProbe = shellOutput
                    ? new HostedShellOutputProbe(jdbc, tenant, sessions, broker, gateServer) : null;
            HostedProviderControlProbe providerProbe = providerControl
                    ? new HostedProviderControlProbe(jdbc, tenant, sessions, broker, gateServer) : null;
            HostedProviderMediaProbe mediaProbe = providerMedia
                    ? new HostedProviderMediaProbe(jdbc, tenant, sessions, broker, gateServer,
                            () -> {
                                spring.close();
                                return (ServletWebServerApplicationContext) application.run(
                                        arguments.toArray(String[]::new));
                            }) : null;
            HostedWorkspaceColdLoadProbe coldLoadProbe = new HostedWorkspaceColdLoadProbe(jdbc, tenant, sessions,
                    "http://127.0.0.1:" + spring.getWebServer().getPort(), gateServer);
            HostedOperatorRecoveryProbe operatorProbe = operatorRecovery
                    ? new HostedOperatorRecoveryProbe(spring, sessions, temporary.resolve("runtime"), gateServer) : null;
            gateServer.start();
            List<String> triggers = new ArrayList<>();
            try (shellProbe; providerProbe; mediaProbe; coldLoadProbe; operatorProbe) {
                if (storeFaults || shellOutput) {
                    for (Map<String, Object> session : sessions) {
                        if (shellOutput ? session.get("fault").equals("receipt-failure")
                                : !session.get("fault").toString().endsWith("-reply")) {
                            String trigger = (shellOutput ? "fg6f_" : "fg6b_") + UUID.randomUUID().toString().replace("-", "");
                            triggers.add(trigger);
                            createStoreFaultTrigger(jdbc, tenant, session, trigger);
                        }
                    }
                }
                String database;
                try (var connection = jdbc.getDataSource().getConnection()) {
                    database = connection.getMetaData().getDatabaseProductName() + " "
                            + connection.getMetaData().getDatabaseProductVersion();
                }
                new ObjectMapper().writeValue(config.toFile(), Map.of("tenantId", tenant, "sessions", sessions,
                        "database", database, "runtimeProvisioningDelayMs", runtimeProvisioningDelayMs,
                        "secondarySessionId", secondarySessionId,
                        "resultFile", resultFile.toString(),
                        "storeUrl", "http://127.0.0.1:" + spring.getWebServer().getPort(),
                        "brokerUrl", "http://127.0.0.1:" + spring.getWebServer().getPort(),
                        "coldLoadUrl", "http://127.0.0.1:" + gateServer.getAddress().getPort() + "/cold-load",
                        "statusGateUrl", "http://127.0.0.1:" + gateServer.getAddress().getPort() + "/release"));
                Path log = temporary.resolve("driver.log");
                Process driver = new ProcessBuilder(node, "--import", "tsx",
                        "integration-tests/helpers/hosted-" + driverName + "-driver.ts", config.toString())
                        .directory(root.toFile()).redirectErrorStream(true).redirectOutput(log.toFile()).start();
                try {
                    long driverTimeout = providerMedia ? 240 : faults || latency ? 130 : 270;
                    if (shellOutput) {
                        // Each receipt outage consumes the authority's 30-second settlement budget.
                        driverTimeout += 30 * cases.stream().filter(fault -> fault.startsWith("receipt-")).count();
                    }
                    assertThat(driver.waitFor(driverTimeout, TimeUnit.SECONDS)).as("Driver timeout: %s", Files.readString(log)).isTrue();
                    assertThat(driver.exitValue()).as("Driver output: %s", Files.readString(log)).isZero();
                    System.out.println(Files.readString(log));
                    assertThat(Files.readString(log)).contains(unicode ? "HOSTED_SHELL_UNICODE_OK: " + String.join(",", cases)
                            : operatorRecovery ? "HOSTED_OPERATOR_RECOVERY_OK" : latency ? "HOSTED_LATENCY_OK"
                            : providerMedia ? "HOSTED_PROVIDER_MEDIA_OK"
                            : providerControl ? "HOSTED_PROVIDER_FAULTS_OK"
                            : shellOutput ? "HOSTED_SHELL_OUTPUT_FAULTS_OK"
                            : sseGaps ? "HOSTED_SSE_GAP_OK"
                            : cancellations ? "HOSTED_CANCELLATION_OK"
                            : storeFaults ? "HOSTED_STORE_FAILURES_OK"
                            : faults ? "HOSTED_REPLY_LOSS_OK" : "HOSTED_WORKSPACE_TOOLS_OK");
                    JsonNode reports = faults ? new ObjectMapper().readTree(
                            Files.readString(temporary.resolve("driver.json.results"))) : null;
                    if (faults && cases.contains("status")) {
                        assertThat(statusGate.isDone()).isTrue();
                    }
                    for (int index = 0; index < workspaces.size(); index++) {
                        Path workspace = workspaces.get(index);
                        if (operatorRecovery) {
                            continue;
                        }
                        if (providerMedia) {
                            mediaProbe.assertReport(sessions.get(index), reports.get(index));
                        } else if (unicode) {
                            assertThat(workspace.resolve("child/invalid.txt")).doesNotExist();
                            assertThat(workspace.resolve("child/sibling.txt")).doesNotExist();
                            assertThat(Files.readString(workspace.resolve("child/unicode-ok.txt")))
                                    .isEqualTo("中文😀é\\ud800");
                            assertThat(Files.readString(workspace.resolve("child/unicode-secondary-ok.txt")))
                                    .isEqualTo("中文😀é\\ud800");
                            for (String sessionId : List.of(sessions.get(index).get("sessionId").toString(), secondarySessionId)) {
                                var publications = jdbc.queryForList("SELECT state, producer_phase,"
                                        + " CASE WHEN is_accepted_complete THEN 1 ELSE 0 END AS complete"
                                        + " FROM ma_output_capture WHERE tenant_id = ? AND session_id = ?", tenant, sessionId);
                                if (cases.contains("o2")) {
                                    assertThat(publications).hasSize(1);
                                    var publication = publications.getFirst();
                                    assertThat(publication.get("state")).isIn("OPEN", "FENCED");
                                    assertThat(publication.get("producer_phase")).isEqualTo("REFERENCED");
                                    assertThat(((Number) publication.get("complete")).intValue()).isEqualTo(1);
                                } else {
                                    assertThat(publications).isEmpty();
                                }
                                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                                        + " WHERE harness_session_id = ?", Integer.class, sessionId)).isEqualTo(1);
                                var execution = jdbc.queryForMap("SELECT dispatch_generation, execution_state, execution_status"
                                        + " FROM ma_tool_execution WHERE harness_session_id = ?", sessionId);
                                assertThat(((Number) execution.get("dispatch_generation")).longValue()).isEqualTo(1);
                                assertThat(execution.get("execution_state")).isEqualTo("SETTLED");
                                assertThat(execution.get("execution_status")).isEqualTo("success");
                            }
                        } else if (providerControl) {
                            providerProbe.assertReport(sessions.get(index), reports.get(index));
                        } else if (latency) {
                            boolean tool = cases.get(index).equals("tool");
                            if (tool) {
                                assertThat(Files.readString(workspace.resolve("child/proof.txt"))).isEqualTo("latency-proof");
                            } else {
                                assertThat(workspace.resolve("child/proof.txt")).doesNotExist();
                            }
                            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                                    + " WHERE harness_session_id = ?", Integer.class, sessions.get(index).get("sessionId")))
                                    .isEqualTo(tool ? 1 : 0);
                            if (tool) {
                                var execution = jdbc.queryForMap("SELECT dispatch_generation, execution_status"
                                        + " FROM ma_tool_execution WHERE harness_session_id = ?", sessions.get(index).get("sessionId"));
                                assertThat(((Number) execution.get("dispatch_generation")).longValue()).isEqualTo(1);
                                assertThat(execution.get("execution_status")).isEqualTo("success");
                            }
                            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                                    + " WHERE tenant_id = ? AND session_id = ? AND operation = 'settleTurn'",
                                    Integer.class, tenant, sessions.get(index).get("sessionId"))).isEqualTo(1);
                        } else if (shellOutput) {
                            shellProbe.assertReport(sessions.get(index), reports.get(index));
                        } else if (sseGaps) {
                            sseProbe.assertReport(reports.get(index));
                        } else if (cancellations) {
                            cancellationProbe.assertReport(sessions.get(index), reports.get(index));
                        } else if (faults) {
                            assertFaultLedger(jdbc, tenant, sessions.get(index), index, reports.get(index), storeFaults);
                        } else if (index < 2) {
                            assertThat(Files.readString(workspace.resolve("child/proof.txt"))).isEqualTo("after");
                        } else if (index == 2) {
                            assertThat(Files.readString(workspace.resolve("child/shell-reloaded.txt"))).isEqualTo("xx");
                            assertThat(workspace.resolve("shell-reloaded.txt")).doesNotExist();
                            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                                    + " WHERE harness_session_id = ?", Integer.class, sessions.get(index).get("sessionId")))
                                    .isEqualTo(3);
                        }
                        assertThat(workspace.resolve("proof.txt")).doesNotExist();
                    }
                } finally {
                    driver.descendants().forEach(process -> process.destroyForcibly());
                    if (driver.isAlive()) {
                        driver.destroyForcibly();
                    }
                }
                if (!faults && !latency && !unicode && !operatorRecovery) {
                    Object service = ReflectionTestUtils.getField(broker, "service");
                    Object provisioner = ReflectionTestUtils.getField(service, "provisioner");
                    Object local = ReflectionTestUtils.getField(provisioner, "delegate");
                    var runtimes = new ArrayList<Object>(
                            ((Map<?, ?>) ReflectionTestUtils.getField(local, "owned")).values());
                    runtimes.addAll((Set<?>) ReflectionTestUtils.getField(local, "starting"));
                    var producers = new HashSet<ProcessHandle>();
                    // Other Hosted fixtures can retain workers in the same JVM.
                    for (Object value : runtimes) {
                        Process process = (Process) ReflectionTestUtils.getField(value, "process");
                        producers.add(process.toHandle());
                        producers.addAll(process.descendants().toList());
                    }
                    assertThat(producers).as("Runtime producers before Broker shutdown").isNotEmpty();
                    broker.close();
                    for (ProcessHandle producer : producers) {
                        HostedProcessLiveness.awaitStopped(producer, Duration.ofSeconds(10), "Producer before retained read");
                    }
                    System.out.println("HOSTED_SHELL_PRODUCERS_EXITED: " + producers.size());
                    Path readerLog = temporary.resolve("reader.log");
                    Process reader = new ProcessBuilder(node, "--import", "tsx",
                            "integration-tests/helpers/hosted-shell-result-reader.ts", resultFile.toString())
                            .directory(root.toFile()).redirectErrorStream(true).redirectOutput(readerLog.toFile()).start();
                    try {
                        assertThat(reader.waitFor(60, TimeUnit.SECONDS)).as("Reader timeout: %s", Files.readString(readerLog)).isTrue();
                        assertThat(reader.exitValue()).as("Reader output: %s", Files.readString(readerLog)).isZero();
                        assertThat(Files.readString(readerLog)).contains("HOSTED_SHELL_RETAINED_OUTPUT_OK");
                    } finally {
                        if (reader.isAlive()) {
                            reader.destroyForcibly();
                        }
                    }
                }
            } finally {
                statusGate.complete(null);
                gateServer.stop(0);
                if (cancellationProbe != null) {
                    cancellationProbe.close();
                }
                // Interrupt parked streams before Spring closes the executor and waits out the 60s poll.
                if (sseGaps) {
                    spring.getBean(ExecutorService.class).shutdownNow();
                }
                if (sseProbe != null) {
                    sseProbe.close();
                }
                RuntimeException cleanupFailure = null;
                for (String trigger : triggers) {
                    try {
                        jdbc.execute("DROP TRIGGER IF EXISTS " + trigger);
                    } catch (RuntimeException cause) {
                        if (cleanupFailure == null) {
                            cleanupFailure = cause;
                        } else {
                            cleanupFailure.addSuppressed(cause);
                        }
                    }
                }
                if (cleanupFailure != null) {
                    throw cleanupFailure;
                }
            }
        }
    }

    private void assertFaultLedger(JdbcTemplate jdbc, String tenant, Map<String, Object> session, int index,
            JsonNode report, boolean storeFaults) throws Exception {
        String fault = session.get("fault").toString();
        boolean started = storeFaults ? fault.startsWith("result-") || fault.equals("turn-reply")
                : !List.of("acquire", "prepare-refused", "cancel").contains(fault);
        assertThat(Files.readString(Path.of(session.get("directory").toString()).resolve("proof.txt")))
                .as(fault + " physical effect").isEqualTo(started ? "xx" : "x");
        List<Map<String, Object>> executions = jdbc.queryForList("SELECT execution_call_id, idempotency_key,"
                + " binding_id, runtime_generation, runtime_session_id, dispatch_generation, execution_state, execution_status"
                + " FROM ma_tool_execution WHERE harness_session_id = ?", session.get("sessionId"));
        assertThat(executions).as(fault + " reservations").hasSize(List.of("acquire", "arguments").contains(fault) ? 0 : 1);
        for (Map<String, Object> execution : executions) {
            assertThat(execution.get("execution_call_id")).isEqualTo(report.path("executionCallId").asText());
            assertThat(execution.get("idempotency_key")).isEqualTo(report.path("idempotencyKey").asText());
            assertThat(execution.get("runtime_session_id")).isEqualTo(report.path("promptId").asText());
            assertThat(((Number) execution.get("dispatch_generation")).longValue()).isEqualTo(started ? 1 : 0);
            assertThat(execution.get("execution_state")).isEqualTo(fault.equals("prepare-refused") ? "PREPARED" : "SETTLED");
            if (started) {
                assertThat(execution.get("execution_status")).isEqualTo("success");
            }
        }
        String storageId = "storage-" + index;
        String physical = jdbc.queryForObject("SELECT physical_id FROM ma_storage"
                + " WHERE tenant_id = ? AND storage_id = ?", String.class,
                tenant, storageId);
        assertThat(physical).isNotBlank();
        Map<String, Object> member = jdbc.queryForMap("SELECT binding_id, runtime_generation, runtime_session_id,"
                + " session_state, execution_storage_id, is_rewind_pending FROM ma_runtime_session"
                + " WHERE tenant_id = ? AND harness_session_id = ? AND runtime_session_id = ?",
                tenant, session.get("sessionId"), report.path("promptId").asText());
        boolean released = storeFaults ? fault.endsWith("-reply")
                : !List.of("acquire", "prepare-refused").contains(fault);
        // #13800: a turn that recovery-blocks no longer parks its mount
        // forever — its handback clears membership once nothing is
        // unproven (every execution SETTLED, no control in flight) and the
        // Runtime Session stays READY for the fleet. The one family whose
        // work genuinely never settles here — the PREPARED prepare-refused
        // execution — retains its original membership until its outcome
        // is known. A settled turn's owed release is paid by the detach's
        // terminal drain (#16484), so release-before-forward ends RELEASED
        // like release; only the never-settled turns above stay READY.
        boolean retained = !storeFaults && fault.equals("prepare-refused");
        assertThat(member.get("execution_storage_id")).as(fault + " execution membership")
                .isEqualTo(retained ? physical : null);
        assertThat(member.get("is_rewind_pending")).isEqualTo(false);
        if (retained) {
            assertThat(member.get("binding_id")).isEqualTo(executions.getFirst().get("binding_id"));
            assertThat(member.get("runtime_generation")).isEqualTo(executions.getFirst().get("runtime_generation"));
        }
        assertThat(member.get("session_state")).as(fault + " owner state").isEqualTo(released ? "RELEASED" : "READY");
        if (storeFaults) {
            assertStoreJournal(jdbc, tenant, session, report);
        }
    }

    private void createStoreFaultTrigger(JdbcTemplate jdbc, String tenant, Map<String, Object> session,
            String trigger) {
        String fault = session.get("fault").toString();
        String table = fault.equals("arguments") ? "ma_resource" : "ma_session_journal_tx";
        String condition = switch (fault) {
            case "arguments" -> "NEW.kind = 'managed-tool-input'";
            case "receipt-failure" -> "NEW.operation = 'recordToolResult'"
                    + " AND LOCATE('\"kind\":\"tool.receipt\"', CONVERT(NEW.record_bytes USING utf8mb4)) > 0";
            case "intent" -> "NEW.operation = 'toolIntent'";
            case "result-message" -> "NEW.operation = 'commitMessage'"
                    + " AND LOCATE('\"role\":\"tool_result\"', CONVERT(NEW.record_bytes USING utf8mb4)) > 0";
            case "await-runtime", "result-checkpoint" -> "NEW.operation = 'commitCheckpoint' AND EXISTS (SELECT 1"
                    + " FROM ma_resource r WHERE r.tenant_id = NEW.tenant_id"
                    + " AND r.session_id = NEW.session_id AND r.resource_id = NEW.latest_checkpoint_resource_id"
                    + " AND r.kind = 'managed-checkpoint' AND JSON_UNQUOTE(JSON_EXTRACT("
                    + "CONVERT(r.inline_bytes USING utf8mb4), '$.continuation.phase')) = '"
                    + (fault.equals("await-runtime") ? "await_runtime" : "results_ready") + "')";
            default -> throw new IllegalArgumentException(fault);
        };
        assertThat(tenant).matches("[0-9a-f-]{36}");
        assertThat(session.get("sessionId").toString()).matches("[0-9a-f-]{36}");
        jdbc.execute("CREATE TRIGGER " + trigger + " BEFORE INSERT ON " + table + " FOR EACH ROW BEGIN IF"
                + " NEW.tenant_id = '" + tenant + "' AND NEW.session_id = '" + session.get("sessionId")
                + "' AND (" + condition + ") THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '"
                + (fault.equals("receipt-failure") ? "FG6F_" : "FG6B_") + fault + "'; END IF; END");
    }

    private void assertStoreJournal(JdbcTemplate jdbc, String tenant, Map<String, Object> session,
            JsonNode report) throws Exception {
        String sessionId = session.get("sessionId").toString();
        String fault = session.get("fault").toString();
        boolean applied = fault.endsWith("-reply");
        JsonNode target = report.path("target");
        JsonNode receipt = report.path("receipt");
        assertThat(report.path("fault").asText()).isEqualTo(fault);
        assertThat(target.path("workspaceId").asText()).isEqualTo(session.get("workspaceId"));
        assertThat(target.path("resources").isArray()).isTrue();
        List<Map<String, Object>> committed = jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION_JOURNAL_TX.columns() + " FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ? AND operation = ? AND command_id = ?",
                tenant, sessionId, target.path("operation").asText(), target.path("commandId").asText());
        assertThat(committed).as(fault + " target commit").hasSize(applied ? 1 : 0);
        assertThat(receipt.isMissingNode()).isEqualTo(!applied);
        if (applied) {
            Map<String, Object> transaction = committed.getFirst();
            assertThat(transaction.get("transaction_id")).isEqualTo(target.path("transactionId").asText());
            assertThat(transaction.get("content_digest")).isEqualTo(target.path("contentDigest").asText());
            assertThat(transaction.get("record_digest")).isEqualTo(target.path("recordDigest").asText());
            assertThat(transaction.get("commit_digest")).isEqualTo(target.path("commitDigest").asText());
            assertThat((byte[]) transaction.get("record_bytes"))
                    .isEqualTo(Base64.getDecoder().decode(target.path("recordBytesBase64").asText()));
            assertThat(((Number) transaction.get("journal_revision")).longValue())
                    .isEqualTo(target.path("expectedJournalRevision").asLong() + 1)
                    .isEqualTo(receipt.path("journalRevision").asLong());
            assertThat(receipt.path("transactionId")).isEqualTo(target.path("transactionId"));
            assertThat(receipt.path("commandId")).isEqualTo(target.path("commandId"));
            assertThat(receipt.path("operation")).isEqualTo(target.path("operation"));
            assertThat(receipt.path("commitDigest")).isEqualTo(target.path("commitDigest"));
            assertThat(((Number) transaction.get("first_sequence")).longValue())
                    .isEqualTo(target.path("firstSequence").asLong()).isEqualTo(receipt.path("firstSequence").asLong());
            assertThat(((Number) transaction.get("last_sequence")).longValue())
                    .isEqualTo(target.path("lastSequence").asLong()).isEqualTo(receipt.path("committedSequence").asLong());
        }
        for (JsonNode resource : target.path("resources")) {
            // Led by the indexed session scope key, as in HostedGateTestSupport:
            // the raw tenant+session form scans the lane's accumulated ma_resource rows.
            List<Map<String, Object>> stored = jdbc.queryForList("SELECT " + ManagedSchemaProjection.RESOURCE.columns() + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND tenant_id = ? AND session_id = ?",
                    tenant, sessionId, resource.path("resourceId").asText(), tenant, sessionId);
            if (!applied) {
                if (resource.has("bytesBase64")) {
                    assertThat(stored).as(fault + " rolled-back resource").isEmpty();
                }
                continue;
            }
            assertThat(stored).hasSize(1);
            Map<String, Object> row = stored.getFirst();
            assertThat(row.get("kind")).isEqualTo(resource.path("kind").asText());
            assertThat(row.get("sha256")).isEqualTo(resource.path("digest").asText());
            assertThat(((Number) row.get("schema_version")).intValue()).isEqualTo(resource.path("schemaVersion").asInt());
            byte[] bytes = (byte[]) row.get("inline_bytes");
            assertThat(bytes.length).isEqualTo(resource.path("byteLength").asInt());
            assertThat(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)))
                    .isEqualTo(resource.path("digest").asText());
            if (resource.has("bytesBase64")) {
                assertThat(bytes).isEqualTo(Base64.getDecoder().decode(resource.path("bytesBase64").asText()));
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref f"
                + " LEFT JOIN ma_resource r ON r.tenant_id = f.tenant_id AND r.session_id = f.session_id"
                + " AND r.resource_id = f.resource_id LEFT JOIN ma_session_journal_tx t"
                + " ON t.tenant_id = f.tenant_id AND t.session_id = f.session_id AND t.journal_revision = f.journal_revision"
                + " WHERE f.owner_kind = 'JOURNAL' AND f.tenant_id = ? AND f.session_id = ?"
                + " AND (r.resource_id IS NULL OR t.transaction_id IS NULL)",
                Integer.class, tenant, sessionId)).as(fault + " dangling resource references").isZero();
        assertThat(report.path("restorePages").isArray()).isTrue();
        boolean restored = false;
        for (JsonNode page : report.path("restorePages")) {
            int matches = 0;
            for (JsonNode transaction : page) {
                if (transaction.path("transactionId").equals(target.path("transactionId"))) {
                    matches++;
                    assertThat(transaction.path("journalRevision")).isEqualTo(receipt.path("journalRevision"));
                    assertThat(transaction.path("recordBytesBase64")).isEqualTo(target.path("recordBytesBase64"));
                    assertThat(transaction.path("recordDigest")).isEqualTo(target.path("recordDigest"));
                }
            }
            assertThat(matches).as(fault + " duplicate target in one restore page").isLessThanOrEqualTo(1);
            restored |= matches > 0;
        }
        assertThat(restored).as(fault + " committed target present on restore").isEqualTo(applied);

        ObjectMapper mapper = new ObjectMapper();
        List<Map<String, Object>> journal = jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION_JOURNAL_TX.columns() + " FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ? ORDER BY journal_revision", tenant, sessionId);
        var transactionIds = new HashSet<String>();
        var eventIds = new HashSet<String>();
        List<JsonNode> events = new ArrayList<>();
        long revision = 0;
        long sequence = 0;
        Object digest = null;
        Object checkpointId = null;
        for (Map<String, Object> transaction : journal) {
            assertThat(((Number) transaction.get("journal_revision")).longValue()).isEqualTo(++revision);
            assertThat(transactionIds.add(transaction.get("transaction_id").toString())).isTrue();
            assertThat(transaction.get("previous_commit_digest")).isEqualTo(digest);
            byte[] bytes = (byte[]) transaction.get("record_bytes");
            assertThat(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)))
                    .isEqualTo(transaction.get("record_digest"));
            long firstSequence = sequence + 1;
            int count = 0;
            for (String line : new String(bytes, StandardCharsets.UTF_8).lines().toList()) {
                JsonNode record = mapper.readTree(line);
                if (!record.path("subtype").asText().equals("managed_session_event_v1")) {
                    continue;
                }
                JsonNode event = record.path("managedSession");
                assertThat(event.path("sequence").asLong()).isEqualTo(++sequence);
                assertThat(eventIds.add(event.path("eventId").asText())).as(fault + " duplicate event").isTrue();
                assertThat(event.path("sessionKey").path("sessionId").asText()).isEqualTo(sessionId);
                events.add(event);
                count++;
            }
            assertThat(((Number) transaction.get("event_count")).intValue()).isEqualTo(count);
            assertThat(((Number) transaction.get("first_sequence")).longValue()).isEqualTo(count == 0 ? sequence : firstSequence);
            assertThat(((Number) transaction.get("last_sequence")).longValue()).isEqualTo(sequence);
            digest = transaction.get("commit_digest");
            if (transaction.get("latest_checkpoint_resource_id") != null) {
                checkpointId = transaction.get("latest_checkpoint_resource_id");
            }
        }
        Map<String, Object> head = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?", tenant, sessionId);
        assertThat(((Number) head.get("journal_revision")).longValue()).isEqualTo(revision);
        assertThat(((Number) head.get("committed_sequence")).longValue()).isEqualTo(sequence);
        assertThat(head.get("last_commit_digest")).isEqualTo(digest);
        assertThat(head.get("latest_checkpoint_resource_id")).isEqualTo(checkpointId);
        byte[] checkpoint = jdbc.queryForObject("SELECT inline_bytes FROM ma_resource"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND tenant_id = ? AND session_id = ?", byte[].class,
                tenant, sessionId, checkpointId, tenant, sessionId);
        String phase = mapper.readTree(checkpoint).path("continuation").path("phase").asText();
        if (applied) {
            // Settling the recovered Turn also commits its next-Turn-ready checkpoint.
            assertThat(phase).isEqualTo("before_model");
        } else if (fault.startsWith("result-")) {
            assertThat(phase).isEqualTo("await_runtime");
        } else {
            assertThat(phase).isNotEqualTo("await_runtime");
        }
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("input.accepted")
                && event.path("payload").path("turnId").asText().equals(report.path("promptId").asText())).count()).isEqualTo(1);
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("turn.settled")))
                .hasSize(applied ? 1 : 0);
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("tool.intent")))
                .hasSize(List.of("arguments", "intent").contains(fault) ? 0 : 1);
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("message.committed")
                && event.path("payload").path("role").asText().equals("tool_result")))
                .hasSize(List.of("result-checkpoint", "result-reply", "turn-reply").contains(fault) ? 1 : 0);
    }
}
