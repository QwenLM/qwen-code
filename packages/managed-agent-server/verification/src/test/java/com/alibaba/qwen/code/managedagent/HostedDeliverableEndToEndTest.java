package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * End-to-end integration test driving the real TypeScript Hosted Harness
 * ({@code HostedWorkspaceToolTurn} + {@code HttpManagedSessionStore} +
 * {@code HostedWorkspaceBroker}) against a real Spring Boot Managed Agent
 * Server (Embedded Runtime Broker, real Node Worker, SQL stores, and
 * {@code ToolPublicationObjectStore}).
 */
class HostedDeliverableEndToEndTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String BROKER_TOKEN = "deliverable-e2e-broker-token";
    private static final String ACTOR = "actor";
    private static final int MAX_CONTENT_BYTES = 4096;

    @TempDir
    private Path temporary;

    @Test
    @Timeout(180)
    void hostedHarnessRecordsHookWriteEditAndOptInRecordArtifactDeliverablesEndToEnd()
            throws Exception {
        Assumptions.assumeFalse(
                System.getProperty("os.name", "").toLowerCase().contains("win"),
                "POSIX local-process Runtime Worker required.");
        Path repoRoot = findRepositoryRoot();
        Path cliEntry = repoRoot.resolve("packages/cli/dist/index.js")
                .toAbsolutePath().normalize();
        Path harnessModule = repoRoot.resolve(
                "packages/cli/dist/src/serve/hosted-workspace-tool-turn.js")
                .toAbsolutePath().normalize();
        Path coreStoreModule = repoRoot.resolve(
                "packages/core/dist/src/managed-runtime/http-managed-session-store.js")
                .toAbsolutePath().normalize();
        Assumptions.assumeTrue(
                Files.isRegularFile(cliEntry)
                        && Files.isRegularFile(harnessModule)
                        && Files.isRegularFile(coreStoreModule),
                "Run `npm run build` before running the Hosted Deliverable E2E test.");
        String node = resolveNodeExecutable();
        Assumptions.assumeTrue(node != null, "Node.js executable not found.");

        temporary = temporary.toRealPath();
        Path runtimeState = Files.createDirectory(temporary.resolve("runtime"));
        Path workspaceMount = Files.createDirectory(temporary.resolve("workspace"));
        Path sessionCwd = Files.createDirectory(workspaceMount.resolve("child"));
        Files.setLastModifiedTime(workspaceMount, FileTime.fromMillis(1));

        // Seed binary hook artifact, oversized blob, and CSV file for record_artifact.
        byte[] chartBytes = new byte[] {(byte) 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4};
        Files.createDirectories(sessionCwd.resolve("charts"));
        Files.write(sessionCwd.resolve("charts/plot.png"), chartBytes);
        byte[] hugeBytes = new byte[MAX_CONTENT_BYTES + 512];
        Arrays.fill(hugeBytes, (byte) 'Z');
        Files.createDirectories(sessionCwd.resolve("blobs"));
        Files.write(sessionCwd.resolve("blobs/huge.bin"), hugeBytes);
        byte[] csvBytes = "col1,col2\n10,20\n".getBytes(StandardCharsets.UTF_8);
        Files.createDirectories(sessionCwd.resolve("exports"));
        Files.write(sessionCwd.resolve("exports/data.csv"), csvBytes);
        Files.writeString(sessionCwd.resolve("seed.txt"), "seed\n", StandardCharsets.UTF_8);

        String tenant = UUID.randomUUID().toString();
        String workspaceId = "ws-deliverable-e2e";
        var objectStore = new InMemoryDeliverableObjectStore();

        boolean verifiedRecovery = List.of("Linux", "Mac OS X")
                .contains(System.getProperty("os.name"));
        List<String> args = new ArrayList<>(List.of(
                "--server.address=127.0.0.1",
                "--server.port=0",
                "--spring.datasource.url=jdbc:h2:mem:deliverable-e2e-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
                "--spring.datasource.driver-class-name=org.h2.Driver",
                "--spring.datasource.username=sa",
                "--spring.datasource.password=",
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.binding-key=0123456789abcdef0123456789abcdef",
                "--qwen.managed-agent.deliverables.max-content-bytes=" + MAX_CONTENT_BYTES,
                "--qwen.managed-agent.harness.enabled=false",
                "--qwen.managed-agent.harness.capability-digest=sha256:" + "a".repeat(64),
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=" + BROKER_TOKEN,
                "--qwen.managed-agent.runtime-broker.durable-local-process=false",
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + temporary,
                "--qwen.managed-agent.runtime-broker.state-directory=" + runtimeState,
                "--qwen.managed-agent.runtime-broker.credential-key-id=test",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cliEntry,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + workspaceMount,
                "--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled="
                        + verifiedRecovery));

        var app = new SpringApplicationBuilder(ManagedAgentServerApplication.class)
                .initializers(ctx -> {
                    GenericApplicationContext generic = (GenericApplicationContext) ctx;
                    generic.registerBean(ToolPublicationObjectStore.class, () -> objectStore);
                    generic.getBeanFactory().registerSingleton(
                            "deliverableE2eAuthentication",
                            HostedGateTestSupport.authentication(tenant, "deliverable-e2e"));
                });
        try (ServletWebServerApplicationContext spring =
                     (ServletWebServerApplicationContext) app.run(args.toArray(String[]::new))) {
            int port = spring.getWebServer().getPort();
            String baseUrl = "http://127.0.0.1:" + port;
            JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
            ManagedAgentStore agentStore = spring.getBean(ManagedAgentStore.class);

            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                            + " storage_id, display_name, config_ref, policy_ref, state)"
                            + " VALUES (?, ?, 1, 'storage-0', 'Deliverable E2E', ?, ?, 'ACTIVE')",
                    tenant, workspaceId, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                            + " VALUES (?, ?, ?, 'OPERATOR')",
                    tenant, workspaceId, ACTOR.getBytes(StandardCharsets.UTF_8));
            if (verifiedRecovery) {
                spring.getBean(WorkspaceStorageGuard.class)
                        .register(tenant, "storage-0", UUID.randomUUID().toString());
            }

            var created = agentStore.insertWorkspaceSessionCommand(
                    SessionCreationCommand.builder()
                            .tenantId(tenant)
                            .actorId(ACTOR)
                            .idempotencyKey("create-deliverable-e2e")
                            .requestDigest("sha256:" + "b".repeat(64))
                            .agentId("qwen-code")
                            .selection(new WorkspaceSelection(workspaceId, "child"))
                            .build());
            String sessionId = created.sessionId();
            jdbc.update("UPDATE ma_session SET status = 'ACTIVE', tool_profile = 'hosted-workspace-files/1'"
                            + " WHERE tenant_id = ? AND session_id = ?",
                    tenant, sessionId);
            String turn1Id = "turn-e2e-1";
            String prompt1Id = "prompt-e2e-1";
            String turn2Id = "turn-e2e-2";
            String prompt2Id = "prompt-e2e-2";
            seedTurn(jdbc, tenant, sessionId, turn1Id, prompt1Id);
            seedTurn(jdbc, tenant, sessionId, turn2Id, prompt2Id);

            String writerToken = spring.getBean(WriterCredentialPolicy.class)
                    .issue(tenant, workspaceId, sessionId);

            Path driverScript = temporary.resolve("deliverable-e2e-driver.mjs");
            Files.writeString(driverScript, driverSource(repoRoot), StandardCharsets.UTF_8);
            Path driverConfig = temporary.resolve("driver-config.json");
            Files.writeString(driverConfig, JSON.writeValueAsString(Map.ofEntries(
                    Map.entry("baseUrl", baseUrl),
                    Map.entry("brokerToken", BROKER_TOKEN),
                    Map.entry("tenantId", tenant),
                    Map.entry("workspaceId", workspaceId),
                    Map.entry("sessionId", sessionId),
                    Map.entry("writerToken", writerToken),
                    Map.entry("cwd", sessionCwd.toString()),
                    Map.entry("runtimeBaseDir",
                            Files.createDirectory(temporary.resolve("harness-state")).toString()),
                    Map.entry("prompt1Id", prompt1Id),
                    Map.entry("prompt2Id", prompt2Id),
                    Map.entry("maxContentBytes", MAX_CONTENT_BYTES))), StandardCharsets.UTF_8);

            ProcessBuilder pb = new ProcessBuilder(node, driverScript.toString(),
                    driverConfig.toString());
            pb.redirectErrorStream(true);
            Process driver = pb.start();
            String driverOutput;
            try (InputStream stream = driver.getInputStream()) {
                driverOutput = new String(stream.readAllBytes(), StandardCharsets.UTF_8);
            }
            assertThat(driver.waitFor(90, TimeUnit.SECONDS))
                    .as("Harness driver timed out. Output:\n%s", driverOutput)
                    .isTrue();
            assertThat(driver.exitValue())
                    .as("Harness driver failed. Output:\n%s", driverOutput)
                    .isZero();

            HttpClient http = HttpClient.newHttpClient();

            // 1. Query Turn 1 deliverables: write_file + edit + PostToolUse hook artifacts.
            JsonNode turn1List = getJson(http,
                    baseUrl + "/v1/agents/sessions/" + sessionId
                            + "/deliverables?turn_id=" + turn1Id,
                    tenant);
            JsonNode turn1Data = turn1List.required("data");
            assertThat(turn1Data).hasSize(4);

            JsonNode summary = findByTitle(turn1Data, "summary.md");
            assertThat(summary.path("source").asText()).isEqualTo("tool");
            assertThat(summary.path("storage").asText()).isEqualTo("workspace");
            assertThat(summary.path("workspace_path").asText()).isEqualTo("reports/summary.md");
            assertThat(summary.path("content_status").asText()).isEqualTo("available");
            assertThat(summary.path("revision").asLong()).isEqualTo(2L);
            assertThat(summary.path("tool_name").asText()).isEqualTo("edit");
            assertThat(summary.path("tool_call_id").asText()).isEqualTo("call-edit-1");
            JsonNode summaryAttributions = summary.required("turn_attributions");
            assertThat(summaryAttributions).hasSize(1);
            JsonNode summaryAttribution = summaryAttributions.required(0);
            assertThat(summaryAttribution.path("turn_id").asText()).isEqualTo(turn1Id);
            assertThat(summaryAttribution.path("action").asText()).isEqualTo("created");
            assertThat(summaryAttribution.path("revision").asLong()).isEqualTo(2L);
            assertThat(summaryAttribution.path("tool_call_id").asText()).isEqualTo("call-edit-1");
            assertThat(summary.path("can_read_content").asBoolean()).isTrue();

            JsonNode plot = findByTitle(turn1Data, "plot.png");
            assertThat(plot.path("source").asText()).isEqualTo("hook");
            assertThat(plot.path("hook_event_name").asText()).isEqualTo("PostToolUse");
            assertThat(plot.path("storage").asText()).isEqualTo("workspace");
            assertThat(plot.path("content_status").asText()).isEqualTo("available");

            JsonNode huge = findByTitle(turn1Data, "huge.bin");
            assertThat(huge.path("source").asText()).isEqualTo("hook");
            assertThat(huge.path("content_status").asText()).isEqualTo("oversized");
            assertThat(huge.path("can_read_content").asBoolean()).isFalse();

            JsonNode buildLink = findByTitle(turn1Data, "CI Build");
            assertThat(buildLink.path("source").asText()).isEqualTo("hook");
            assertThat(buildLink.path("storage").asText()).isEqualTo("external_url");
            assertThat(buildLink.path("url").asText()).isEqualTo("https://example.com/builds/100");

            // 2. Query Turn 2 deliverables: opt-in record_artifact workspace file & external URL.
            JsonNode turn2List = getJson(http,
                    baseUrl + "/v1/agents/sessions/" + sessionId
                            + "/deliverables?turn_id=" + turn2Id,
                    tenant);
            JsonNode turn2Data = turn2List.required("data");
            assertThat(turn2Data).hasSize(2);

            JsonNode csv = findByTitle(turn2Data, "data.csv");
            assertThat(csv.path("source").asText()).isEqualTo("tool");
            assertThat(csv.path("tool_name").asText()).isEqualTo("record_artifact");
            assertThat(csv.path("description").asText()).isEqualTo("Sales CSV");
            assertThat(csv.path("workspace_path").asText()).isEqualTo("exports/data.csv");
            assertThat(csv.path("content_status").asText()).isEqualTo("available");

            JsonNode prLink = findByTitle(turn2Data, "PR 42");
            assertThat(prLink.path("tool_name").asText()).isEqualTo("record_artifact");
            assertThat(prLink.path("storage").asText()).isEqualTo("external_url");
            assertThat(prLink.path("url").asText()).isEqualTo("https://example.com/pr/42");

            // 3. Batch turn_ids query returns all 6 deliverables across Turn 1 and Turn 2.
            JsonNode bothTurns = getJson(http,
                    baseUrl + "/v1/agents/sessions/" + sessionId
                            + "/deliverables?turn_ids=" + turn1Id + "," + turn2Id,
                    tenant);
            assertThat(bothTurns.required("data")).hasSize(6);

            // 4. Download content & verify exact updated/binary bytes + security headers.
            HttpResponse<byte[]> summaryContent = getBytes(http,
                    baseUrl + "/v1/agents/sessions/" + sessionId
                            + "/deliverables/" + summary.path("id").asText() + "/content",
                    tenant);
            assertThat(summaryContent.statusCode()).isEqualTo(200);
            assertThat(new String(summaryContent.body(), StandardCharsets.UTF_8))
                    .isEqualTo("# Final Summary\n");
            assertThat(summaryContent.headers().firstValue("Content-Type"))
                    .contains("application/octet-stream");
            assertThat(summaryContent.headers().firstValue("X-Content-Type-Options"))
                    .contains("nosniff");
            assertThat(summaryContent.headers().firstValue("Content-Disposition").orElse(""))
                    .startsWith("attachment;");

            HttpResponse<byte[]> plotContent = getBytes(http,
                    baseUrl + "/v1/agents/sessions/" + sessionId
                            + "/deliverables/" + plot.path("id").asText() + "/content",
                    tenant);
            assertThat(plotContent.statusCode()).isEqualTo(200);
            assertThat(plotContent.body()).isEqualTo(chartBytes);

            HttpResponse<byte[]> csvContent = getBytes(http,
                    baseUrl + "/v1/agents/sessions/" + sessionId
                            + "/deliverables/" + csv.path("id").asText() + "/content",
                    tenant);
            assertThat(csvContent.statusCode()).isEqualTo(200);
            assertThat(csvContent.body()).isEqualTo(csvBytes);

            // 5. Verify artifact.created & artifact.updated events were persisted in ma_public_event.
            List<String> eventTypes = jdbc.queryForList(
                    "SELECT event_type FROM ma_public_event WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, sessionId);
            assertThat(eventTypes).contains("artifact.created", "artifact.updated");

            // 6. Strict legacy isolation: ma_artifact and ma_output_capture remain untouched.
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_artifact", Integer.class)).isZero();
            assertThat(jdbc.queryForObject(
                    "SELECT COUNT(*) FROM ma_output_capture", Integer.class)).isZero();
        }
    }

    private static void seedTurn(JdbcTemplate jdbc, String tenant, String sessionId,
            String turnId, String promptId) {
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id,"
                        + " input_json, payload_digest, status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, '[]', ?, 'RUNNING', 1, 1)",
                tenant, sessionId, turnId, promptId, "sha256:" + "a".repeat(64));
    }

    private static JsonNode findByTitle(JsonNode array, String title) {
        for (JsonNode item : array) {
            if (title.equals(item.path("title").asText())) {
                return item;
            }
        }
        throw new AssertionError("Missing deliverable with title " + title + " in " + array);
    }

    private static JsonNode getJson(HttpClient http, String url, String tenant) throws Exception {
        HttpResponse<byte[]> response = getBytes(http, url, tenant);
        assertThat(response.statusCode())
                .as("GET %s failed: %s", url, new String(response.body(), StandardCharsets.UTF_8))
                .isEqualTo(200);
        return JSON.readTree(response.body());
    }

    private static HttpResponse<byte[]> getBytes(HttpClient http, String url, String tenant)
            throws Exception {
        HttpRequest request = HttpRequest.newBuilder(URI.create(url))
                .GET()
                .header("X-Qwen-Tenant-Id", tenant)
                .header("X-Qwen-Actor-Id", ACTOR)
                .build();
        return http.send(request, HttpResponse.BodyHandlers.ofByteArray());
    }

    private static String resolveNodeExecutable() {
        String configured = System.getProperty("node.executable");
        if (configured != null && !configured.isBlank() && Files.isExecutable(Path.of(configured))) {
            return configured;
        }
        String pathEnv = System.getenv("PATH");
        if (pathEnv != null) {
            for (String dir : pathEnv.split(java.io.File.pathSeparator)) {
                if (dir.isBlank()) {
                    continue;
                }
                Path candidate = Path.of(dir, "node");
                if (Files.isExecutable(candidate)) {
                    return candidate.toString();
                }
            }
        }
        return null;
    }

    private static Path findRepositoryRoot() {
        Path current = Path.of("").toAbsolutePath().normalize();
        while (current != null) {
            if (Files.isDirectory(current.resolve("packages/cli"))
                    && Files.isDirectory(current.resolve("packages/core"))) {
                return current;
            }
            current = current.getParent();
        }
        return Path.of("../..").toAbsolutePath().normalize();
    }

    private static String driverSource(Path repoRoot) {
        String coreStoreUri = repoRoot.resolve(
                "packages/core/dist/src/managed-runtime/http-managed-session-store.js")
                .toUri().toString();
        String assemblyUri = repoRoot.resolve(
                "packages/core/dist/src/managed-runtime/managed-session-assembly.js")
                .toUri().toString();
        String harnessFactoryUri = repoRoot.resolve(
                "packages/core/dist/src/managed-runtime/managed-harness-factory.js")
                .toUri().toString();
        String hookTypesUri = repoRoot.resolve(
                "packages/core/dist/src/hooks/types.js")
                .toUri().toString();
        String toolTurnUri = repoRoot.resolve(
                "packages/cli/dist/src/serve/hosted-workspace-tool-turn.js")
                .toUri().toString();
        String brokerUri = repoRoot.resolve(
                "packages/cli/dist/src/serve/hosted-workspace-broker.js")
                .toUri().toString();
        return """
                import fs from 'node:fs/promises';
                import path from 'node:path';
                import { randomUUID } from 'node:crypto';
                import { createHttpManagedSessionStores } from '%s';
                import { openManagedSession } from '%s';
                import { createManagedHarnessHandle } from '%s';
                import { HookEventName } from '%s';
                import { HostedWorkspaceToolTurn } from '%s';
                import { HostedWorkspaceBroker } from '%s';

                const cfg = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
                const sessionKey = {
                  tenantId: cfg.tenantId,
                  workspaceId: cfg.workspaceId,
                  sessionId: cfg.sessionId,
                };
                const stores = createHttpManagedSessionStores({
                  baseUrl: cfg.baseUrl,
                  sessionKey,
                  writerId: 'e2e-harness',
                  writerToken: cfg.writerToken,
                });
                const defRef = await stores.resourceStore.publish('managed-definition', Buffer.from('{}'));
                const rootRef = await stores.resourceStore.publish('managed-root', Buffer.from('{}'));
                const session = await openManagedSession({
                  runtimeBaseDir: cfg.runtimeBaseDir,
                  cwd: cfg.cwd,
                  transcriptPath: path.join(cfg.runtimeBaseDir, 'transcript.jsonl'),
                  sessionId: cfg.sessionId,
                  sessionKey,
                  version: 'test',
                  workerId: 'e2e-harness',
                  activationLeaseDurationMs: 60_000,
                  journalStore: stores.journalStore,
                  resourceStore: stores.resourceStore,
                  create: {
                    definitionRef: defRef,
                    rootSnapshotRef: rootRef,
                    createdBy: 'e2e',
                  },
                });
                const harness = createManagedHarnessHandle(session);
                await harness.ensureCheckpoint();
                const brokerOpts = { baseUrl: cfg.baseUrl, token: cfg.brokerToken };

                const commitFor = (promptId) => async (type, parts, model, identity) => {
                  const uuid = identity?.uuid ?? randomUUID();
                  await session.sink.write({
                    uuid,
                    parentUuid: null,
                    sessionId: cfg.sessionId,
                    daemonPromptId: promptId,
                    timestamp: identity?.timestamp ?? new Date().toISOString(),
                    model,
                    type,
                    cwd: cfg.cwd,
                    version: 'test',
                    message: { role: type === 'assistant' ? 'model' : 'user', parts },
                  });
                  return uuid;
                };

                const signal = new AbortController().signal;

                // Turn 1: write_file + edit + PostToolUse hook emitting workspace/oversized/external_url artifacts.
                const sharedBroker = new HostedWorkspaceBroker(brokerOpts, sessionKey, cfg.prompt1Id);
                const fakeHooks = {
                  broker: sharedBroker,
                  ensureReady: async () => {},
                  acquire: async () => { await sharedBroker.warm(); await sharedBroker.acquire(); },
                  drain: async () => {},
                  close: async () => {},
                  fire: async (event, _occurrence, fields) => {
                    if (event === HookEventName.PostToolUse && fields.tool_name === 'read_file') {
                      return {
                        hookSpecificOutput: {
                          artifacts: [
                            { title: 'plot.png', kind: 'image', storage: 'workspace', workspacePath: 'charts/plot.png' },
                            { title: 'huge.bin', kind: 'file', storage: 'workspace', workspacePath: 'blobs/huge.bin' },
                            { title: 'CI Build', kind: 'link', storage: 'external_url', url: 'https://example.com/builds/100' },
                          ],
                        },
                      };
                    }
                    return undefined;
                  },
                };

                const turn1 = new HostedWorkspaceToolTurn(
                  brokerOpts,
                  session,
                  harness,
                  cfg.prompt1Id,
                  commitFor(cfg.prompt1Id),
                  () => true,
                  undefined,
                  undefined,
                  undefined,
                  {
                    profile: 'hosted-workspace-files/1',
                    deliverables: stores.deliverables,
                    deliverableMaxContentBytes: cfg.maxContentBytes,
                    hooks: fakeHooks,
                  },
                );
                const decls1 = await turn1.declarations(signal);
                if (decls1.some((d) => d.name === 'record_artifact')) {
                  throw new Error('record_artifact must stay off by default');
                }
                const callWrite = {
                  name: 'write_file',
                  callId: 'call-write-1',
                  args: { file_path: 'reports/summary.md', content: '# Draft Summary\\n' },
                  isClientInitiated: false,
                  prompt_id: cfg.prompt1Id,
                };
                const callEdit = {
                  name: 'edit',
                  callId: 'call-edit-1',
                  args: { file_path: 'reports/summary.md', old_string: '# Draft Summary', new_string: '# Final Summary' },
                  isClientInitiated: false,
                  prompt_id: cfg.prompt1Id,
                };
                const callRead = {
                  name: 'read_file',
                  callId: 'call-read-1',
                  args: { file_path: 'seed.txt' },
                  isClientInitiated: false,
                  prompt_id: cfg.prompt1Id,
                };
                for (const c of [callWrite, callEdit, callRead]) {
                  await turn1.execute(
                    [c],
                    [{ functionCall: { id: c.callId, name: c.name, args: c.args } }],
                    'test-model',
                    signal,
                  );
                }
                await turn1.finish();
                await sharedBroker.release();
                await session.sink.write({
                  uuid: randomUUID(),
                  parentUuid: null,
                  sessionId: cfg.sessionId,
                  daemonPromptId: cfg.prompt1Id,
                  timestamp: new Date().toISOString(),
                  type: 'system',
                  subtype: 'turn_result',
                  cwd: cfg.cwd,
                  version: 'test',
                  systemPayload: {
                    promptId: cfg.prompt1Id,
                    state: 'completed',
                    stopReason: 'end_turn',
                  },
                });

                // Turn 2: opt-in record_artifact enabled.
                const turn2 = new HostedWorkspaceToolTurn(
                  brokerOpts,
                  session,
                  harness,
                  cfg.prompt2Id,
                  commitFor(cfg.prompt2Id),
                  () => true,
                  undefined,
                  undefined,
                  undefined,
                  {
                    profile: 'hosted-workspace-files/1',
                    deliverables: stores.deliverables,
                    recordArtifactEnabled: true,
                    deliverableMaxContentBytes: cfg.maxContentBytes,
                  },
                );
                const decls2 = await turn2.declarations(signal);
                if (!decls2.some((d) => d.name === 'record_artifact')) {
                  throw new Error('record_artifact must be declared when opted in');
                }
                for (const c of [
                  {
                    name: 'record_artifact',
                    callId: 'call-rec-csv',
                    args: { title: 'Sales CSV', workspacePath: 'exports/data.csv' },
                    isClientInitiated: false,
                    prompt_id: cfg.prompt2Id,
                  },
                  {
                    name: 'record_artifact',
                    callId: 'call-rec-url',
                    args: { title: 'PR 42', kind: 'link', url: 'https://example.com/pr/42' },
                    isClientInitiated: false,
                    prompt_id: cfg.prompt2Id,
                  },
                ]) {
                  await turn2.execute(
                    [c],
                    [{ functionCall: { id: c.callId, name: c.name, args: c.args } }],
                    'test-model',
                    signal,
                  );
                }
                await turn2.finish();
                await session.close();
                await stores.stopLocal();
                """.formatted(coreStoreUri, assemblyUri, harnessFactoryUri, hookTypesUri, toolTurnUri, brokerUri);
    }

    private static final class InMemoryDeliverableObjectStore implements ToolPublicationObjectStore {
        private final Map<String, byte[]> blobs = new ConcurrentHashMap<>();

        @Override
        public void validateConfiguration() {
        }

        @Override
        public InputStream open(String key) {
            return open(key, () -> {});
        }

        @Override
        public void putIfAbsent(String key, byte[] bytes) {
            blobs.putIfAbsent(key, Arrays.copyOf(bytes, bytes.length));
        }

        @Override
        public void putIfAbsent(String key, Path file) throws IOException {
            byte[] bytes = Files.readAllBytes(file);
            blobs.putIfAbsent(key, bytes);
        }

        @Override
        public InputStream open(String key, Runnable guard) {
            guard.run();
            byte[] bytes = blobs.get(key);
            if (bytes == null) {
                throw new IllegalStateException("Missing object: " + key);
            }
            return new ByteArrayInputStream(bytes);
        }

        @Override
        public InputStream openRange(String key, long offset, long length, Runnable guard) {
            guard.run();
            byte[] bytes = blobs.get(key);
            if (bytes == null) {
                throw new IllegalStateException("Missing object: " + key);
            }
            return new ByteArrayInputStream(bytes, (int) offset, (int) length);
        }

        @Override
        public void deleteIfPresent(String key) {
            blobs.remove(key);
        }
    }
}
