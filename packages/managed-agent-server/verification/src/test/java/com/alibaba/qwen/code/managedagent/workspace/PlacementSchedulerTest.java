package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcComputeNodeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspacePoolStore;
import com.alibaba.qwen.code.managedagent.repository.ComputeNodeStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspacePoolStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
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
import java.util.concurrent.ConcurrentHashMap;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class PlacementSchedulerTest {
    private static final String TENANT = "tenant-pool";
    private static final String ACTOR = "actor-owner";
    private static final String POOL_WS = "ws-pool";

    private JdbcTemplate jdbc;
    private JdbcComputeNodeStore nodeStore;
    private JdbcWorkspacePoolStore poolStore;
    private ManagedAgentProperties properties;
    private FakeConnections connections;
    private SshWorkspaceService sshService;
    private PlacementScheduler scheduler;
    private ComputeNodeProbeScheduler probeScheduler;

    @BeforeEach
    void setUp() {
        var dataSource = new DriverManagerDataSource(
                "jdbc:h2:mem:pool-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "");
        ManagedSchema.initialize(dataSource);
        this.jdbc = new JdbcTemplate(dataSource);
        var txManager = new DataSourceTransactionManager(dataSource);
        var json = new ObjectMapper();
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        var secrets = AesGcmSecretProtector.fromBase64("k1", Base64.getEncoder().encodeToString(key));
        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-20T10:00:00Z"), ZoneOffset.UTC);

        this.properties = new ManagedAgentProperties();
        this.properties.getHarness().setWorkspaceFilesEnabled(true);
        this.properties.getRuntimeBroker().setEnabled(true);
        this.properties.getRuntimeBroker().setProvisioner("local-process");
        this.properties.getRuntimeBroker().getSsh().setEnabled(true);
        this.properties.getRuntimeBroker().getSsh().setDynamicNodesEnabled(true);
        this.properties.getRuntimeBroker().getSsh().setNodes(List.of(new SshRuntimeSettings.Node(
                "static-01", "Static 01", "static-host",
                "/usr/bin/node", "/usr/bin/qwen", "/var/lib/qwen-static",
                List.of("/data/static"), 41700, "0.30.6",
                List.of(new SshRuntimeSettings.Access(TENANT, ACTOR)))));

        this.nodeStore = new JdbcComputeNodeStore(jdbc, txManager, json, secrets);
        this.poolStore = new JdbcWorkspacePoolStore(jdbc, txManager, json);
        var sshStore = new JdbcSshWorkspaceStore(jdbc, txManager);
        this.connections = new FakeConnections();
        this.sshService = new SshWorkspaceService(properties, sshStore, nodeStore, connections, fixedClock);
        var workspaces = new JdbcManagedWorkspaceRegistry(jdbc);
        workspaces.configureSsh(properties);

        this.scheduler = new PlacementScheduler(poolStore, nodeStore, workspaces, fixedClock);
        this.scheduler.configureSsh(sshService);
        this.scheduler.configureLimits(
                PlacementScheduler.DEFAULT_MIN_FREE_MEM_BYTES,
                PlacementScheduler.DEFAULT_MIN_FREE_DISK_BYTES,
                PlacementScheduler.DEFAULT_PROBE_FRESHNESS_MS,
                PlacementScheduler.DEFAULT_FETCH_MIN_INTERVAL_MS,
                2,
                2);
        this.probeScheduler = new ComputeNodeProbeScheduler(properties, nodeStore, sshService, fixedClock);

        // Register 2 dynamic remote compute nodes
        sshService.registerNode(TENANT, ACTOR, registerCmd("build-01", 2, 2));
        sshService.registerNode(TENANT, ACTOR, registerCmd("build-02", 2, 2));

        // Seed workspaces for pool, local, build-01, build-02
        seedLocalWorkspace(POOL_WS, "st-pool");
        seedLocalWorkspace("ws-local", "st-local");
        seedSshWorkspace("ws-build-01", "st-build-01", "build-01", "/data/work/repo");
        seedSshWorkspace("ws-build-02", "st-build-02", "build-02", "/data/work/repo");

        scheduler.bindMember(TENANT, ACTOR, new PlacementScheduler.BindCommand(
                POOL_WS, WorkspacePoolStore.LOCAL_NODE_ID, "ws-local", null, 80));
        scheduler.bindMember(TENANT, ACTOR, new PlacementScheduler.BindCommand(
                POOL_WS, "build-01", "ws-build-01", "https://example.com/repo.git", 200));
        scheduler.bindMember(TENANT, ACTOR, new PlacementScheduler.BindCommand(
                POOL_WS, "build-02", "ws-build-02", "https://example.com/repo.git", 150));
    }

    @AfterEach
    void tearDown() {
        sshService.close();
    }

    @Test
    void distributesBurstSessionsAcrossNodesAndRefusesWhenExhausted() {
        // 3 nodes x maxSessions=2 => capacity for 6 sessions total.
        Map<String, Integer> chosenCounts = new LinkedHashMap<>();
        for (int i = 1; i <= 6; i++) {
            var decision = scheduler.select(TENANT, ACTOR, POOL_WS).orElseThrow();
            chosenCounts.merge(decision.selectedNodeId(), 1, Integer::sum);
            String storageId = switch (decision.selectedWorkspaceId()) {
                case "ws-local" -> "st-local";
                case "ws-build-01" -> "st-build-01";
                case "ws-build-02" -> "st-build-02";
                default -> throw new IllegalStateException();
            };
            seedActiveSession("sess-" + i, decision.selectedWorkspaceId(), storageId);
        }
        assertThat(chosenCounts).containsEntry("build-01", 2)
                .containsEntry("build-02", 2)
                .containsEntry("local", 2);

        // 7th session fails closed with 503 compute_node_capacity_exhausted
        assertThatThrownBy(() -> scheduler.select(TENANT, ACTOR, POOL_WS))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(ex -> {
                    var mae = (ManagedAgentException) ex;
                    assertThat(mae.getStatus()).isEqualTo(503);
                    assertThat(mae.getCode()).isEqualTo("compute_node_capacity_exhausted");
                    assertThat(mae.getMessage()).contains("full");
                });
    }

    @Test
    void honorsDrainingOfflineDebouncingAndMirrorFetchThrottling() {
        // Drain build-01 -> scheduler picks build-02 (weight 150 > local 80)
        sshService.updateNode(TENANT, ACTOR, new ComputeNodeRegistry.UpdateCommand(
                "build-01", null, ComputeNodeStore.STATUS_DRAINING, null, null, null, null));
        var resolved1 = scheduler.resolveForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "main");
        assertThat(resolved1.workspaceId()).isEqualTo("ws-build-02");
        assertThat(connections.fetchCalls).isEqualTo(1);

        // Immediate second resolve skips redundant mirror-fetch within fetchMinIntervalMs
        var resolved2 = scheduler.resolveForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "main");
        assertThat(resolved2.workspaceId()).isEqualTo("ws-build-02");
        assertThat(connections.fetchCalls).isEqualTo(1);

        // Background probe 3-strike debounce on build-02:
        // strikes 1 & 2 keep ONLINE; strike 3 marks OFFLINE; recovery restores ONLINE (preserving build-01 DRAINING).
        connections.failingNodes.put("build-02", new RuntimeBrokerException(503, "ssh_unreachable", "down", true));
        probeScheduler.probeAllOnce();
        assertThat(nodeStore.find(TENANT, "build-02").orElseThrow().status()).isEqualTo(ComputeNodeStore.STATUS_ONLINE);
        probeScheduler.probeAllOnce();
        assertThat(nodeStore.find(TENANT, "build-02").orElseThrow().status()).isEqualTo(ComputeNodeStore.STATUS_ONLINE);
        probeScheduler.probeAllOnce();
        assertThat(nodeStore.find(TENANT, "build-02").orElseThrow().status())
                .isEqualTo(ComputeNodeStore.STATUS_OFFLINE);
        assertThat(nodeStore.find(TENANT, "build-01").orElseThrow().status())
                .isEqualTo(ComputeNodeStore.STATUS_DRAINING);

        // With build-01 DRAINING and build-02 OFFLINE, auto-placement falls cleanly to local
        var fallbackLocal = scheduler.select(TENANT, ACTOR, POOL_WS).orElseThrow();
        assertThat(fallbackLocal.selectedNodeId()).isEqualTo(WorkspacePoolStore.LOCAL_NODE_ID);

        // Once build-02 recovers, background probe restores ONLINE automatically
        connections.failingNodes.remove("build-02");
        probeScheduler.probeAllOnce();
        assertThat(nodeStore.find(TENANT, "build-02").orElseThrow().status()).isEqualTo(ComputeNodeStore.STATUS_ONLINE);
        assertThat(nodeStore.find(TENANT, "build-01").orElseThrow().status())
                .isEqualTo(ComputeNodeStore.STATUS_DRAINING);
    }

    @Test
    void enforcesActorNodeAuthorizationOnBindAndPoolMembershipProtectionOnRemove() {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, 'actor-other', 'OPERATOR')",
                TENANT, POOL_WS);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'ws-build-01', 'actor-other', 'OPERATOR')",
                TENANT);
        assertThatThrownBy(() -> scheduler.select(TENANT, "actor-unauthorized", POOL_WS))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(ex -> ((ManagedAgentException) ex).getCode())
                .isEqualTo("workspace_not_found");
        assertThatThrownBy(() -> scheduler.bindMember(TENANT, ACTOR,
                new PlacementScheduler.BindCommand(POOL_WS, "missing-node", "ws-build-01", null, 100)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(ex -> ((ManagedAgentException) ex).getCode())
                .isEqualTo("runtime_node_not_found");
        assertThatThrownBy(() -> scheduler.bindMember(TENANT, ACTOR,
                new PlacementScheduler.BindCommand(POOL_WS, "static-01", "ws-local", null, 100)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(ex -> ((ManagedAgentException) ex).getCode())
                .isEqualTo("runtime_node_unsupported");
        assertThatThrownBy(() -> scheduler.bindMember(TENANT, "actor-other",
                new PlacementScheduler.BindCommand(POOL_WS, "build-01", "ws-build-01", null, 100)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(ex -> ((ManagedAgentException) ex).getCode())
                .isEqualTo("runtime_node_forbidden");

        jdbc.update("UPDATE ma_storage SET registration_state = 'RETIRED'"
                        + " WHERE tenant_id = ? AND storage_id = 'st-build-01'",
                TENANT);
        assertThatThrownBy(() -> sshService.removeNode(TENANT, ACTOR, "build-01"))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(ex -> ((ManagedAgentException) ex).getCode())
                .isEqualTo("runtime_node_in_use");

        scheduler.unbindMember(TENANT, ACTOR, POOL_WS, "build-01");
        sshService.removeNode(TENANT, ACTOR, "build-01");
        assertThat(nodeStore.find(TENANT, "build-01")).isEmpty();
    }

    @Test
    void rejectsReaderRoleForPoolMutations() {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, 'actor-reader', 'READER')",
                TENANT, POOL_WS);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, 'ws-local', 'actor-reader', 'READER')",
                TENANT);
        assertThatThrownBy(() -> scheduler.unbindMember(TENANT, "actor-reader", POOL_WS, "build-01"))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(ex -> ((ManagedAgentException) ex).getCode())
                .isEqualTo("workspace_forbidden");
        assertThatThrownBy(() -> scheduler.bindMember(TENANT, "actor-reader",
                new PlacementScheduler.BindCommand(POOL_WS, "build-02", "ws-local", null, 100)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(ex -> ((ManagedAgentException) ex).getCode())
                .isEqualTo("workspace_forbidden");
    }

    @Test
    void retriesFailedMirrorSyncWithoutUnbinding() {
        scheduler.configureLimits(
                PlacementScheduler.DEFAULT_MIN_FREE_MEM_BYTES,
                PlacementScheduler.DEFAULT_MIN_FREE_DISK_BYTES,
                PlacementScheduler.DEFAULT_PROBE_FRESHNESS_MS,
                0L,
                2,
                2);
        connections.fetchFailure = new RuntimeBrokerException(503, "ssh_unreachable", "down", true);
        assertThatThrownBy(() -> scheduler.resolveForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "main"))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(ex -> ((ManagedAgentException) ex).getCode())
                .isEqualTo("mirror_fetch_failed");
        assertThat(poolStore.find(TENANT, POOL_WS, "build-01").orElseThrow().mirrorState())
                .isEqualTo(WorkspacePoolStore.MIRROR_SYNC_FAILED);
        connections.fetchFailure = null;
        int callsBefore = connections.fetchCalls;
        var resolved = scheduler.resolveForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "main");
        assertThat(resolved.workspaceId()).isEqualTo("ws-build-01");
        var placed = scheduler.placeForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "main");
        assertThat(placed.poolWorkspaceId()).isEqualTo(POOL_WS);
        assertThat(placed.nodeId()).isEqualTo("build-01");
        assertThat(placed.selection().workspaceId()).isEqualTo("ws-build-01");
        assertThat(placed.maxSessions()).isEqualTo(2);
        assertThat(placed.maxTurns()).isEqualTo(2);
        assertThat(placed.mirrorSyncEnabled()).isTrue();
        assertThat(connections.mirrorFetchRequests).isNotEmpty();
        assertThat(connections.mirrorFetchRequests.getLast()).doesNotContainKey("baseRef");
        assertThat(connections.fetchCalls).isGreaterThan(callsBefore);
        assertThat(poolStore.find(TENANT, POOL_WS, "build-01").orElseThrow().mirrorState())
                .isEqualTo(WorkspacePoolStore.MIRROR_READY);
    }

    @Test
    void doesNotRetryMirrorFetchForDisabledNode() {
        scheduler.configureLimits(
                PlacementScheduler.DEFAULT_MIN_FREE_MEM_BYTES,
                PlacementScheduler.DEFAULT_MIN_FREE_DISK_BYTES,
                PlacementScheduler.DEFAULT_PROBE_FRESHNESS_MS,
                0L,
                2,
                2);
        connections.fetchFailure = new RuntimeBrokerException(503, "ssh_unreachable", "down", true);
        assertThatThrownBy(() -> scheduler.resolveForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "main"))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(poolStore.find(TENANT, POOL_WS, "build-01").orElseThrow().mirrorState())
                .isEqualTo(WorkspacePoolStore.MIRROR_SYNC_FAILED);
        connections.fetchFailure = null;
        sshService.updateNode(TENANT, ACTOR, new ComputeNodeRegistry.UpdateCommand(
                "build-01", null, ComputeNodeStore.STATUS_DISABLED, null, null, null, null));
        int build01Fetches = connections.fetchCallsByNode.getOrDefault("build-01", 0);
        var resolved = scheduler.resolveForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "main");
        assertThat(resolved.workspaceId()).isEqualTo("ws-build-02");
        assertThat(connections.fetchCallsByNode.getOrDefault("build-01", 0))
                .isEqualTo(build01Fetches);
        assertThat(poolStore.find(TENANT, POOL_WS, "build-01").orElseThrow().mirrorState())
                .isEqualTo(WorkspacePoolStore.MIRROR_SYNC_FAILED);
    }

    @Test
    void missingBranchDoesNotFailMirrorAndLocalMembersDisableRemoteDefaultResolution() {
        scheduler.configureLimits(
                PlacementScheduler.DEFAULT_MIN_FREE_MEM_BYTES,
                PlacementScheduler.DEFAULT_MIN_FREE_DISK_BYTES,
                PlacementScheduler.DEFAULT_PROBE_FRESHNESS_MS,
                0L,
                2,
                2);
        var placed = scheduler.placeForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "missing-branch");
        assertThat(placed.selection().workspaceId()).isEqualTo("ws-build-01");
        assertThat(placed.mirrorSyncEnabled()).isTrue();
        assertThat(connections.mirrorFetchRequests).isNotEmpty();
        assertThat(connections.mirrorFetchRequests.getLast()).doesNotContainKey("baseRef");
        assertThat(poolStore.find(TENANT, POOL_WS, "build-01").orElseThrow().mirrorState())
                .isEqualTo(WorkspacePoolStore.MIRROR_READY);
        assertThat(scheduler.resolveForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "main").workspaceId())
                .isEqualTo("ws-build-01");

        sshService.updateNode(TENANT, ACTOR, new ComputeNodeRegistry.UpdateCommand(
                "build-01", null, ComputeNodeStore.STATUS_DRAINING, null, null, null, null));
        sshService.updateNode(TENANT, ACTOR, new ComputeNodeRegistry.UpdateCommand(
                "build-02", null, ComputeNodeStore.STATUS_DRAINING, null, null, null, null));
        var localPlaced = scheduler.placeForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "main");
        assertThat(localPlaced.selection().workspaceId()).isEqualTo("ws-local");
        assertThat(localPlaced.mirrorSyncEnabled()).isFalse();
    }

    @Test
    void memberRefreshSucceedsWithoutDefaultBranchAndWorktreeSourceDecidesPerRequest() {
        scheduler.configureLimits(
                PlacementScheduler.DEFAULT_MIN_FREE_MEM_BYTES,
                PlacementScheduler.DEFAULT_MIN_FREE_DISK_BYTES,
                PlacementScheduler.DEFAULT_PROBE_FRESHNESS_MS,
                0L,
                2,
                2);
        connections.remoteDefaultUnresolved = true;
        var placed = scheduler.placeForWorktree(
                TENANT, ACTOR, new WorkspaceSelection(POOL_WS, "."), "release");
        assertThat(placed.nodeId()).isEqualTo("build-01");
        assertThat(connections.mirrorFetchRequests).isNotEmpty();
        assertThat(connections.mirrorFetchRequests.getLast()).doesNotContainKey("baseRef");
        assertThat(poolStore.find(TENANT, POOL_WS, "build-01").orElseThrow().mirrorState())
                .isEqualTo(WorkspacePoolStore.MIRROR_READY);

        var binding = new ContextBinding(
                TENANT, "ws-build-01", 1, "st-build-01", ".", "default", 1);
        Map<String, Object> explicit = sshService.bootstrapWorktree(binding, "worktree-source",
                Map.of("baseRef", "release", "preferRemoteRef", true));
        assertThat(explicit.get("commit")).isEqualTo("release-commit");
        assertThatThrownBy(() -> sshService.bootstrapWorktree(binding, "worktree-source",
                Map.of("preferRemoteRef", true)))
                .isInstanceOf(RuntimeBrokerException.class)
                .extracting(ex -> ((RuntimeBrokerException) ex).getCode())
                .isEqualTo("worktree_remote_default_unresolved");
        assertThat(poolStore.find(TENANT, POOL_WS, "build-01").orElseThrow().mirrorState())
                .isEqualTo(WorkspacePoolStore.MIRROR_READY);
    }

    @Test
    void rejectsBindingWorkspaceHostedOnAnotherNode() {
        assertThatThrownBy(() -> scheduler.bindMember(TENANT, ACTOR,
                new PlacementScheduler.BindCommand(POOL_WS, "build-02", "ws-build-01", null, 100)))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(ex -> {
                    var mae = (ManagedAgentException) ex;
                    assertThat(mae.getStatus()).isEqualTo(409);
                    assertThat(mae.getCode()).isEqualTo("workspace_node_mismatch");
                });
        assertThatThrownBy(() -> scheduler.bindMember(TENANT, ACTOR,
                new PlacementScheduler.BindCommand(POOL_WS, "build-01", "ws-local", null, 100)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(ex -> ((ManagedAgentException) ex).getCode())
                .isEqualTo("workspace_node_mismatch");
    }

    private static ComputeNodeRegistry.RegisterCommand registerCmd(String id, int maxSessions, int maxTurns) {
        return new ComputeNodeRegistry.RegisterCommand(
                id, id, "dev@10.0.0.21", "/usr/bin/node", "/usr/bin/qwen",
                "/var/lib/qwen-state", List.of("/data/work"), maxSessions, maxTurns, null, null, Map.of());
    }

    private void seedLocalWorkspace(String wsId, String storageId) {
        byte[] phys = ManagedSchemaKeys.identity("local:" + storageId);
        byte[] cfg = ManagedSchemaKeys.identity("config-1");
        byte[] pol = ManagedSchemaKeys.identity("policy-1");
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id, registration_state,"
                        + " storage_kind, registration_revision, registration_json, mount_revision,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'REGISTERED', 'LOCAL', 1, '{}', 1, 1, 1)",
                TENANT, storageId, phys);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE', 1, 1)",
                TENANT, wsId, storageId, wsId, cfg, pol);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OWNER')",
                TENANT, wsId, ACTOR);
    }

    private void seedSshWorkspace(String wsId, String storageId, String nodeId, String root) {
        String regId = UUID.randomUUID().toString();
        Map<String, Object> identity = Map.of(
                "root", root, "hostId", "host-" + nodeId, "device", "100", "inode", "200", "birthTime", "0");
        byte[] phys = ManagedSchemaKeys.identity(JdbcSshWorkspaceStore.physicalKey(identity));
        String regJson = "{\"nodeId\":\"" + nodeId + "\",\"platform\":\"linux\",\"qwenVersion\":\"0.30.6\","
                + "\"identity\":{\"root\":\"" + root + "\",\"hostId\":\"host-" + nodeId + "\","
                + "\"device\":\"100\",\"inode\":\"200\",\"birthTime\":\"0\"},"
                + "\"marker\":{\"version\":2,\"tenantId\":\"" + TENANT + "\",\"storageId\":\"" + storageId
                + "\",\"root\":\"" + root + "\",\"registrationId\":\"" + regId + "\"}}";
        byte[] cfg = ManagedSchemaKeys.identity("config-1");
        byte[] pol = ManagedSchemaKeys.identity("policy-1");
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id, registration_state,"
                        + " storage_kind, registration_revision, registration_json, mount_revision,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'REGISTERED', 'SSH_LOCAL', 1, ?, 1, 1, 1)",
                TENANT, storageId, phys, regJson);
        jdbc.update("INSERT INTO ma_storage_owner (physical_id, tenant_id, storage_id, mount_host_id,"
                        + " storage_kind, mount_state, mount_revision, mount_registration_id, mount_root, member_count)"
                        + " VALUES (?, ?, ?, ?, 'SSH_LOCAL', 'READY', 1, ?, ?, 0)",
                phys, TENANT, storageId, nodeId, regId, root);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE', 1, 1)",
                TENANT, wsId, storageId, wsId, cfg, pol);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OWNER')",
                TENANT, wsId, ACTOR);
    }

    private void seedActiveSession(String sessionId, String wsId, String storageId) {
        byte[] cfg = ManagedSchemaKeys.identity("config-1");
        byte[] pol = ManagedSchemaKeys.identity("policy-1");
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, workspace_id,"
                        + " workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                        + " context_revision, workspace_config_ref, workspace_policy_ref,"
                        + " owner_only, owner_actor_key, creator_actor_key, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'qwen-code', 'ACTIVE', ?, 1, ?, '.', ?, 1, ?, ?,"
                        + " 1, ?, ?, 1, 1)",
                TENANT, sessionId, wsId, storageId, cfg, cfg, pol, ACTOR, ACTOR);
    }

    private static final class FakeConnections implements SshConnections {
        final Map<String, RuntimeException> failingNodes = new ConcurrentHashMap<>();
        final List<String> ops = new ArrayList<>();
        final Map<String, Integer> fetchCallsByNode = new LinkedHashMap<>();
        final List<Map<String, Object>> mirrorFetchRequests = new ArrayList<>();
        int fetchCalls;
        RuntimeException fetchFailure;
        boolean remoteDefaultUnresolved;

        @Override
        public Map<String, Object> bootstrap(SshRuntimeNode node, Map<String, Object> request) {
            RuntimeException failure = failingNodes.get(node.nodeId());
            if (failure != null) {
                throw failure;
            }
            String op = String.valueOf(request.get("operation"));
            if ("mirror-fetch".equals(op) && fetchFailure != null) {
                throw fetchFailure;
            }
            ops.add(node.nodeId() + ":" + op);
            if ("node-probe".equals(op)) {
                Map<String, Object> result = new LinkedHashMap<>();
                result.put("platform", "linux");
                result.put("nodeVersion", "v22.14.0");
                result.put("qwenVersion", "0.30.6");
                result.put("cpuCount", 32);
                result.put("loadAvg1m", 1.0);
                result.put("totalMemBytes", 68_719_476_736L);
                result.put("freeMemBytes", 48_000_000_000L);
                result.put("activeWorkers", 0);
                result.put("roots", List.of(Map.of("path", "/data/work", "freeBytes", 200_000_000_000L)));
                return result;
            }
            if ("mirror-fetch".equals(op)) {
                fetchCalls += 1;
                fetchCallsByNode.merge(node.nodeId(), 1, Integer::sum);
                mirrorFetchRequests.add(new LinkedHashMap<>(request));
                return Map.of("fetched", true);
            }
            if ("worktree-source".equals(op)) {
                boolean explicit = request.get("baseRef") instanceof String baseRef && !baseRef.isBlank();
                if (remoteDefaultUnresolved && !explicit) {
                    throw new RuntimeBrokerException(503, "worktree_remote_default_unresolved",
                            "Remote default branch could not be determined.", true);
                }
                if (remoteDefaultUnresolved) {
                    return Map.of(
                            "repositoryRelative", ".",
                            "offset", ".",
                            "commonDirectory", ".git",
                            "commonIdentity", "100:200",
                            "commit", "release-commit",
                            "branches", List.of("main", "release"));
                }
            }
            return Map.of();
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
