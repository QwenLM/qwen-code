package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels;
import com.alibaba.qwen.code.managedagent.contracts.telemetry.ManagedTracer;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionResourceObjects.AllocateRequest;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.SQLException;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ExplicitLockReductionTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TENANT = "lock-tenant";
    private static final String WORKSPACE = "ws-lock";

    private MySqlEmulatingDataSource dataSource;
    private ManagedSchemaJdbcTemplate jdbc;
    private TransactionTemplate transactions;

    @BeforeEach
    void setUp() {
        var h2 = new DriverManagerDataSource("jdbc:h2:mem:explicit-lock-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(h2);
        dataSource = new MySqlEmulatingDataSource(h2);
        jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(dataSource));
    }

    @Test
    void managedConfigStoreUsesShareLock() {
        String session = UUID.randomUUID().toString();
        dataSource.clear();
        assertThat(ManagedConfigStore.blocked(jdbc, TENANT, session)).isFalse();
        assertThat(dataSource.sqls()).singleElement().asString()
                .contains("ma_session_record")
                .contains("FOR SHARE")
                .doesNotContain("FOR UPDATE");

        dataSource.clear();
        ManagedConfigStore.requireOpen(jdbc, TENANT, session);
        assertThat(dataSource.sqls()).singleElement().asString()
                .contains("ma_session_record")
                .contains("FOR SHARE")
                .doesNotContain("FOR UPDATE");
    }

    @Test
    void extensionLaunchFiveArgChecksConfigOpenBeforeReadingSessionPolicy() {
        String session = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id, session_id, domain,"
                + " record_id, revision, record_resource_id, gmt_create, settled_at)"
                + " VALUES ('DOMAIN', ?, ?, ?, 'config_install', ?, 1, 'res-1', 1, NULL)",
                TENANT, WORKSPACE, session, ManagedMcpSettings.RECORD_ID);
        SessionRecord parent = new SessionRecord(TENANT, session, "agent", null, "Parent", "ACTIVE",
                null, null, 0, 0, 0, 0, 0, null, 0,
                new ContextBinding(TENANT, WORKSPACE, 1, "storage", ".", "config", 1),
                "default", WorkspaceToolProfiles.SHELL);
        ObjectNode launch = JSON.createObjectNode()
                .put("version", 1)
                .put("sourcePromptId", "p1")
                .put("approvalMode", "default")
                .put("approvalRevision", 0)
                .put("modelId", "m1")
                .put("modelRevision", 1);
        launch.putObject("modelRoute");
        launch.putNull("skillsRef");
        ObjectNode ext = launch.putObject("extensionAgent")
                .put("configRevision", 1)
                .put("agentName", "helper");
        ext.putObject("bundleRef");
        ext.putObject("pin");
        ext.putObject("contributionsRef");
        ext.putArray("toolNames");

        dataSource.clear();
        assertThatThrownBy(() -> ManagedExtensionAgentLaunch.require(
                jdbc, mock(JdbcManagedExtensionRecordStore.class), parent, launch, null))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code").isEqualTo("session_config_recovery_required");
        assertThat(dataSource.sqls()).noneMatch(sql -> sql.contains("FROM ma_session "));
    }

    @Test
    void requireRuntimeOwnerUsesShareLockOnBindingAndSlot() {
        String capability = ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST;
        var scope = new RuntimeScope(TENANT, WORKSPACE, "1", "/workspace", capability, "session");
        String request = RuntimeRequestKeys.requestKey(new RuntimeProvisionRequest(scope, "parent"));
        jdbc.update("INSERT INTO ma_runtime_slot (request_id, tenant_id, workspace_id, workspace_generation,"
                + " canonical_cwd, capability_digest, isolation_class, isolation_key, provisioner_kind, storage_id,"
                + " last_generation, active_binding_id) VALUES (?, ?, ?, '1', '/workspace', ?,"
                + " 'session', 'parent', 'local-process', 'storage', 1, 'binding')",
                request, TENANT, WORKSPACE, capability);
        jdbc.update("INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id, workspace_id,"
                + " workspace_generation, canonical_cwd, capability_digest, isolation_class, isolation_key, provisioner_kind,"
                + " storage_id, runtime_generation, binding_state, runtime_instance_id, runtime_lease_id,"
                + " attestation_generation, is_drain_requested, operation_generation, record_version, last_active_at)"
                + " VALUES ('binding', ?, ?, ?, ?, '1', '/workspace', ?, 'session', 'parent',"
                + " 'local-process', 'storage', 1, 'READY', 'worker', 'lease', 1, FALSE, 0, 1, 0)",
                request, RuntimeRequestKeys.scopeKey(scope), TENANT, WORKSPACE, capability);
        SessionRecord parent = new SessionRecord(TENANT, "parent", "agent", null, "Parent", "ACTIVE",
                null, null, 0, 0, 0, 0, 0, null, 0,
                new ContextBinding(TENANT, WORKSPACE, 1, "storage", ".", "config", 1),
                "yolo", WorkspaceToolProfiles.SHELL);
        ObjectNode owner = JSON.createObjectNode().put("executionMode", "developer-process-group");
        owner.putObject("runtime").put("bindingId", "binding").put("generation", "1").put("workspaceGeneration", "1");

        dataSource.clear();
        ManagedExtensionAgentLaunch.requireRuntimeOwner(jdbc, parent, owner);
        assertThat(dataSource.sqls()).singleElement().asString()
                .contains("ma_runtime_binding")
                .contains("FOR SHARE")
                .doesNotContain("FOR UPDATE");
    }

    @Test
    void requireMcpSettingsCommitLocksSessionOnceAndUsesShareLocksForIdleChecks() {
        var store = VerificationFixtures.managedAgentStore(jdbc, JSON, Clock.systemUTC(),
                events -> {}, mock(JdbcManagedWorkspaceRegistry.class), new ManagedAgentProperties(), new SdkHarnessRules());
        String session = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status, gmt_create, gmt_modified,"
                + " version, workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                + " context_revision, workspace_config_ref, workspace_policy_ref, approval_mode, tool_profile,"
                + " session_kind, is_plan_enabled)"
                + " VALUES (?, ?, 'qwen-code', 't', 'ACTIVE', 1, 1, 1, ?, 1, ?, '.', ?, 1, 'cfg', 'pol', 'default',"
                + " ?, 'PUBLIC', 0)",
                TENANT, session, WORKSPACE, WORKSPACE,
                JdbcManagedWorkspaceRegistry.descriptorRef("cfg", "pol"), WorkspaceToolProfiles.MCP);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, last_sequence,"
                + " replay_floor_sequence, covered_sequence, gmt_modified) VALUES (?, ?, 'SESSION', '', 0, 0, 0, 1)",
                TENANT, session);

        dataSource.clear();
        transactions.executeWithoutResult(status -> store.requireMcpSettingsCommit(TENANT, WORKSPACE, session));
        List<String> sqls = dataSource.sqls();
        assertThat(sqls.stream().filter(sql -> sql.contains("FROM ma_session ") && sql.contains("FOR UPDATE")).toList())
                .hasSize(1);
        assertThat(sqls).noneMatch(sql -> sql.contains("SELECT is_plan_enabled FROM ma_session"));
        assertThat(sqls.stream().filter(sql -> sql.contains("FOR SHARE")).toList()).hasSize(5);
        assertThat(sqls.stream().filter(sql -> sql.contains("FROM ma_turn")
                || sql.contains("FROM ma_session_record")
                || sql.contains("FROM ma_operation")
                || sql.contains("FROM ma_request_receipt")).toList())
                .allMatch(sql -> sql.contains("FOR SHARE") && !sql.contains("FOR UPDATE"));

        jdbc.update("UPDATE ma_session SET is_plan_enabled = 1, selected_approval_mode = 'default',"
                + " approval_revision = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, session);
        assertThatThrownBy(() -> transactions.executeWithoutResult(
                status -> store.requireMcpSettingsCommit(TENANT, WORKSPACE, session)))
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("Plan mode");
    }

    @Test
    void retirementJournalIdleCheckUsesShareLockWhileLifecycleCheckKeepsUpdateLock() {
        String session = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id, session_id, harness_session_id, head_kind,"
                + " state, phase, writer_generation, journal_revision, committed_sequence, activation_epoch,"
                + " compacted_through_revision, gmt_create, gmt_modified)"
                + " VALUES (?, ?, ?, ?, 'MANAGED_SESSION', 'ACTIVE', 'OPEN', 1, 0, 0, 0, 0, 1, 1)",
                TENANT, WORKSPACE, session, session);

        dataSource.clear();
        JdbcWorkspaceLifecycleStore.requireIdleJournalForRetirement(jdbc, JSON, TENANT, session);
        assertThat(dataSource.sqls().stream().filter(sql -> sql.contains("ma_session_head")).toList())
                .isNotEmpty()
                .allMatch(sql -> sql.contains("FOR SHARE") && !sql.contains("FOR UPDATE"));

        dataSource.clear();
        JdbcWorkspaceLifecycleStore.requireIdleJournal(jdbc, JSON, TENANT, session);
        assertThat(dataSource.sqls().stream().filter(sql -> sql.contains("ma_session_head")).toList())
                .isNotEmpty()
                .allMatch(sql -> sql.contains("FOR UPDATE"));
    }

    @Test
    void sessionResourceObjectsContendedFinalizeUsesShareLock() {
        var settings = new ManagedAgentProperties();
        settings.getSessionResources().setEnabled(true);
        String session = UUID.randomUUID().toString();
        var objects = new InMemoryObjectStore(() -> jdbc.update(
                "UPDATE ma_resource SET state = 'PUBLISHED' WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                TENANT, session, "res-1"));
        var store = new JdbcSessionResourceObjects(jdbc, objects, settings);
        byte[] payload = new byte[ManagedSessionStoreModels.inlineResourceBytes("managed-resource") + 1];
        String digest = DigestUtils.sha256Hex(payload);
        var request = new AllocateRequest(WORKSPACE, "writer", 1L, "res-1", "managed-resource", 1, payload.length, digest);
        store.allocate(TENANT, session, request);
        store.upload(TENANT, session, "res-1", payload);

        // Concurrent finalize flips state to PUBLISHED while OSS bytes are read, forcing updated == 0 -> findAllocation(lock=true).
        dataSource.clear();
        store.finalize(TENANT, session, "res-1");
        assertThat(dataSource.sqls().stream().filter(sql -> sql.contains("FROM ma_resource")).toList())
                .anyMatch(sql -> sql.contains("FOR SHARE"))
                .noneMatch(sql -> sql.contains("FOR UPDATE"));
    }

    @Test
    void sideQueryStageAvoidsExclusiveLockOnResourceAndVerifiesReplayAndConflict() {
        var workspaces = mock(JdbcManagedWorkspaceRegistry.class);
        var sideQueries = new ManagedSideQueryStore(jdbc, JSON, new SdkHarnessRules(),
                workspaces, mock(ManagedSessionModelConfigs.class),
                new DataSourceTransactionManager(dataSource), ManagedTracer.NOOP);
        String session = UUID.randomUUID().toString();
        when(workspaces.isSessionOwner(TENANT, "actor", session)).thenReturn(true);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, title, status, gmt_create, gmt_modified,"
                + " version, approval_mode, tool_profile, session_kind, creator_actor_key,"
                + " is_publication_retention_registered, retirement_generation)"
                + " VALUES (?, ?, 'qwen-code', 't', 'ACTIVE', 1, 1, 1, 'default', 'none', 'PUBLIC', 'actor', 1, 0)",
                TENANT, session);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, last_sequence,"
                + " replay_floor_sequence, covered_sequence, gmt_modified) VALUES (?, ?, 'SESSION', '', 0, 0, 0, 1)",
                TENANT, session);
        jdbc.update("INSERT INTO ma_read_lease (lease_id, tenant_id, session_id, retirement_generation, expires_at)"
                + " VALUES ('lease-1', ?, ?, 0, 9999999999999)", TENANT, session);
        String queryId = UUID.randomUUID().toString();
        String token = "t".repeat(32);
        var claim = new ManagedSideQueryModels.Claim("inst", "boot", 1L, token);
        String scope = ManagedIdentityRefs.actorScopeRef(TENANT, session, "actor");
        jdbc.update("INSERT INTO ma_side_query (query_id, tenant_id, session_id, actor_id, actor_scope_ref, kind,"
                + " trigger_kind, question, state, source_json, private_history_json, model_config_digest,"
                + " processing_version, claim_instance_id, claim_boot_id, claim_generation, claim_token_hash,"
                + " read_lease_id, read_deadline_at, deadline_at, gmt_create, gmt_modified)"
                + " VALUES (?, ?, ?, 'actor', ?, 'btw', 'manual', 'q', 'preparing',"
                + " '{\"journalRevision\":0,\"committedSequence\":0,\"lastCommitDigest\":null,\"completedTurnSequence\":0,"
                + "\"contentVersion\":\"v0\",\"completedUserTurnCount\":0,\"mainInputBoundary\":0}',"
                + " '[]', 'digest', 1, 'inst', 'boot', 1, ?, 'lease-1', 9999999999999, 9999999999999, 1, 1)",
                queryId, TENANT, session,
                ManagedSchemaKeys.identity(scope),
                ManagedSchemaKeys.key(token));

        byte[] payload = "{\"format\":\"qwen-side-query-input/1\"}".getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(payload);
        var resource = new CommitResource("sq-res-1", "managed-side-query-input", 1, payload.length, digest,
                Base64.getEncoder().encodeToString(payload));

        dataSource.clear();
        transactions.executeWithoutResult(status -> sideQueries.stage(TENANT, session, queryId, claim, resource));
        assertThat(dataSource.sqls().stream().filter(sql -> sql.contains("FROM ma_resource ")).toList())
                .noneMatch(sql -> sql.contains("FOR UPDATE"));

        dataSource.clear();
        transactions.executeWithoutResult(status -> sideQueries.stage(TENANT, session, queryId, claim, resource));
        assertThat(dataSource.sqls().stream().filter(sql -> sql.contains("FROM ma_resource ")).toList())
                .anyMatch(sql -> sql.contains("FOR SHARE"))
                .noneMatch(sql -> sql.contains("FOR UPDATE"));
        assertThat(dataSource.sqls().stream().filter(sql -> sql.contains("FROM ma_resource_ref")).toList())
                .anyMatch(sql -> sql.contains("FOR SHARE"))
                .noneMatch(sql -> sql.contains("FOR UPDATE"));

        byte[] other = "{\"format\":\"changed\"}".getBytes(StandardCharsets.UTF_8);
        var conflicting = new CommitResource("sq-res-1", "managed-side-query-input", 1, other.length,
                DigestUtils.sha256Hex(other), Base64.getEncoder().encodeToString(other));
        assertThatThrownBy(() -> transactions.executeWithoutResult(
                status -> sideQueries.stage(TENANT, session, queryId, claim, conflicting)))
                .isInstanceOf(ManagedAgentException.class)
                .extracting("code").isEqualTo("side_query_resource_conflict");
    }

    private static final class InMemoryObjectStore implements ToolPublicationObjectStore {
        private final Map<String, byte[]> blobs = new ConcurrentHashMap<>();
        private final Runnable onOpen;

        InMemoryObjectStore(Runnable onOpen) {
            this.onOpen = onOpen;
        }

        @Override
        public void putIfAbsent(String key, byte[] bytes) {
            blobs.putIfAbsent(key, bytes.clone());
        }

        @Override
        public InputStream open(String key) {
            byte[] bytes = blobs.get(key);
            if (bytes == null) {
                throw new IllegalStateException("Missing " + key);
            }
            if (onOpen != null) {
                onOpen.run();
            }
            return new ByteArrayInputStream(bytes);
        }

        @Override
        public InputStream openRange(String key, long offset, long length, Runnable guard) {
            guard.run();
            return open(key);
        }

        @Override
        public void deleteIfPresent(String key) {
            blobs.remove(key);
        }

        @Override
        public void validateConfiguration() {
        }
    }

    /** Reports MySQL metadata to exercise FOR SHARE generation while delegating execution to H2. */
    private static final class MySqlEmulatingDataSource extends DelegatingDataSource {
        private final List<String> sqls = new ArrayList<>();

        MySqlEmulatingDataSource(DataSource delegate) {
            super(delegate);
        }

        synchronized void clear() {
            sqls.clear();
        }

        synchronized List<String> sqls() {
            return List.copyOf(sqls);
        }

        private synchronized void record(String sql) {
            sqls.add(sql);
        }

        @Override
        public Connection getConnection() throws SQLException {
            return wrap(super.getConnection());
        }

        @Override
        public Connection getConnection(String username, String password) throws SQLException {
            return wrap(super.getConnection(username, password));
        }

        private Connection wrap(Connection delegate) {
            return (Connection) Proxy.newProxyInstance(
                    Connection.class.getClassLoader(),
                    new Class<?>[] {Connection.class},
                    (proxy, method, args) -> {
                        if ("getMetaData".equals(method.getName())) {
                            return wrapMetaData(delegate.getMetaData());
                        }
                        if ("prepareStatement".equals(method.getName()) && args != null && args.length > 0
                                && args[0] instanceof String sql) {
                            record(sql);
                            Object[] rewritten = args.clone();
                            rewritten[0] = rewriteForH2(sql);
                            return invoke(delegate, method, rewritten);
                        }
                        return invoke(delegate, method, args);
                    });
        }

        private static DatabaseMetaData wrapMetaData(DatabaseMetaData delegate) {
            return (DatabaseMetaData) Proxy.newProxyInstance(
                    DatabaseMetaData.class.getClassLoader(),
                    new Class<?>[] {DatabaseMetaData.class},
                    (proxy, method, args) -> "getDatabaseProductName".equals(method.getName())
                            ? "MySQL" : invoke(delegate, method, args));
        }

        private static String rewriteForH2(String sql) {
            return sql.toUpperCase(Locale.ROOT).contains(" FOR SHARE")
                    ? sql.replace(" FOR SHARE", " FOR UPDATE") : sql;
        }

        private static Object invoke(Object target, Method method, Object[] args) throws Throwable {
            try {
                return method.invoke(target, args);
            } catch (InvocationTargetException error) {
                throw error.getCause();
            }
        }
    }
}
