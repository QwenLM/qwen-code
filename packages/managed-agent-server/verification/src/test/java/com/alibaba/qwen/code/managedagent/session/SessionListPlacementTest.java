package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.api.WebShellAgentController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellListRequest;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.support.StaticListableBeanFactory;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Clock;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

@EnabledOnOs({OS.LINUX, OS.MAC})
class SessionListPlacementTest {
    protected DataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:list-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    @Test
    void listsLocalShellSessionsWithBoundedPlacementReads(@TempDir Path temp) throws Exception {
        var raw = dataSource();
        ManagedSchema.initialize(raw);
        var ledger = new Issue13181QueryBudgetTest.QueryLedger(raw);
        Thread caller = Thread.currentThread();
        var source = new DelegatingDataSource(ledger.dataSource()) {
            @Override
            public Connection getConnection() throws SQLException {
                // The embedded Broker also polls for background runs on its own thread.
                return Thread.currentThread() == caller ? super.getConnection() : raw.getConnection();
            }
        };
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var tx = new TransactionTemplate(manager);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        var config = properties.getRuntimeBroker();
        config.setToken("test-broker");
        config.setProvisioner("local-process");
        config.setWorkspaceId("");
        config.setWorkspaceGeneration("1");
        config.setWorkspaceCwd(Files.createDirectory(temp.resolve("cwd")).toRealPath().toString());
        config.setIsolationClass("session");
        config.setDurableLocalProcess(true);
        config.setTrustedLocalRebootRecovery(false);
        config.setStateDirectory(temp.toRealPath().resolve("state").toString());
        config.setNodeExecutable("node");
        config.setWorkerEntry("worker.js");
        config.setToolMeasurements(true);
        config.setWebTerminal(true);
        config.setVerifiedWorkspaceRecoveryEnabled(true);
        config.setWorkspaceCreationRoot(Files.createDirectory(temp.resolve("roots")).toRealPath().toString());
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var guard = new WorkspaceStorageGuard(jdbc, manager, properties,
                path -> new StorageIdentityReader.Identity(path.toString(), "host", "dev", path.getFileName().toString().substring(0, 16), "birth"));
        var json = new ObjectMapper();
        var clock = Clock.systemUTC();
        var creation = new WorkspaceCreationStore(jdbc, manager, guard, registry, properties, json, clock);
        var store = VerificationFixtures.managedAgentStore(jdbc, json, clock, ignored -> {}, registry, properties, new SdkHarnessRules());
        var harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(harness.supportsLifecycle(WorkspaceToolProfiles.SHELL)).thenReturn(true);
        when(harness.supportsApprovalSelection()).thenReturn(true);
        when(harness.supportsPlanMode()).thenReturn(true);
        var service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class), harness, registry, new SdkHarnessRules());
        var actions = new ManagedActionService(service, new JdbcManagedActionStore(jdbc, store),
                mock(ManagedExtensionRecordStore.class), mock(ActionResponseCoordinator.class),
                new RequestDigests(), clock, json);
        var controller = new WebShellAgentController(service, actions, null, null, null, null, null);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var actor = new TenantContext("tenant", "actor");
        try (var ssh = new SshWorkspaceService(properties, new JdbcSshWorkspaceStore(jdbc, manager), null, clock);
                var broker = new EmbeddedRuntimeBroker(store, properties, bindings, new JdbcRuntimeSessionRepository(source),
                        new JdbcToolExecutionRepository(source), new JdbcWorkspaceExecutionStore(jdbc, manager, guard),
                        null, null, jdbc, manager, ssh, null, null)) {
            service.setRuntimeWarmer(broker);
            service.configureTerminal(properties);
            var resolver = broker.workspaceRuntimeResolver();
            service.configureTerminalPlacement(new StaticListableBeanFactory(Map.of("resolver", resolver))
                    .getBeanProvider(WorkspaceRuntimeResolver.class));
            String ready = null;
            String questionSession = null;
            for (int i = 0; i < 21; i++) {
                String key = "item-" + i;
                String workspace = creation.create("tenant", "actor", key, key).workspaceId();
                String id = tx.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant").actorId("actor").idempotencyKey(key).requestDigest("digest").agentId("qwen-code")
                        .selection(new WorkspaceSelection(workspace, ".")).build()).sessionId());
                jdbc.update("UPDATE ma_session SET tool_profile = ?, gmt_create = ? WHERE session_id = ?", WorkspaceToolProfiles.SHELL, i + 1, id);
                if (i == 19) {
                    questionSession = id;
                    jdbc.update("INSERT INTO ma_session_record (tenant_id,workspace_id,session_id,record_kind,domain,record_id,"
                            + " action_id,revision,action_version,state,options_json,gmt_create)"
                            + " VALUES ('tenant',?,?,'ACTION','action','q1','q1',1,1,'requested',?,1)",
                            workspace, id, "{\"v\":4,\"expiresAt\":9007199254740991,\"questions\":[\"private\"]}");
                }
                if (i == 20) {
                    ready = id;
                    var scope = new RuntimeScope("tenant", "workspace", "1", config.getWorkspaceCwd(),
                            WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST, "session");
                    var binding = bindings.findOrCreate(new RuntimeProvisionRequest(scope, id));
                    jdbc.update("UPDATE ma_runtime_binding SET binding_state = 'READY' WHERE binding_id = ?", binding.getBindingId());
                }
            }
            ledger.reset();
            var small = controller.list(actor, new WebShellListRequest(null, 2, null));
            long count = ledger.total();
            assertThat(ledger.count("left join ma_session_record", "action_decision")).isOne();
            assertThat(ledger.rows("left join ma_session_record", "action_decision")).isEqualTo(2);
            assertThat(small.data()).hasSize(2);
            assertThat(small.data().getLast().sessionId()).isEqualTo(questionSession);
            ledger.reset();
            var page = controller.list(actor, new WebShellListRequest(null, null, null));
            long total = ledger.total();
            assertThat(ledger.count("left join ma_session_record", "action_decision")).isOne();
            assertThat(ledger.rows("left join ma_session_record", "action_decision")).isEqualTo(20);
            assertThat(ledger.count("from ma_runtime_binding", "isolation_key in")).isOne();
            assertThat(ledger.count("from ma_request_receipt", "receipt_key in")).isOne();
            assertThat(page.data()).hasSize(20).startsWith(small.data().getFirst(), small.data().getLast());
            assertThat(page.hasMore()).isTrue();
            assertThat(page.data().getFirst().sessionId()).isEqualTo(ready);
            assertThat(page.data().getFirst().capabilities().terminal()).isTrue();
            for (var row : page.data()) {
                assertThat(row.capabilities().workspaceTurns()).isTrue();
                assertThat(json.valueToTree(row).at("/capabilities/actionQueryBatch").asBoolean()).isTrue();
                assertThat(row.capabilities().sessionClose()).isTrue();
                assertThat(row.capabilities().sessionDelete()).isTrue();
                assertThat(row.capabilities().userShell()).isEqualTo(row.sessionId().equals(ready));
                assertThat(row.pendingApproval()).isFalse();
                boolean hasQuestion = row.sessionId().equals(questionSession);
                assertThat(row.pendingQuestion()).isEqualTo(hasQuestion);
                assertThat(row).isEqualTo(service.getWebShellSessionMetadata("tenant", "actor", row.sessionId())
                        .withAttention(false, hasQuestion));
            }
            assertThat(total).isEqualTo(count).isLessThanOrEqualTo(40);
            var request = new WebShellListRequest(null, null, null);
            assertThat(controller.list(new TenantContext("tenant", "other"), request).data()).isEmpty();
            assertThat(controller.list(new TenantContext("other", "actor"), request).data()).isEmpty();
            assertThat(jdbc.update("UPDATE ma_runtime_binding SET is_drain_requested = 1 WHERE isolation_key = ?", ready)).isOne();
            assertThat(controller.list(actor, request).data().getFirst().capabilities().terminal()).isFalse();
            jdbc.update("UPDATE ma_runtime_binding SET is_drain_requested = 0 WHERE isolation_key = ?", ready);
            boolean h2;
            try (var connection = raw.getConnection()) {
                h2 = "H2".equals(connection.getMetaData().getDatabaseProductName());
            }
            for (int i = 0; i < (h2 ? 100 : 2); i++) {
                var scope = new RuntimeScope("tenant", "history-" + i, "1", config.getWorkspaceCwd(),
                        WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST, "session");
                bindings.findOrCreate(new RuntimeProvisionRequest(scope, ready));
            }
            var newest = jdbc.queryForObject("SELECT MAX(binding_id) FROM ma_runtime_binding WHERE isolation_key = ?",
                    String.class, ready);
            jdbc.update("UPDATE ma_runtime_binding SET binding_state = 'READY' WHERE isolation_key = ?", ready);
            jdbc.update("UPDATE ma_runtime_binding SET is_drain_requested = 1 WHERE binding_id = ?", newest);
            ledger.reset();
            assertThat(controller.list(actor, request).data().getFirst().capabilities().terminal()).isFalse();
            assertThat(ledger.count("from ma_runtime_binding", "isolation_key in")).isOne();
            if (h2) {
                assertThat(ledger.rows("from ma_runtime_binding", "isolation_key in", "order by binding_id limit 100"))
                        .isEqualTo(101);
            }
            jdbc.update("UPDATE ma_runtime_binding SET is_drain_requested = 0 WHERE binding_id = ?", newest);
            assertThat(controller.list(actor, request).data().getFirst().capabilities().terminal()).isTrue();
            jdbc.update("UPDATE ma_workspace_access SET role = 'READER' WHERE actor_id = ?", "actor");
            ledger.reset();
            var reader = controller.list(actor, request);
            assertThat(reader.data()).hasSize(20);
            assertThat(ledger.count("from ma_runtime_binding", "isolation_key in")).isZero();
            assertThat(ledger.count("from ma_request_receipt", "receipt_key in")).isZero();
            assertThat(reader.data().getFirst().capabilities().terminal()).isFalse();
            assertThat(reader.data().getFirst().capabilities().workspaceTurns()).isFalse();
            assertThat(reader.data().getFirst().pendingApproval()).isFalse();
            assertThat(reader.data().getFirst().pendingQuestion()).isFalse();
            assertThat(reader.data().getFirst()).isEqualTo(
                    service.getWebShellSessionMetadata("tenant", "actor", ready).withAttention(false, false));
        }
    }
}
