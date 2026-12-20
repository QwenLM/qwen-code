package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcComputeNodeStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.repository.ComputeNodeStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ComputeNodeRegistryTest {
    private static final String TENANT = "tenant-dynamic";
    private static final String ACTOR = "actor-owner";
    private static final String OTHER_ACTOR = "actor-other";

    private JdbcTemplate jdbc;
    private JdbcComputeNodeStore nodeStore;
    private JdbcSshWorkspaceStore sshWorkspaceStore;
    private ManagedAgentProperties properties;
    private FakeConnections connections;
    private SshWorkspaceService service;

    @BeforeEach
    void setUp() {
        String dbName = "compute-nodes-" + UUID.randomUUID();
        var dataSource = new DriverManagerDataSource(
                "jdbc:h2:mem:" + dbName + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                "sa", "");
        ManagedSchema.initialize(dataSource);
        this.jdbc = new JdbcTemplate(dataSource);
        var txManager = new DataSourceTransactionManager(dataSource);
        var json = new ObjectMapper();
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        var secrets = AesGcmSecretProtector.fromBase64("k1", Base64.getEncoder().encodeToString(key));
        this.nodeStore = new JdbcComputeNodeStore(jdbc, txManager, json, secrets);
        this.sshWorkspaceStore = new JdbcSshWorkspaceStore(jdbc, txManager);
        this.properties = new ManagedAgentProperties();
        this.properties.getHarness().setWorkspaceFilesEnabled(true);
        this.properties.getRuntimeBroker().setEnabled(true);
        this.properties.getRuntimeBroker().setProvisioner("local-process");
        this.properties.getRuntimeBroker().getSsh().setEnabled(true);
        this.properties.getRuntimeBroker().getSsh().setDynamicNodesEnabled(true);
        this.connections = new FakeConnections();
        this.service = new SshWorkspaceService(
                properties, sshWorkspaceStore, nodeStore, connections,
                Clock.fixed(Instant.parse("2026-12-19T12:00:00Z"), ZoneOffset.UTC));
    }

    @Test
    void registersListsUpdatesProbesAndRemovesDynamicNodeWithoutRestart() {
        assertThat(service.configured()).isTrue();
        assertThat(service.list(TENANT, ACTOR).supported()).isTrue();
        assertThat(service.list(TENANT, ACTOR).data()).isEmpty();

        var registered = service.registerNode(TENANT, ACTOR, registerCommand("build-01", "Build Box 01"));
        assertThat(registered.nodeId()).isEqualTo("build-01");
        assertThat(registered.displayName()).isEqualTo("Build Box 01");
        assertThat(registered.source()).isEqualTo("dynamic");
        assertThat(registered.status()).isEqualTo(ComputeNodeStore.STATUS_ONLINE);
        assertThat(registered.transportKind()).isEqualTo(ComputeNodeStore.TRANSPORT_SSH);
        assertThat(registered.maxSessions()).isEqualTo(24);
        assertThat(registered.maxConcurrentTurns()).isEqualTo(12);
        assertThat(registered.telemetry()).containsEntry("platform", "linux")
                .containsEntry("qwenVersion", "0.30.6")
                .containsEntry("cpuCount", 32)
                .containsEntry("rootCount", 1)
                .doesNotContainKey("sshHost");

        // Secret ciphertext persisted; raw sshHost is not stored in plaintext.
        String ciphertext = jdbc.queryForObject(
                "SELECT connection_config_ciphertext FROM ma_runtime_node WHERE tenant_id = ? AND node_id = ?",
                String.class, TENANT, "build-01");
        assertThat(ciphertext).doesNotContain("dev@10.0.0.21");

        // Immediately discoverable by SshWorkspaceService and SshRuntimeProvisioner lookup.
        assertThat(service.list(TENANT, ACTOR).data()).hasSize(1);
        assertThat(service.list(TENANT, OTHER_ACTOR).data()).isEmpty();
        SshRuntimeNode runtimeNode = service.node("build-01");
        assertThat(runtimeNode.sshHost()).isEqualTo("dev@10.0.0.21");
        assertThat(runtimeNode.publicationPort()).isBetween(41300, 41999);

        // Drain + adjust limits; verify evicted when allowedRoots change.
        var drained = service.updateNode(TENANT, ACTOR, new ComputeNodeRegistry.UpdateCommand(
                "build-01", "Build Box 01 (Draining)", ComputeNodeStore.STATUS_DRAINING,
                32, 16, List.of("/data/work", "/data/extra"), Map.of("tier", "fast")));
        assertThat(drained.status()).isEqualTo(ComputeNodeStore.STATUS_DRAINING);
        assertThat(drained.maxSessions()).isEqualTo(32);
        assertThat(connections.evicted).contains("build-01");

        // Probe failure preserves DRAINING status while recording errorCode.
        connections.probeFailure.set(new RuntimeBrokerException(503, "ssh_unreachable", "unreachable", true));
        var failedProbe = service.probeNode(TENANT, ACTOR, "build-01");
        assertThat(failedProbe.status()).isEqualTo(ComputeNodeStore.STATUS_DRAINING);
        assertThat(failedProbe.telemetry()).containsEntry("errorCode", "ssh_unreachable");

        // Online node transitions to OFFLINE on failed probe, and back to ONLINE on recovery.
        service.updateNode(TENANT, ACTOR, new ComputeNodeRegistry.UpdateCommand(
                "build-01", null, ComputeNodeStore.STATUS_ONLINE, null, null, null, null));
        var offline = service.probeNode(TENANT, ACTOR, "build-01");
        assertThat(offline.status()).isEqualTo(ComputeNodeStore.STATUS_OFFLINE);
        connections.probeFailure.set(null);
        var recovered = service.probeNode(TENANT, ACTOR, "build-01");
        assertThat(recovered.status()).isEqualTo(ComputeNodeStore.STATUS_ONLINE);

        // Active SSH_LOCAL storage blocks removal with 409 runtime_node_in_use.
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id, registration_state,"
                        + " storage_kind, registration_revision, registration_json, mount_revision,"
                        + " gmt_create, gmt_modified)"
                        + " VALUES (?, 'st-1', X'01', 'REGISTERED', 'SSH_LOCAL', 1,"
                        + " '{\"nodeId\":\"build-01\"}', 1, 1, 1)",
                TENANT);
        assertThatThrownBy(() -> service.removeNode(TENANT, ACTOR, "build-01"))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("runtime_node_in_use");

        // Once the SSH_LOCAL storage is RETIRED, node removal succeeds.
        jdbc.update("UPDATE ma_storage SET registration_state = 'RETIRED'"
                        + " WHERE tenant_id = ? AND storage_id = 'st-1'",
                TENANT);
        service.removeNode(TENANT, ACTOR, "build-01");
        assertThat(service.list(TENANT, ACTOR).data()).isEmpty();
        assertThat(connections.evicted).contains("build-01");
    }

    @Test
    void enforcesValidationAndStaticNodeImmutability() {
        var staticNode = new SshRuntimeSettings.Node(
                "static-mac", "Static Mac", "mac-alias",
                "/opt/homebrew/bin/node", "/opt/homebrew/bin/qwen", "/var/qwen-state",
                List.of("/Users/dev/work"), 41270, "0.30.6",
                List.of(new SshRuntimeSettings.Access(TENANT, ACTOR)));
        properties.getRuntimeBroker().getSsh().setNodes(List.of(staticNode));
        service = new SshWorkspaceService(
                properties, sshWorkspaceStore, nodeStore, connections,
                Clock.fixed(Instant.parse("2026-12-19T12:00:00Z"), ZoneOffset.UTC));

        // Reserved nodeId 'local' is rejected.
        assertThatThrownBy(() -> service.registerNode(TENANT, ACTOR, registerCommand("local", "Bad")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("invalid_request");

        // Collision with static YAML node fails closed.
        assertThatThrownBy(() -> service.registerNode(TENANT, ACTOR, registerCommand("static-mac", "Dup")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("runtime_node_conflict");

        // Static node cannot be mutated or removed.
        assertThatThrownBy(() -> service.removeNode(TENANT, ACTOR, "static-mac"))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("runtime_node_immutable");

        // Overlapping stateDirectory and allowedRoots fails closed.
        assertThatThrownBy(() -> service.registerNode(TENANT, ACTOR, new ComputeNodeRegistry.RegisterCommand(
                "overlap-01", "Overlap", "host-a", "/usr/bin/node", "/usr/bin/qwen",
                "/data/work/state", List.of("/data/work"), 8, 4, null, null, null)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("invalid_request");

        // Node.js < 22 fails closed.
        connections.nodeVersion = "v20.11.0";
        assertThatThrownBy(() -> service.registerNode(TENANT, ACTOR, registerCommand("old-node", "Old")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("ssh_runtime_node_version_unsupported");
    }

    @Test
    void reservesProbePortBeforePersistingAndCleansUpFailedRegistration() {
        var first = service.registerNode(TENANT, ACTOR, registerCommand("port-01", "Port 01"));
        var second = service.registerNode(TENANT, ACTOR, registerCommand("port-02", "Port 02"));
        int firstPort = nodeStore.find(TENANT, "port-01").orElseThrow().publicationPort();
        int secondPort = nodeStore.find(TENANT, "port-02").orElseThrow().publicationPort();
        assertThat(secondPort).isGreaterThan(firstPort);
        assertThat(connections.probePorts).containsExactly(firstPort, secondPort);

        connections.nodeVersion = "v20.11.0";
        assertThatThrownBy(() -> service.registerNode(TENANT, ACTOR, registerCommand("port-fail", "Port Fail")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("ssh_runtime_node_version_unsupported");
        assertThat(nodeStore.find(TENANT, "port-fail")).isEmpty();
        assertThat(connections.evicted).contains("port-fail");
        connections.nodeVersion = "v22.14.0";
        service.registerNode(TENANT, ACTOR, registerCommand("port-03", "Port 03"));
        int thirdPort = nodeStore.find(TENANT, "port-03").orElseThrow().publicationPort();
        assertThat(thirdPort).isGreaterThan(secondPort);
        assertThat(nodeStore.find(TENANT, "port-03").orElseThrow().publicationPort())
                .isEqualTo(connections.probePorts.getLast());
        assertThat(firstPort).isNotEqualTo(secondPort);
    }

    @Test
    void recordProbePreservesOperatorDrainOrDisableSetDuringProbe() {
        service.registerNode(TENANT, ACTOR, registerCommand("race-drain", "Race Drain"));
        service.registerNode(TENANT, ACTOR, registerCommand("race-disable", "Race Disable"));
        connections.onProbe.set(() -> service.updateNode(TENANT, ACTOR,
                new ComputeNodeRegistry.UpdateCommand(
                        "race-drain", null, ComputeNodeStore.STATUS_DRAINING, null, null, null, null)));
        var drained = service.probeNode(TENANT, ACTOR, "race-drain");
        assertThat(drained.status()).isEqualTo(ComputeNodeStore.STATUS_DRAINING);
        connections.onProbe.set(() -> service.updateNode(TENANT, ACTOR,
                new ComputeNodeRegistry.UpdateCommand(
                        "race-disable", null, ComputeNodeStore.STATUS_DISABLED, null, null, null, null)));
        connections.probeFailure.set(new RuntimeBrokerException(503, "ssh_unreachable", "unreachable", true));
        var disabled = service.probeNode(TENANT, ACTOR, "race-disable");
        assertThat(disabled.status()).isEqualTo(ComputeNodeStore.STATUS_DISABLED);
        assertThat(disabled.telemetry()).containsEntry("errorCode", "ssh_unreachable");
    }

    @Test
    void recordProbeDoesNotRevertReenabledDrainDuringProbe() {
        service.registerNode(TENANT, ACTOR, registerCommand("race-online", "Race Online"));
        service.updateNode(TENANT, ACTOR, new ComputeNodeRegistry.UpdateCommand(
                "race-online", null, ComputeNodeStore.STATUS_DRAINING, null, null, null, null));
        connections.onProbe.set(() -> service.updateNode(TENANT, ACTOR,
                new ComputeNodeRegistry.UpdateCommand(
                        "race-online", null, ComputeNodeStore.STATUS_ONLINE, null, null, null, null)));
        var probed = service.probeNode(TENANT, ACTOR, "race-online");
        assertThat(probed.status()).isEqualTo(ComputeNodeStore.STATUS_ONLINE);
    }

    @Test
    void rejectsNodeIdAlreadyRegisteredInAnotherTenant() {
        service.registerNode(TENANT, ACTOR, registerCommand("shared-01", "Build A"));
        assertThatThrownBy(() -> service.registerNode("tenant-other", "actor-other",
                registerCommand("shared-01", "Build B")))
                .isInstanceOf(ManagedAgentException.class)
                .extracting(error -> ((ManagedAgentException) error).getCode())
                .isEqualTo("runtime_node_conflict");
        assertThat(service.list("tenant-other", "actor-other").data()).isEmpty();
    }

    private static ComputeNodeRegistry.RegisterCommand registerCommand(String id, String name) {
        return new ComputeNodeRegistry.RegisterCommand(
                id, name, "dev@10.0.0.21", "/usr/bin/node", "/usr/bin/qwen",
                "/var/lib/qwen-state", List.of("/data/work"), 24, 12, null, null, Map.of("arch", "x64"));
    }

    private static final class FakeConnections implements SshConnections {
        final List<String> evicted = new ArrayList<>();
        final AtomicReference<RuntimeException> probeFailure = new AtomicReference<>();
        String nodeVersion = "v22.14.0";
        final List<Integer> probePorts = new ArrayList<>();
        final AtomicReference<Runnable> onProbe = new AtomicReference<>();

        @Override
        public Map<String, Object> bootstrap(SshRuntimeNode node, Map<String, Object> request) {
            if ("node-probe".equals(request.get("operation"))) {
                probePorts.add(node.publicationPort());
                Runnable callback = onProbe.getAndSet(null);
                if (callback != null) {
                    callback.run();
                }
            }
            if (probeFailure.get() != null) {
                throw probeFailure.get();
            }
            if ("node-probe".equals(request.get("operation"))) {
                Map<String, Object> result = new LinkedHashMap<>();
                result.put("platform", "linux");
                result.put("nodeVersion", nodeVersion);
                result.put("qwenVersion", "0.30.6");
                result.put("cpuCount", 32);
                result.put("loadAvg1m", 1.5);
                result.put("totalMemBytes", 68_719_476_736L);
                result.put("freeMemBytes", 42_949_672_960L);
                result.put("activeWorkers", 2);
                result.put("roots", List.of(Map.of("path", "/data/work", "freeBytes", 100_000_000_000L)));
                return result;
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
        public void evictNode(String nodeId) {
            evicted.add(nodeId);
        }

        @Override
        public void close() {
        }
    }
}
