package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSession;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedMcpSettings;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Verifies O(1) SQL query budgets for {@code listWebShellSessions}, {@code listPublicSessions},
 * and caught-up {@code findEvents} reads across mixed child-lineage, MCP, and agent-definition pages.
 */
class ManagedSessionListQueryBudgetTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final RequestDigests DIGESTS = new RequestDigests();

    @Test
    void webShellAndPublicSessionListsUseConstantQueryCountAcrossPageSizes() throws Exception {
        PageAudit small = auditMixedPage(1);
        PageAudit large = auditMixedPage(3);

        assertThat(small.webShellSessions).hasSize(7);
        assertThat(large.webShellSessions).hasSize(21);
        assertThat(large.webShellQueries).isEqualTo(small.webShellQueries);
        assertThat(large.webShellDefinitionQueries).isEqualTo(1);
        assertThat(large.webShellMcpQueries).isEqualTo(1);
        assertThat(large.webShellReceiptQueries).isEqualTo(1);
        assertThat(large.webShellLineageQueries).isEqualTo(2);

        assertThat(small.publicSessions).hasSize(7);
        assertThat(large.publicSessions).hasSize(21);
        assertThat(large.publicQueries).isEqualTo(small.publicQueries);
        assertThat(large.publicReceiptQueries).isEqualTo(1);
        assertThat(large.publicLineageQueries).isEqualTo(1);
    }

    @Test
    void idleFindEventsSkipsPublicEventScanWhenCaughtUp() {
        Fixture fixture = new Fixture();
        String tenant = UUID.randomUUID().toString();
        String sessionId = fixture.store.insertSessionCommand(tenant,
                "CREATE_SESSION", "idle-" + UUID.randomUUID(), "digest",
                "qwen-code", null, "idle", List.of(), null).sessionId();
        fixture.store.appendPublicEventIfAbsent(tenant, sessionId, "turn-1",
                "test.progress", Map.of("step", 1), false, "src-1");
        long lastSequence = fixture.store.requireSession(tenant, sessionId).lastSequence();

        fixture.ledger.reset();
        assertThat(fixture.store.findEvents(tenant, sessionId, lastSequence, 100)).isEmpty();
        assertThat(fixture.ledger.total()).isEqualTo(1L);
        assertThat(fixture.ledger.count("from ma_public_event")).isZero();

        fixture.ledger.reset();
        var trailing = fixture.store.findEvents(tenant, sessionId, lastSequence - 1, 100);
        assertThat(trailing).hasSize(1);
        assertThat(trailing.getFirst().sequence()).isEqualTo(lastSequence);
        assertThat(fixture.ledger.count("from ma_public_event")).isEqualTo(1L);

        assertThatThrownBy(() -> fixture.store.findEvents(tenant, "missing-session", 0, 100))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("session_not_found");
                });
    }

    @Test
    void planModeSupportedSessionsEnforcesTenantIsolation() {
        Fixture fixture = new Fixture();
        String tenantA = UUID.randomUUID().toString();
        String tenantB = UUID.randomUUID().toString();
        fixture.createWorkspace(tenantA);
        fixture.createWorkspace(tenantB);
        String sessionA = fixture.createWorkspaceSession(tenantA, "qwen-code");
        String sessionB = fixture.createWorkspaceSession(tenantB, "qwen-code");
        // Mark tenantB's session as a child; tenantA's session remains a root.
        fixture.jdbc.update("UPDATE ma_session SET parent_session_id = 'parent-b', root_session_id = 'parent-b',"
                + " parent_child_run_id = 'run-b', child_depth = 1 WHERE tenant_id = ? AND session_id = ?",
                tenantB, sessionB);

        var recordA = fixture.store.requireSession(tenantA, sessionA);
        var recordB = fixture.store.requireSession(tenantB, sessionB);
        assertThat(fixture.store.planModeSupportedSessions(List.of(recordA, recordB)))
                .containsExactly(sessionA);
    }

    @Test
    void planModeSupportedSessionsSeparatesTenantsSharingOneSessionId() {
        Fixture fixture = new Fixture();
        String tenantA = UUID.randomUUID().toString();
        String tenantB = UUID.randomUUID().toString();
        fixture.createWorkspace(tenantA);
        fixture.createWorkspace(tenantB);
        String shared = fixture.createWorkspaceSession(tenantA, "qwen-code");
        String tenantBSession = fixture.createWorkspaceSession(tenantB, "qwen-code");
        // uk_ma_session_business_key is (tenant_id, session_id), so both tenants may
        // carry this id. Rename the stream row too: requireSession LEFT JOINs it and
        // refuses a Session whose stream row is missing.
        fixture.jdbc.update("UPDATE ma_session SET session_id = ? WHERE tenant_id = ? AND session_id = ?",
                shared, tenantB, tenantBSession);
        fixture.jdbc.update("UPDATE ma_event_stream SET session_id = ? WHERE tenant_id = ? AND session_id = ?",
                shared, tenantB, tenantBSession);
        fixture.jdbc.update("UPDATE ma_session SET parent_session_id = 'parent-b', root_session_id = 'parent-b',"
                + " parent_child_run_id = 'run-b', child_depth = 1 WHERE tenant_id = ? AND session_id = ?",
                tenantB, shared);

        var recordA = fixture.store.requireSession(tenantA, shared);
        var recordB = fixture.store.requireSession(tenantB, shared);
        // tenantA's root stays supported; tenantB's child row must not leak across the
        // tenant predicate and demote tenantA's root to a child.
        assertThat(fixture.store.planModeSupportedSessions(List.of(recordA, recordB)))
                .containsExactly(shared);
        assertThat(fixture.store.planModeSupportedSessions(List.of(recordB, recordA)))
                .containsExactly(shared);
        // Both records carry one id, so the set above cannot say which tenant was
        // accepted. Query tenantB alone: its child row must support nothing, which
        // also fails if the roots filter is inverted to accept children.
        assertThat(fixture.store.planModeSupportedSessions(List.of(recordB))).isEmpty();
    }

    private PageAudit auditMixedPage(int repeats) throws Exception {
        Fixture fixture = new Fixture();
        String tenant = UUID.randomUUID().toString();
        fixture.createWorkspace(tenant);
        String cleanAgent = fixture.createDefinition(tenant, "agent-clean", Map.of(
                "model", Map.of(),
                "instructions", "",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-shell/1")),
                "permission_policy", Map.of("approval_mode", "default")));
        String hookAgent = fixture.createDefinition(tenant, "agent-hooks", Map.of(
                "model", Map.of(),
                "instructions", "",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-shell/1")),
                "permission_policy", Map.of("approval_mode", "default"),
                "hook_catalog", Map.of(
                        "catalog_id", "review",
                        "catalog_revision", 1,
                        "definition_digest", "c".repeat(64))));
        String mcpAgent = fixture.createDefinition(tenant, "agent-mcp", Map.of(
                "model", Map.of(),
                "instructions", "",
                "tools", List.of(Map.of("type", "hosted_profile", "profile", "hosted-workspace-shell/1")),
                "permission_policy", Map.of("approval_mode", "default"),
                "mcp_servers", List.of(Map.of(
                        "server_id", "docs",
                        "server_revision", 1,
                        "definition_digest", "a".repeat(64)))));

        Map<String, String> kinds = new HashMap<>();
        for (int round = 0; round < repeats; round++) {
            String plainRoot = fixture.createWorkspaceSession(tenant, "qwen-code");
            kinds.put(plainRoot, "plain_root");

            String child = fixture.createWorkspaceSession(tenant, "qwen-code");
            fixture.jdbc.update("UPDATE ma_session SET parent_session_id = ?, root_session_id = ?,"
                    + " parent_child_run_id = ?, child_depth = 1 WHERE tenant_id = ? AND session_id = ?",
                    plainRoot, plainRoot, "run-" + round, tenant, child);
            kinds.put(child, "child");

            String extPkgRoot = fixture.createWorkspaceSession(tenant, "qwen-code");
            fixture.jdbc.update("UPDATE ma_request_receipt SET operation = ? WHERE namespace = 'SESSION_CREATE_ACTOR'"
                    + " AND tenant_id = ? AND session_id = ? AND state = 'COMPLETED'",
                    SessionQueryStore.EXTERNAL_PACKAGE_SESSION_CREATION, tenant, extPkgRoot);
            kinds.put(extPkgRoot, "ext_pkg_root");

            String mcpSettingsRoot = fixture.createWorkspaceSession(tenant, "qwen-code");
            fixture.insertValidMcpSettings(tenant, mcpSettingsRoot);
            kinds.put(mcpSettingsRoot, "mcp_settings_root");

            String cleanDefRoot = fixture.createWorkspaceSession(tenant, cleanAgent);
            kinds.put(cleanDefRoot, "clean_def_root");

            String hookDefRoot = fixture.createWorkspaceSession(tenant, hookAgent);
            kinds.put(hookDefRoot, "hook_def_root");

            String mcpDefRoot = fixture.createWorkspaceSession(tenant, mcpAgent);
            kinds.put(mcpDefRoot, "mcp_def_root");
        }
        fixture.jdbc.update("UPDATE ma_session SET public_child_agents_version = 1 WHERE tenant_id = ?", tenant);

        fixture.ledger.reset();
        List<WebShellSession> webShell = fixture.service.listWebShellSessions(tenant, "actor", null, 50).data();
        long webShellQueries = fixture.ledger.total();
        long webShellDef = fixture.ledger.count("from ma_agent_definition");
        long webShellMcp = fixture.ledger.count("from ma_session_record r left join ma_resource u");
        long webShellReceipt = fixture.ledger.count("from ma_request_receipt");
        long webShellLineage = fixture.ledger.count("parent_session_id is not null");

        for (WebShellSession row : webShell) {
            String kind = kinds.get(row.sessionId());
            boolean isChild = "child".equals(kind);
            boolean expectPlan = "plain_root".equals(kind)
                    || "ext_pkg_root".equals(kind)
                    || "clean_def_root".equals(kind);
            boolean expectChildAgents = !isChild && !"ext_pkg_root".equals(kind);
            assertThat(row.planModeSupported()).as("planMode for %s", kind).isEqualTo(expectPlan);
            assertThat(row.capabilities().childAgents()).as("childAgents for %s", kind).isEqualTo(expectChildAgents);
            assertThat(row.capabilities().workspaceTurns()).as("workspaceTurns for %s", kind).isEqualTo(!isChild);
            assertThat(row.capabilities().approvalModeChange()).as("approvalChange for %s", kind).isEqualTo(!isChild);
        }

        fixture.ledger.reset();
        List<PublicSession> publicPage = fixture.service.listPublicSessions(tenant, "actor", null, 50).data();
        long publicQueries = fixture.ledger.total();
        long publicReceipt = fixture.ledger.count("from ma_request_receipt");
        long publicLineage = fixture.ledger.count("parent_session_id is not null");
        for (PublicSession row : publicPage) {
            String kind = kinds.get(row.id());
            boolean expectChildAgents = !"child".equals(kind) && !"ext_pkg_root".equals(kind);
            assertThat(row.capabilities().childAgents()).as("public childAgents for %s", kind)
                    .isEqualTo(expectChildAgents);
        }
        return new PageAudit(webShell, publicPage, webShellQueries, webShellDef, webShellMcp,
                webShellReceipt, webShellLineage, publicQueries, publicReceipt, publicLineage);
    }

    private record PageAudit(
            List<WebShellSession> webShellSessions,
            List<PublicSession> publicSessions,
            long webShellQueries,
            long webShellDefinitionQueries,
            long webShellMcpQueries,
            long webShellReceiptQueries,
            long webShellLineageQueries,
            long publicQueries,
            long publicReceiptQueries,
            long publicLineageQueries) {
    }

    private static final class Fixture {
        final Issue13181QueryBudgetTest.QueryLedger ledger;
        final JdbcTemplate jdbc;
        final TransactionTemplate tx;
        final JdbcManagedAgentDefinitionStore definitions;
        final ManagedAgentStore store;
        final ManagedAgentService service;
        final HarnessConnector harness = mock(HarnessConnector.class);

        Fixture() {
            JdbcDataSource raw = new JdbcDataSource();
            raw.setURL("jdbc:h2:mem:budget-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
            Flyway.configure().dataSource(raw).locations("classpath:db/managed-schema").load().migrate();
            ledger = new Issue13181QueryBudgetTest.QueryLedger(raw);
            jdbc = new ManagedSchemaJdbcTemplate(ledger.dataSource());
            tx = new TransactionTemplate(new DataSourceTransactionManager(ledger.dataSource()));
            JdbcManagedWorkspaceRegistry registry = new JdbcManagedWorkspaceRegistry(jdbc);
            definitions = new JdbcManagedAgentDefinitionStore(jdbc, DIGESTS);
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getHarness().setWorkspaceFilesEnabled(true);
            properties.getHarness().setWorkspaceShellEnabled(true);
            properties.setDefinitionToolProfiles(List.of("hosted-workspace-shell/1", "hosted-workspace-files/1"));
            store = VerificationFixtures.managedAgentStore(jdbc, JSON, Clock.systemUTC(), ignored -> {},
                    registry, properties, new SdkHarnessRules(), definitions, null);
            when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
            when(harness.supportsApprovalSelection()).thenReturn(true);
            when(harness.supportsAgentDefinitionApprovalSelection()).thenReturn(true);
            when(harness.supportsPlanMode()).thenReturn(true);
            when(harness.supportsPublicChildAgents()).thenReturn(true);
            service = new ManagedAgentService(store, DIGESTS, mock(HarnessCoordinator.class),
                    harness, registry, new SdkHarnessRules());
        }

        void createWorkspace(String tenant) {
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES (?, 'workspace', 1, 'storage',"
                    + " 'Workspace', ?, ?, 'ACTIVE')",
                    tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, 'workspace', ?, 'OPERATOR')",
                    tenant, "actor".getBytes(StandardCharsets.UTF_8));
        }

        String createDefinition(String tenant, String agentId, Map<String, Object> body) throws Exception {
            String json = JSON.writeValueAsString(body);
            String digest = DIGESTS.digest(body).substring("sha256:".length());
            tx.executeWithoutResult(status -> definitions.create(
                    tenant, "def-" + agentId + "-" + UUID.randomUUID(), "req-" + agentId,
                    agentId, digest, json, 1L));
            return agentId;
        }

        String createWorkspaceSession(String tenant, String agentId) {
            return tx.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor")
                    .idempotencyKey("sess-" + UUID.randomUUID())
                    .requestDigest("digest")
                    .agentId(agentId)
                    .selection(new WorkspaceSelection("workspace", "."))
                    .build())).sessionId();
        }

        void insertValidMcpSettings(String tenant, String sessionId) throws Exception {
            String operationId = UUID.randomUUID().toString();
            String actorKey = "a".repeat(64);
            String serverDigest = "b".repeat(64);
            Map<String, Object> serverPin = Map.of(
                    "serverId", "srv-1",
                    "serverRevision", 1,
                    "definitionDigest", serverDigest,
                    "state", "enabled");
            Map<String, Object> commandServer = Map.of(
                    "serverId", "srv-1",
                    "serverRevision", 1,
                    "definitionDigest", serverDigest);
            Map<String, Object> body = new HashMap<>();
            body.put("kind", "hosted-mcp-settings");
            body.put("schemaVersion", 1);
            body.put("revision", 1);
            body.put("previousRecordRef", null);
            body.put("operationId", operationId);
            body.put("command", Map.of(
                    "operationId", operationId,
                    "actorKey", actorKey,
                    "action", "add",
                    "serverId", "srv-1",
                    "expectedRevision", 0,
                    "server", commandServer));
            body.put("servers", List.of(serverPin));
            byte[] bytes = JSON.writeValueAsBytes(body);
            String sha = DigestUtils.sha256Hex(bytes);
            String resourceId = "res-mcp-" + sessionId;
            jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind,"
                    + " schema_version, byte_length, sha256, storage_kind, inline_bytes, state, gmt_create)"
                    + " VALUES (?, 'workspace', ?, ?, 'managed-config_install', 1, ?, ?, 'MYSQL_INLINE', ?,"
                    + " 'REFERENCED', 1)",
                    tenant, sessionId, resourceId, bytes.length, sha, bytes);
            jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id,"
                    + " revision, record_resource_id, gmt_create, record_kind)"
                    + " VALUES (?, 'workspace', ?, ?, ?, 1, ?, 1, 'DOMAIN')",
                    tenant, sessionId, ManagedMcpSettings.DOMAIN, ManagedMcpSettings.RECORD_ID, resourceId);
        }
    }
}
