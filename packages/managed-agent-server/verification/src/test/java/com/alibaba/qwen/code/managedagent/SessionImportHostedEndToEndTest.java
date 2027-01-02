package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedToolDetailsStore;
import com.alibaba.qwen.code.managedagent.repository.SessionImportStore;
import com.alibaba.qwen.code.managedagent.session.SessionImportService;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.ImportView;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.InitiateRequest;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.StartRequest;
import com.alibaba.qwen.code.managedagent.session.SessionImportServiceTest.InMemoryMultipartObjectStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.File;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

/**
 * End-to-end integration test driving the real pull-mode TypeScript Hosted Harness
 * ({@code qwen serve --profile hosted-harness}) against a real Spring Boot Managed Agent Server
 * to execute a complete cloud-native JSONL Session import via {@code HarnessWorkPoll},
 * {@code ManagedSessionImportStoreController} ({@code /source} Range proxy, {@code /heartbeat},
 * {@code /public-batches}, {@code :complete}), and {@code ManagedSessionStoreController}
 * (including >64 KiB hot message OSS resource uploads with {@code SESSION_IMPORT} lease fencing).
 */
class SessionImportHostedEndToEndTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String HARNESS_TOKEN = "hosted-import-e2e-token";
    private static final String CAPABILITY = "sha256:" + "a".repeat(64);
    private static final String ACTOR = "actor-e2e";
    private static final String WORKSPACE_ID = "ws-hosted-import";

    @TempDir
    private Path temporary;

    @Test
    @Timeout(180)
    void realHostedHarnessPullsAndCompletesJsonlSessionImportWithColdHotSplitAndOssHotMessage()
            throws Exception {
        Path repoRoot = findRepositoryRoot();
        Path cli = resolveCliBundle(repoRoot);
        Assumptions.assumeTrue(cli != null && Files.isRegularFile(cli),
                "Run `npm run build && npm run bundle` before running the Hosted Session Import E2E test.");
        String node = resolveNodeExecutable();
        Assumptions.assumeTrue(node != null, "Node.js executable not found.");

        temporary = temporary.toRealPath();
        Path decoyWorkspace = Files.createDirectory(temporary.resolve("decoy"));
        Path home = Files.createDirectory(temporary.resolve("home"));
        Path config = Files.createDirectories(home.resolve(".qwen"));
        Files.createDirectories(home.resolve("runtime"));
        Files.writeString(config.resolve("settings.json"), JSON.writeValueAsString(Map.of(
                "security", Map.of("auth", Map.of("selectedType", "openai")),
                "model", Map.of("name", "import-fixture-model"),
                "modelProviders", Map.of("openai", List.of(Map.of(
                        "id", "import-fixture-model",
                        "envKey", "OPENAI_API_KEY",
                        "baseUrl", "http://127.0.0.1:1"))))),
                StandardCharsets.UTF_8);

        String tenant = UUID.randomUUID().toString();
        int port = HostedGateTestSupport.reservePort();
        var backingObjects = new InMemoryMultipartObjectStore();
        // Keep presign(PUT) for initiate while refusing presign(GET) so the real TS worker
        // exercises our internal /source Range proxy + Bearer importToken + claim generation fencing.
        ToolPublicationObjectStore proxyForcingObjects = new ToolPublicationObjectStore() {
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                backingObjects.putIfAbsent(key, bytes);
            }

            @Override
            public URI presign(String key, String method, Instant expiresAt) {
                if ("GET".equalsIgnoreCase(method)) {
                    throw new UnsupportedOperationException("Force internal /source Range proxy");
                }
                return backingObjects.presign(key, method, expiresAt);
            }

            @Override
            public String initiateMultipartUpload(String key) {
                return backingObjects.initiateMultipartUpload(key);
            }

            @Override
            public URI presignPart(String key, String uploadId, int partNumber, Instant expiresAt) {
                return backingObjects.presignPart(key, uploadId, partNumber, expiresAt);
            }

            @Override
            public void completeMultipartUpload(String key, String uploadId, List<CompletedPart> parts) {
                backingObjects.completeMultipartUpload(key, uploadId, parts);
            }

            @Override
            public void abortMultipartUpload(String key, String uploadId) {
                backingObjects.abortMultipartUpload(key, uploadId);
            }

            @Override
            public long objectSize(String key) {
                return backingObjects.objectSize(key);
            }

            @Override
            public InputStream open(String key) {
                return backingObjects.open(key);
            }

            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                return backingObjects.openRange(key, offset, length, guard);
            }

            @Override
            public void deleteIfPresent(String key) {
                backingObjects.deleteIfPresent(key);
            }

            @Override
            public void validateConfiguration() {
            }
        };

        List<String> args = List.of(
                "--server.address=127.0.0.1",
                "--server.port=" + port,
                "--spring.datasource.url=jdbc:h2:mem:hosted-import-e2e-" + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
                "--spring.datasource.driver-class-name=org.h2.Driver",
                "--spring.datasource.username=sa",
                "--spring.datasource.password=",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + port,
                "--qwen.managed-agent.session-store.workspace-id=" + WORKSPACE_ID,
                "--qwen.managed-agent.session-store.binding-key=" + HostedGateTestSupport.PULL_BINDING_KEY,
                "--qwen.managed-agent.session-resources.enabled=true",
                "--qwen.managed-agent.session-import.enabled=true",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.token=" + HARNESS_TOKEN,
                "--qwen.managed-agent.harness.capability-digest=" + CAPABILITY);

        var app = new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(ctx -> ((GenericApplicationContext) ctx)
                        .registerBean(ToolPublicationObjectStore.class, () -> proxyForcingObjects));

        Process harness = null;
        try (ServletWebServerApplicationContext spring =
                     (ServletWebServerApplicationContext) app.run(args.toArray(String[]::new))) {
            JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
            SessionImportService importService = spring.getBean(SessionImportService.class);
            SessionImportStore importStore = spring.getBean(SessionImportStore.class);
            JdbcManagedToolDetailsStore toolDetailsStore = spring.getBean(JdbcManagedToolDetailsStore.class);

            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                            + " storage_id, display_name, config_ref, policy_ref, state)"
                            + " VALUES (?, ?, 1, 'storage-0', 'Hosted Import WS', ?, ?, 'ACTIVE')",
                    tenant, WORKSPACE_ID, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                            + " VALUES (?, ?, ?, 'OPERATOR')",
                    tenant, WORKSPACE_ID, ACTOR.getBytes(StandardCharsets.UTF_8));

            Path healthFile = home.resolve("runtime").resolve("hosted-harness-health.json");
            Path harnessLog = temporary.resolve("harness-import.log");
            ProcessBuilder builder = new ProcessBuilder(
                    node, cli.toString(),
                    "serve", "--profile", "hosted-harness", "--http-bridge",
                    "--require-auth", "--no-web",
                    "--workspace", decoyWorkspace.toString())
                    .directory(decoyWorkspace.toFile())
                    .redirectErrorStream(true)
                    .redirectOutput(harnessLog.toFile());
            var env = builder.environment();
            env.clear();
            env.put("PATH", System.getenv("PATH"));
            env.putAll(Map.of(
                    "HOME", home.toString(),
                    "QWEN_HOME", config.toString(),
                    "QWEN_RUNTIME_DIR", home.resolve("runtime").toString(),
                    "QWEN_HOSTED_HARNESS_HEALTH_FILE", healthFile.toString(),
                    "OPENAI_API_KEY", "fixture-only",
                    "OPENAI_BASE_URL", "http://127.0.0.1:1",
                    "QWEN_SERVER_TOKEN", HARNESS_TOKEN,
                    "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", CAPABILITY,
                    "QWEN_CODE_MODELS_DEV_REFRESH", "off"));
            env.put("QWEN_HOSTED_HARNESS_INSTANCE_ID", "harness-import-1");
            env.put("QWEN_MANAGED_HARNESS_WORK_URL", "http://127.0.0.1:" + port);
            for (String key : List.of(
                    "QWEN_CODE_SYSTEM_SETTINGS_PATH",
                    "QWEN_CODE_SYSTEM_DEFAULTS_PATH",
                    "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
                env.put(key, home.resolve(key + ".json").toString());
            }
            harness = builder.start();
            HostedGateTestSupport.awaitHarnessHealth(harness, healthFile, harnessLog);
            HostedGateTestSupport.awaitHarnessContract(spring);

            // Build native ChatRecord JSONL: Turn 1 (cold with tool call) + chat_compression + Turn 2 (hot >70 KiB) + custom_title.
            byte[] jsonlBytes = buildSampleNativeJsonl();
            String sha256 = DigestUtils.sha256Hex(jsonlBytes);

            var initiated = importService.initiate(tenant, ACTOR, "hosted-e2e-1", new InitiateRequest(
                    "qwen-code", "1", null, new WorkspaceSelection(WORKSPACE_ID, "."),
                    null, null, SessionImportService.SOURCE_FORMAT_V1,
                    jsonlBytes.length, sha256, SessionImportService.HOT_CONTEXT_MODE_AUTO));
            String importId = initiated.view().importId();
            var opRow = importStore.findById(tenant, importId).orElseThrow();
            String stagingKey = JSON.readTree(opRow.requestJson()).path("stagingKey").asText();
            backingObjects.putIfAbsent(stagingKey, jsonlBytes);

            importService.start(tenant, ACTOR, importId, new StartRequest(null, sha256));

            await().atMost(60, TimeUnit.SECONDS).pollInterval(200, TimeUnit.MILLISECONDS).untilAsserted(() -> {
                ImportView view = importService.get(tenant, ACTOR, importId);
                if ("failed".equals(view.state())) {
                    String logTail = Files.exists(harnessLog)
                            ? Files.readString(harnessLog, StandardCharsets.UTF_8) : "";
                    throw new IllegalStateException("Session import failed: code=" + view.failureCode()
                            + " message=" + view.failureMessage() + "\nHarness log:\n" + logTail);
                }
                assertThat(view.state()).isEqualTo("succeeded");
                assertThat(view.phase()).isEqualTo("completed");
                assertThat(view.sessionId()).isNotBlank();
            });

            ImportView done = importService.get(tenant, ACTOR, importId);
            String sessionId = done.sessionId();
            assertThat(done.report()).isNotNull();
            assertThat(done.report().path("hotBoundaryKind").asText()).isEqualTo("source_chat_compression");
            assertThat(done.report().path("coldTurns").asInt()).isEqualTo(1);
            assertThat(done.report().path("hotTurns").asInt()).isEqualTo(1);

            // Verify Session activated with custom_title and zero projection lag.
            Map<String, Object> sessionRow = jdbc.queryForMap(
                    "SELECT status, title FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    tenant, sessionId);
            assertThat(sessionRow.get("status")).isEqualTo("ACTIVE");
            assertThat(sessionRow.get("title")).isEqualTo("Imported Cloud Transcript");

            Map<String, Object> streamRow = jdbc.queryForMap(
                    "SELECT last_sequence, covered_sequence, replay_floor_sequence FROM ma_event_stream"
                            + " WHERE tenant_id = ? AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''",
                    tenant, sessionId);
            long lastSeq = ((Number) streamRow.get("last_sequence")).longValue();
            assertThat(lastSeq).isGreaterThan(0L);
            assertThat(((Number) streamRow.get("covered_sequence")).longValue()).isEqualTo(lastSeq);
            assertThat(((Number) streamRow.get("replay_floor_sequence")).longValue()).isEqualTo(lastSeq);

            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                    Integer.class, tenant, sessionId)).isEqualTo(2);

            // Verify O(1) tool details lookup on Turn #1 (cold turn excluded from private journal).
            String coldToolItemId = jdbc.queryForObject(
                    "SELECT item_id FROM ma_message WHERE tenant_id = ? AND session_id = ?"
                            + " AND item_type = 'tool_call' LIMIT 1",
                    String.class, tenant, sessionId);
            assertThat(coldToolItemId).isNotBlank();
            WebShellToolDetails toolDetails = toolDetailsStore.read(tenant, WORKSPACE_ID, sessionId, coldToolItemId);
            assertThat(toolDetails.output()).contains("cold-tool-result-payload");

            // Verify private journal head is SEALED and >64 KiB hot message went to OSS_OBJECT.
            Map<String, Object> headRow = jdbc.queryForMap(
                    "SELECT state, committed_sequence FROM ma_session_head"
                            + " WHERE head_kind = 'MANAGED_SESSION' AND tenant_id = ? AND session_id = ?",
                    tenant, sessionId);
            assertThat(headRow.get("state")).isEqualTo("SEALED");
            assertThat(((Number) headRow.get("committed_sequence")).longValue()).isGreaterThan(0L);

            List<Map<String, Object>> sessionResources = jdbc.queryForList(
                    "SELECT storage_kind, byte_length FROM ma_resource WHERE tenant_id = ? AND session_id = ?",
                    tenant, sessionId);
            assertThat(sessionResources)
                    .anyMatch(row -> "OSS_OBJECT".equals(row.get("storage_kind"))
                            && ((Number) row.get("byte_length")).longValue() > 64 * 1024L);

            // Staging blob was physically cleaned upon completion.
            assertThat(backingObjects.blobs).doesNotContainKey(stagingKey);
        } finally {
            if (harness != null) {
                harness.destroyForcibly();
                harness.waitFor(10, TimeUnit.SECONDS);
            }
        }
    }

    private static byte[] buildSampleNativeJsonl() throws Exception {
        String origSession = "orig-session-" + UUID.randomUUID();
        String u1 = "00000000-0000-4000-8000-000000000001";
        String a1 = "00000000-0000-4000-8000-000000000002";
        String t1 = "00000000-0000-4000-8000-000000000003";
        String a1Final = "00000000-0000-4000-8000-000000000004";
        String comp = "00000000-0000-4000-8000-000000000005";
        String u2 = "00000000-0000-4000-8000-000000000006";
        String a2 = "00000000-0000-4000-8000-000000000007";
        String title = "00000000-0000-4000-8000-000000000008";

        String largeHotText = "Hot turn response: " + "H".repeat(72 * 1024);
        List<Map<String, Object>> records = new ArrayList<>();
        records.add(chatRecord(origSession, u1, null, "user", null, "2026-12-01T00:00:01.000Z",
                Map.of("role", "user", "parts", List.of(Map.of("text", "Read README.md"))), null));
        records.add(chatRecord(origSession, a1, u1, "assistant", null, "2026-12-01T00:00:02.000Z",
                Map.of("role", "model", "parts", List.of(Map.of(
                        "functionCall", Map.of("id", "call_cold_1", "name", "read_file",
                                "args", Map.of("path", "README.md"))))), null));
        records.add(chatRecord(origSession, t1, a1, "tool_result", null, "2026-12-01T00:00:03.000Z",
                Map.of("role", "user", "parts", List.of(Map.of(
                        "functionResponse", Map.of("id", "call_cold_1", "name", "read_file",
                                "response", Map.of("output", "cold-tool-result-payload"))))), null));
        records.add(chatRecord(origSession, a1Final, t1, "assistant", null, "2026-12-01T00:00:04.000Z",
                Map.of("role", "model", "parts", List.of(Map.of("text", "I read README.md."))), null));
        records.add(chatRecord(origSession, comp, a1Final, "system", "chat_compression", "2026-12-01T00:00:05.000Z",
                null, Map.of(
                        "info", Map.of("originalTokenCount", 12000, "newTokenCount", 800,
                                "compressionStatus", 1),
                        "compressedHistory", List.of(
                                Map.of("role", "user", "parts", List.of(Map.of("text", "Summary of cold turn 1"))),
                                Map.of("role", "model", "parts", List.of(Map.of("text", "Acknowledged.")))))));
        records.add(chatRecord(origSession, u2, comp, "user", null, "2026-12-01T00:00:06.000Z",
                Map.of("role", "user", "parts", List.of(Map.of("text", "Generate large hot output"))), null));
        records.add(chatRecord(origSession, a2, u2, "assistant", null, "2026-12-01T00:00:07.000Z",
                Map.of("role", "model", "parts", List.of(Map.of("text", largeHotText))), null));
        records.add(chatRecord(origSession, title, a2, "system", "custom_title", "2026-12-01T00:00:08.000Z",
                null, Map.of("customTitle", "Imported Cloud Transcript", "titleSource", "manual")));

        StringBuilder sb = new StringBuilder();
        for (Map<String, Object> record : records) {
            sb.append(JSON.writeValueAsString(record)).append('\n');
        }
        return sb.toString().getBytes(StandardCharsets.UTF_8);
    }

    private static Map<String, Object> chatRecord(String sessionId, String uuid, String parentUuid,
            String type, String subtype, String timestamp,
            Map<String, Object> message, Map<String, Object> systemPayload) {
        Map<String, Object> record = new LinkedHashMap<>();
        record.put("uuid", uuid);
        record.put("parentUuid", parentUuid);
        record.put("sessionId", sessionId);
        record.put("timestamp", timestamp);
        record.put("type", type);
        if (subtype != null) {
            record.put("subtype", subtype);
        }
        record.put("cwd", "/workspace");
        record.put("version", "0.1.0");
        if (message != null) {
            record.put("message", message);
        }
        if (systemPayload != null) {
            record.put("systemPayload", systemPayload);
        }
        return record;
    }

    private static Path findRepositoryRoot() {
        Path current = Path.of("").toAbsolutePath().normalize();
        while (current != null) {
            if (Files.isRegularFile(current.resolve("package.json"))
                    && Files.isDirectory(current.resolve("packages/managed-agent-server"))) {
                return current;
            }
            current = current.getParent();
        }
        throw new IllegalStateException("Could not locate repository root.");
    }

    private static Path resolveCliBundle(Path repoRoot) {
        String configured = System.getProperty("qwen.cli.entry");
        if (configured != null && !configured.isBlank()) {
            Path path = Path.of(configured).toAbsolutePath().normalize();
            if (Files.isRegularFile(path)) {
                return path;
            }
        }
        Path candidate = repoRoot.resolve("dist/cli.js").toAbsolutePath().normalize();
        return Files.isRegularFile(candidate) ? candidate : null;
    }

    private static String resolveNodeExecutable() {
        String env = System.getenv("QWEN_NODE_EXECUTABLE");
        if (env != null && !env.isBlank() && Files.isExecutable(Path.of(env))) {
            return env;
        }
        String pathEnv = System.getenv("PATH");
        if (pathEnv == null) {
            return null;
        }
        for (String dir : pathEnv.split(File.pathSeparator)) {
            Path candidate = Path.of(dir, "node");
            if (Files.isExecutable(candidate)) {
                return candidate.toString();
            }
        }
        return null;
    }
}
