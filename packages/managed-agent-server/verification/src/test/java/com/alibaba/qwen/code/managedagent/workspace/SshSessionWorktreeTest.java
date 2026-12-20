package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnExecutionStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.JdbcComputeNodeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.net.URI;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class SshSessionWorktreeTest {
    private static final String TENANT = "tenant-ssh-wt";
    private static final String ACTOR = "actor-owner";
    private static final String WORKSPACE_ID = "ws-remote";
    private static final String STORAGE_ID = "st-remote";
    private static final String SESSION_ID = "sess-remote-1";

    private JdbcTemplate jdbc;
    private ManagedAgentProperties properties;
    private FakeSshConnections connections;
    private JdbcSessionWorktreeStore worktreeStore;
    private SshWorkspaceService sshService;
    private SessionWorktreeService worktreeService;

    @BeforeEach
    void setUp() {
        var dataSource = new DriverManagerDataSource(
                "jdbc:h2:mem:ssh-wt-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "");
        ManagedSchema.initialize(dataSource);
        this.jdbc = new JdbcTemplate(dataSource);
        var txManager = new DataSourceTransactionManager(dataSource);
        var json = new ObjectMapper();
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        var secrets = AesGcmSecretProtector.fromBase64("k1", Base64.getEncoder().encodeToString(key));
        this.properties = new ManagedAgentProperties();
        this.properties.getHarness().setWorkspaceFilesEnabled(true);
        this.properties.getRuntimeBroker().setEnabled(true);
        this.properties.getRuntimeBroker().setProvisioner("local-process");
        this.properties.getRuntimeBroker().setBoundSessionIsolationClass("session");
        this.properties.getRuntimeBroker().setSessionWorktreesEnabled(true);
        this.properties.getRuntimeBroker().getSsh().setEnabled(true);
        this.properties.getRuntimeBroker().getSsh().setDynamicNodesEnabled(true);

        var nodeStore = new JdbcComputeNodeStore(jdbc, txManager, json, secrets);
        var sshStore = new JdbcSshWorkspaceStore(jdbc, txManager);
        this.connections = new FakeSshConnections();
        this.sshService = new SshWorkspaceService(
                properties, sshStore, nodeStore, connections,
                Clock.fixed(Instant.parse("2026-12-19T12:00:00Z"), ZoneOffset.UTC));
        // Register dynamic node 'build-01'
        this.sshService.registerNode(TENANT, ACTOR, new ComputeNodeRegistry.RegisterCommand(
                "build-01", "Build 01", "dev@10.0.0.21", "/usr/bin/node", "/usr/bin/qwen",
                "/var/lib/qwen-state", List.of("/data/work"), 16, 8, null, null, Map.of()));

        // Seed SSH_LOCAL storage, storage owner, workspace, access, and active session
        String regId = UUID.randomUUID().toString();
        Map<String, Object> identity = Map.of(
                "root", "/data/work/repo",
                "hostId", "host-build-01",
                "device", "100",
                "inode", "200",
                "birthTime", "0");
        String physicalKey = JdbcSshWorkspaceStore.physicalKey(identity);
        String regJson = "{\"nodeId\":\"build-01\",\"platform\":\"linux\",\"qwenVersion\":\"0.30.6\","
                + "\"identity\":{\"root\":\"/data/work/repo\",\"hostId\":\"host-build-01\","
                + "\"device\":\"100\",\"inode\":\"200\",\"birthTime\":\"0\"},"
                + "\"marker\":{\"version\":2,\"tenantId\":\"" + TENANT + "\",\"storageId\":\"" + STORAGE_ID
                + "\",\"root\":\"/data/work/repo\",\"registrationId\":\"" + regId + "\"}}";
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id, registration_state,"
                        + " storage_kind, registration_revision, registration_json, mount_revision,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'REGISTERED', 'SSH_LOCAL', 1, ?, 1, 1, 1)",
                TENANT, STORAGE_ID, ManagedSchemaKeys.identity(physicalKey), regJson);
        jdbc.update("INSERT INTO ma_storage_owner (physical_id, tenant_id, storage_id, mount_host_id,"
                        + " storage_kind, mount_state, mount_revision, mount_registration_id, mount_root, member_count)"
                        + " VALUES (?, ?, ?, 'build-01', 'SSH_LOCAL', 'READY', 1, ?, '/data/work/repo', 0)",
                ManagedSchemaKeys.identity(physicalKey), TENANT, STORAGE_ID, regId);
        byte[] cfgRef = ManagedSchemaKeys.identity("config-1");
        byte[] polRef = ManagedSchemaKeys.identity("policy-1");
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 1, ?, 'Remote Repo', ?, ?, 'ACTIVE', 1, 1)",
                TENANT, WORKSPACE_ID, STORAGE_ID, cfgRef, polRef);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OWNER')",
                TENANT, WORKSPACE_ID, ACTOR);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, workspace_id,"
                        + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                        + " context_revision, workspace_config_ref, workspace_policy_ref,"
                        + " owner_only, owner_actor_key, creator_actor_key, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?, ?,"
                        + " 1, ?, ?, 1, 1)",
                TENANT, SESSION_ID, WORKSPACE_ID, STORAGE_ID, cfgRef, cfgRef, polRef, ACTOR, ACTOR);

        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        registry.configureSsh(properties);
        var guard = mock(WorkspaceStorageGuard.class);
        var files = new LocalWorktreeFiles();
        this.worktreeStore = new JdbcSessionWorktreeStore(jdbc, txManager, registry, guard);
        this.worktreeStore.configureWorktreeFiles(files);

        var execution = mock(WorkspaceExecutionStore.class);
        when(execution.holdForMaintenance(any(), anyString(), anyLong())).thenReturn("step-1");
        var sessions = mock(TurnExecutionStore.class);
        var gitFactory = mock(SessionWorktreeOperations.Factory.class);
        this.worktreeService = new SessionWorktreeService(worktreeStore, execution, properties, sessions);
        this.worktreeService.configureWorktreeFiles(files, gitFactory);
        this.worktreeService.configureSsh(sshService);
    }

    @AfterEach
    void tearDown() {
        worktreeService.stop();
        sshService.close();
    }

    @Test
    void runsFullSshWorktreeLifecycleWithoutTouchingLocalDisk() {
        assertThat(worktreeService.enabled()).isTrue();

        var selection = new WorkspaceSelection(WORKSPACE_ID, ".");
        var location = worktreeStore.source(TENANT, ACTOR, selection);
        assertThat(location.isSsh()).isTrue();
        var plan = worktreeService.preflight(TENANT, ACTOR, selection,
                new SessionWorktreeService.Request("main"));
        assertThat(plan.isSsh()).isTrue();
        assertThat(plan.sshNodeId()).isEqualTo("build-01");
        assertThat(plan.root()).isEqualTo("/data/work/repo");
        assertThat(plan.rootIdentity()).isEqualTo("100:200");

        var options = worktreeService.options(TENANT, ACTOR, selection, null);
        assertThat(options.reason()).isNull();
        assertThat(options.supported()).isTrue();
        assertThat(options.currentBranch()).isEqualTo("main");
        assertThat(options.branches()).containsExactly("main", "release");

        worktreeStore.admit(TENANT, ACTOR, SESSION_ID, plan, location.resolved());

        // Drive PREPARING -> READY over SSH RPC
        var duePrepare = worktreeStore.due();
        assertThat(duePrepare).hasSize(1);
        worktreeService.drive(duePrepare.getFirst());

        var described = worktreeStore.describe(TENANT, SESSION_ID);
        assertThat(described.state()).isEqualTo("ready");
        assertThat(described.branch()).isEqualTo(plan.branch());

        // While session is still ACTIVE, store blocker reports worktree_session_active
        var activeInspect = worktreeService.inspect(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId());
        assertThat(activeInspect.canCleanup()).isFalse();
        assertThat(activeInspect.cleanupBlocker()).isEqualTo("worktree_session_active");

        // Close session; dirty remote worktree surfaces worktree_dirty blocker over SSH
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION_ID);
        connections.cleanupBlocker = "worktree_dirty";
        var dirtyInspect = worktreeService.inspect(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId());
        assertThat(dirtyInspect.canCleanup()).isFalse();
        assertThat(dirtyInspect.cleanupBlocker()).isEqualTo("worktree_dirty");

        // Clear dirty blocker -> cleanup succeeds
        connections.cleanupBlocker = null;
        var cleanInspect = worktreeService.inspect(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId());
        assertThat(cleanInspect.canCleanup()).isTrue();

        worktreeService.cleanup(TENANT, ACTOR, WORKSPACE_ID, plan.worktreeId(), "cleanup-key-1");
        var dueCleanup = worktreeStore.due();
        assertThat(dueCleanup).hasSize(1);
        worktreeService.drive(dueCleanup.getFirst());

        var afterCleanup = worktreeStore.describe(TENANT, SESSION_ID);
        assertThat(afterCleanup.state()).isEqualTo("removed");
        assertThat(connections.operations).contains(
                "worktree-source", "worktree-prepare", "worktree-cleanup-blocker", "worktree-cleanup");
    }

    @Test
    void registersDynamicWorkspacePlatformAndVersionSoWorktreeOptionsWork() throws Exception {
        var operation = sshService.create(TENANT, ACTOR, "build-01", "/data/work/repo2", "Remote Repo 2", "reg-key-1");
        long until = System.nanoTime() + java.time.Duration.ofSeconds(5).toNanos();
        while (!"completed".equals(operation.status()) && System.nanoTime() < until) {
            Thread.sleep(10);
            operation = sshService.get(TENANT, ACTOR, operation.operationId());
        }
        assertThat(operation.status()).withFailMessage("failureCode=" + operation.failureCode()).isEqualTo("completed");
        String storageId = jdbc.queryForObject(
                "SELECT storage_id FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?",
                String.class, TENANT, operation.workspaceId());
        String registrationJson = jdbc.queryForObject(
                "SELECT registration_json FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                String.class, TENANT, storageId);
        assertThat(registrationJson).contains("\"platform\":\"linux\"")
                .contains("\"qwenVersion\":\"0.30.6\"");
        var options = worktreeService.options(TENANT, ACTOR,
                new WorkspaceSelection(operation.workspaceId(), "."), null);
        assertThat(options.supported()).isTrue();
        assertThat(options.reason()).isNull();
    }

    @Test
    void bootstrapWorktreeProtocolFieldsCannotBeOverriddenByPayload() {
        var binding = new ContextBinding(TENANT, WORKSPACE_ID, 1, STORAGE_ID, ".", "cfg", 1);
        sshService.bootstrapWorktree(binding, "worktree-verify", Map.of(
                "operation", "evil",
                "nodeId", "other",
                "protocolVersion", 99,
                "identity", "override",
                "marker", "override"));
        assertThat(connections.lastRequest)
                .containsEntry("operation", "worktree-verify")
                .containsEntry("nodeId", "build-01")
                .containsEntry("protocolVersion", 1);
        assertThat(connections.lastRequest.get("identity")).isNotEqualTo("override");
        assertThat(connections.lastRequest.get("marker")).isNotEqualTo("override");
    }

    private static final class FakeSshConnections implements SshConnections {
        final List<String> operations = new ArrayList<>();
        final Map<String, Object> registeredMarkers = new LinkedHashMap<>();
        Map<String, Object> lastRequest;
        String cleanupBlocker;

        @Override
        public Map<String, Object> bootstrap(SshRuntimeNode node, Map<String, Object> request) {
            lastRequest = request;
            String op = String.valueOf(request.get("operation"));
            operations.add(op);
            return switch (op) {
                case "node-probe" -> Map.of(
                        "platform", "linux",
                        "nodeVersion", "v22.14.0",
                        "qwenVersion", "0.30.6",
                        "cpuCount", 16);
                case "probe" -> {
                    String probeRoot = String.valueOf(request.get("root"));
                    Map<String, Object> probeResult = new LinkedHashMap<>();
                    probeResult.put("platform", "linux");
                    probeResult.put("nodeVersion", "v22.14.0");
                    probeResult.put("qwenVersion", "0.30.6");
                    probeResult.put("identity", Map.of(
                            "root", probeRoot,
                            "hostId", "host-build-01",
                            "device", "100",
                            "inode", probeRoot.endsWith("repo2") ? "201" : "200",
                            "birthTime", "0"));
                    Object registered = registeredMarkers.get(probeRoot);
                    if (registered != null) {
                        probeResult.put("marker", registered);
                    }
                    yield probeResult;
                }
                case "register-storage" -> {
                    if (request.get("marker") instanceof Map<?, ?> marker) {
                        @SuppressWarnings("unchecked")
                        var typed = (Map<String, Object>) marker;
                        Object root = ((Map<?, ?>) request.get("identity")).get("root");
                        if (root != null) {
                            registeredMarkers.put(String.valueOf(root), typed);
                        }
                    }
                    yield Map.of(
                            "identity", request.get("identity"),
                            "marker", request.get("marker"));
                }
                case "worktree-current-branch" -> Map.of("branch", "main");
                case "worktree-source" -> Map.of(
                        "repositoryRelative", ".",
                        "offset", ".",
                        "commonDirectory", "/data/work/repo/.git",
                        "commonIdentity", "100:201",
                        "commit", "0123456789abcdef0123456789abcdef01234567",
                        "branches", List.of("main", "release"));
                case "worktree-prepare" -> {
                    @SuppressWarnings("unchecked")
                    var plan = (Map<String, Object>) request.get("plan");
                    String wtId = String.valueOf(plan.get("worktreeId"));
                    Map<String, Object> result = new LinkedHashMap<>();
                    result.put("gitdir", "/data/work/repo/.git/worktrees/" + wtId);
                    result.put("branch", plan.get("branch"));
                    result.put("target", Map.of(
                            "device", "100",
                            "inode", "300",
                            "canonicalPath", "/data/work/repo/.qwen-managed-worktrees/" + wtId));
                    yield result;
                }
                case "worktree-cleanup-blocker" -> {
                    Map<String, Object> result = new LinkedHashMap<>();
                    result.put("blocker", cleanupBlocker);
                    yield result;
                }
                case "worktree-cleanup" -> Map.of("removed", true);
                default -> Map.of();
            };
        }

        @Override
        public Map<String, Object> upload(SshRuntimeNode node, Map<String, Object> fields) {
            return Map.of();
        }

        @Override
        public void register(RuntimeLease lease, SshRuntimeNode node) {
        }

        @Override
        public void registerDirect(RuntimeLease lease) {
        }

        @Override
        public URI resolveEndpoint(RuntimeLease lease) {
            return URI.create("http://127.0.0.1:41900");
        }

        @Override
        public URI publicationEndpoint(SshRuntimeNode node) {
            return URI.create("http://127.0.0.1:" + node.publicationPort());
        }

        @Override
        public void forget(RuntimeLease lease) {
        }

        @Override
        public void close() {
        }
    }
}
