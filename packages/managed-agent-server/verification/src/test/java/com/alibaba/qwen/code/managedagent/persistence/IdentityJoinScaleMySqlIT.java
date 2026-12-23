package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.model.StoreModels.AcceptanceVerdict;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ParkedOperation;
import com.alibaba.qwen.code.managedagent.persistence.evidence.CancelEvidence;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;

import javax.sql.DataSource;

import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

/** Identity joins and per-Turn lookups keep their index once a Session's history grows. */
class IdentityJoinScaleMySqlIT {
    @Test
    void recordResourceJoinUsesTheWholeResourceKey() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new CapturingJdbc(database.source(), "LEFT JOIN ma_resource u");
            var resources = new ArrayList<Object[]>();
            for (int index = 0; index < 2000; index++) {
                resources.add(new Object[] {"resource-" + index});
            }
            jdbc.batchUpdate("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id, kind, schema_version,"
                    + " byte_length, sha256, storage_kind, inline_bytes, state, gmt_create) VALUES ('tenant', 'workspace',"
                    + " 'session', ?, 'managed-mcp', 1, 2, 'digest', 'MYSQL_INLINE', X'7b7d', 'REFERENCED', 1)", resources);
            var records = new ArrayList<Object[]>();
            for (int index = 0; index < 5; index++) {
                records.add(new Object[] {"record-" + index, "resource-" + index * 100, index});
            }
            jdbc.batchUpdate("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                    + " record_resource_id, gmt_create) VALUES ('tenant', 'workspace', 'session', 'mcp_configuration', ?, 1, ?, ?)",
                    records);
            jdbc.execute("ANALYZE TABLE ma_resource, ma_session_record");

            assertThat(ManagedExtensionQueries.mcpRefs(jdbc, "tenant", "session", 10)).hasSize(5)
                    .allSatisfy(ref -> assertThat(ref.path("kind").asText()).isEqualTo("managed-mcp"));
            JsonNode plan = jsonPlan(jdbc, jdbc.captured);
            assertThat(usedKeyParts(plan, "u")).as(plan.toString()).contains("resource_id");
        }
    }

    @Test
    void settledChildRunCheckUsesTheWholeRecordKey() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new ManagedSchemaJdbcTemplate(database.source());
            var records = new ArrayList<Object[]>();
            String[] domains = {"child_run", "task", "mcp_configuration", "model_context"};
            for (int index = 0; index < 2000; index++) {
                records.add(new Object[] {domains[index % domains.length], "run-" + index, index});
            }
            jdbc.batchUpdate("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                    + " record_resource_id, gmt_create, settled_at) VALUES ('tenant', 'workspace', 'parent', ?, ?, 1,"
                    + " 'resource', ?, 1)", records);
            jdbc.execute("ANALYZE TABLE ma_session_record");

            Object[] arguments = {"tenant", "parent", "run-1000", "run-1000"};
            assertThat(jdbc.queryForList(ManagedRuntimeRetentionGuard.SETTLED_CHILD_RUN_SQL, Integer.class, arguments))
                    .containsExactly(1);
            JsonNode plan = jsonPlan(jdbc, new Query(ManagedRuntimeRetentionGuard.SETTLED_CHILD_RUN_SQL, arguments));
            assertThat(usedKeyParts(plan, "ma_session_record")).as(plan.toString()).contains("domain", "record_id");
        }
    }

    @Test
    void artifactPageDoesNotScanTheSessionToolResults() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new CapturingJdbc(database.source(), "FROM ma_artifact a JOIN ma_operation r");
            String scope = JdbcManagedToolResultStore.scope("tenant", "session");
            var operations = new ArrayList<Object[]>();
            for (int index = 0; index < 2000; index++) {
                String id = "result-" + index;
                operations.add(new Object[] {ManagedIdentityRefs.operationRef("TOOL_RESULT_PROJECTION", "tenant", "SESSION",
                        "session", "call-" + index, id), ManagedSchemaKeys.identity("session"), id,
                        ManagedSchemaKeys.identity("call-" + index)});
            }
            jdbc.batchUpdate("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id,"
                    + " tenant_id, workspace_id, session_id, target_kind, target_id, request_json, request_digest, phase, state,"
                    + " gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, 'TOOL_RESULT_PROJECTION', ?, 'tenant', 'workspace',"
                    + " 'session', 'TOOL_EXECUTION', ?, '{}', 'digest', 'PROJECTED', 'READY', 1, 1)", operations);
            var artifacts = new ArrayList<Object[]>();
            for (int index = 0; index < 5; index++) {
                artifacts.add(new Object[] {"artifact-" + index, "result-" + index * 100, scope, index + 1});
            }
            jdbc.batchUpdate("INSERT INTO ma_artifact (artifact_id, result_id, scope_ref, descriptor_json, publication_id,"
                    + " binding_json, manifest_ref_json, stream_id, creation_sequence) VALUES (?, ?, ?, '{}', 'publication',"
                    + " '{}', '{}', 'stream', ?)", artifacts);
            jdbc.execute("ANALYZE TABLE ma_operation, ma_artifact");

            var store = new JdbcManagedToolResultStore(jdbc, new DataSourceTransactionManager(database.source()), null);
            assertThat(store.listArtifacts("tenant", "session", null, null, null, 10).artifacts()).hasSize(5);
            var plan = ExecutedQueryPlan.explain(jdbc, jdbc.captured.sql(), jdbc.captured.arguments());
            assertThat(plan.rowCounts()).as(plan.text()).isNotEmpty().allSatisfy(count ->
                    assertThat(count).as(plan.text()).isLessThanOrEqualTo(20));
        }
    }

    @Test
    void recoveryCandidatesProbeTheOperationTargetIndex() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new ManagedSchemaJdbcTemplate(database.source());
            var bindings = new ArrayList<Object[]>();
            var recoveries = new ArrayList<Object[]>();
            for (int index = 0; index < 1000; index++) {
                String binding = "binding-" + index;
                bindings.add(new Object[] {binding, ManagedSchemaKeys.key("request", binding),
                        ManagedSchemaKeys.key("scope", binding)});
                recoveries.add(new Object[] {ManagedIdentityRefs.tenantOperationRef("WORKSPACE_OPERATOR_RECOVERY", "tenant",
                        "recovery-" + index), ManagedSchemaKeys.identity("tenant"), "recovery-" + index,
                        ManagedSchemaKeys.identity(binding)});
            }
            jdbc.batchUpdate("INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id, workspace_id,"
                    + " workspace_generation, canonical_cwd, capability_digest, isolation_class, provisioner_kind, storage_id,"
                    + " runtime_generation, binding_state, resource_handle_version, attestation_generation, is_drain_requested,"
                    + " operation_generation, record_version, last_active_at) VALUES (?, ?, ?, 'tenant', 'workspace', '1',"
                    + " '/scale', 'digest', 'workspace', 'local-process', 'storage', 1, 'READY', 2, 0, FALSE, 0, 0, 1)", bindings);
            jdbc.batchUpdate("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id,"
                    + " tenant_id, target_kind, target_id, target_revision, request_json, request_digest, phase, state,"
                    + " gmt_create, gmt_modified) VALUES (?, 'TENANT', ?, 'WORKSPACE_OPERATOR_RECOVERY', ?, 'tenant',"
                    + " 'BINDING', ?, 1, '{}', 'digest', 'RECOVERING', 'RUNNING', 1, 1)", recoveries);
            jdbc.execute("ANALYZE TABLE ma_runtime_binding, ma_operation");

            var statements = new ArrayList<String>();
            var repository = new JdbcRuntimeBindingRepository(capturing(database.source(), statements),
                    new AesGcmSecretProtector("test", new byte[32]));
            assertThat(repository.findRecoveryCandidates("local-process", null, 100)).isEmpty();
            String sql = statements.stream().filter(statement -> statement.contains("FROM ma_operation recovery"))
                    .findFirst().orElseThrow();
            JsonNode plan = jsonPlan(jdbc, new Query(sql, new Object[] {"local-process", "", 100}));
            assertThat(usedKeyParts(plan, "recovery")).as(plan.toString()).contains("target_id", "target_revision");
        }
    }

    @Test
    void cancelEvidenceProbesTheTurnKey() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new CapturingJdbc(database.source(), "LEFT JOIN ma_turn t");
            var turns = new ArrayList<Object[]>();
            for (int index = 0; index < 2000; index++) {
                turns.add(new Object[] {"turn-" + index, "prompt-" + index});
            }
            jdbc.batchUpdate("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                    + " status, gmt_create, gmt_modified) VALUES ('tenant', 'session', ?, ?, '[]', 'digest',"
                    + " 'CANCELLED', 1, 1)", turns);
            String operationId = "cancel-1000";
            String turnId = "turn-1000";
            jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id,"
                    + " tenant_id, session_id, target_kind, target_id, request_json, request_digest, phase, state,"
                    + " delivery_state, gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, 'CANCEL', ?, 'tenant',"
                    + " 'session', 'TURN', ?, '{}', 'digest', 'RECOVERY_BLOCKED', 'RECOVERY_BLOCKED', 'BLOCKED', 1, 1)",
                    ManagedIdentityRefs.operationRef("CANCEL", "tenant", "SESSION", "session", turnId, operationId),
                    ManagedSchemaKeys.identity("session"), operationId, ManagedSchemaKeys.identity(turnId));
            jdbc.execute("ANALYZE TABLE ma_operation, ma_turn");

            var evidence = new CancelEvidence(jdbc, new ObjectMapper());
            assertThat(evidence.read(new ParkedOperation("tenant", "session", operationId, "CANCEL")))
                    .contains(AcceptanceVerdict.unknown());
            JsonNode plan = jsonPlan(jdbc, jdbc.captured);
            assertThat(usedKeyParts(plan, "t")).as(plan.toString()).contains("turn_id");
        }
    }

    @Test
    void claimReadsOnlyTheLatestTurn() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new CapturingJdbc(database.source(), "FROM ma_turn WHERE tenant_id = ? AND session_id = ? ORDER BY");
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                    + " VALUES ('tenant', 'session', 'agent', 'ACTIVE', 0, 0)");
            var turns = new ArrayList<Object[]>();
            for (int index = 0; index < 2000; index++) {
                turns.add(new Object[] {"turn-" + index, "prompt-" + index, index});
            }
            jdbc.batchUpdate("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                    + " status, gmt_create, gmt_modified) VALUES ('tenant', 'session', ?, ?, '[]', 'digest',"
                    + " 'COMPLETED', ?, 1)", turns);
            jdbc.execute("ANALYZE TABLE ma_turn");
            // A claim with nothing queued answers before it reads any Turn.
            jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                    + " actor_id, input_json, state) VALUES ('tenant', 'session', 'umsg_queued', 1, 1, 'actor', '[]', 'queued')");

            var messages = new JdbcManagedUserMessageStore(jdbc, new ObjectMapper(), null, mock(UserMessagePolicy.class));
            assertThat(messages.claim("tenant", "session", "prompt-1999", true)).isEmpty();
            var plan = ExecutedQueryPlan.explain(jdbc, jdbc.captured.sql(), jdbc.captured.arguments());
            assertThat(plan.rowCounts()).as(plan.text()).isNotEmpty().allSatisfy(count ->
                    assertThat(count).as(plan.text()).isLessThanOrEqualTo(1));
        }
    }

    @Test
    void settlingATurnReadsOnlyItsItems() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new CapturingJdbc(database.source(), "UPDATE ma_message SET item_status");
            var items = new ArrayList<Object[]>();
            for (int index = 0; index < 4000; index++) {
                items.add(new Object[] {"item-" + index, "turn-" + index / 2,
                        index < 3998 ? "completed" : "in_progress", index, index});
            }
            jdbc.batchUpdate("INSERT INTO ma_message (tenant_id, session_id, item_id, turn_id, item_type, item_status,"
                    + " attributes_json, first_sequence, last_sequence, gmt_create, gmt_modified, parts_json)"
                    + " VALUES ('tenant', 'session', ?, ?, 'message', ?, '{}', ?, ?, 1, 1, '[]')", items);
            jdbc.execute("ANALYZE TABLE ma_message");

            new AgentMessageProjection(null, null, jdbc, new ObjectMapper(), Clock.systemUTC()).settleTurnItems(
                    new EventRecord("tenant", "session", 4000, "event-4000", "turn-1999", "turn.completed", Map.of(),
                            true, null, 2));
            assertThat(jdbc.queryForList("SELECT item_id FROM ma_message WHERE item_status = 'completed'"
                    + " AND last_sequence = 4000", String.class)).containsExactlyInAnyOrder("item-3998", "item-3999");
            JsonNode plan = jsonPlan(jdbc, jdbc.captured);
            assertThat(usedKeyParts(plan, "ma_message")).as(plan.toString()).contains("turn_id");
        }
    }

    // #21906: while its statistics still said one head per tenant, MySQL read all of a tenant's heads for each candidate.
    @Test
    void claimCandidatesProbeTheHeadKeyWithOutdatedStatistics() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new CapturingJdbc(database.source(), "ROW_NUMBER() OVER (PARTITION BY m.tenant_id");
            jdbc.execute("ALTER TABLE ma_session_head STATS_AUTO_RECALC = 0");
            var others = new ArrayList<Object[]>();
            for (int index = 0; index < 100; index++) {
                others.add(new Object[] {"tenant-" + index, "session", "session"});
            }
            var heads = new ArrayList<Object[]>();
            for (int index = 0; index < 2000; index++) {
                heads.add(new Object[] {"tenant", "session-" + index, "session-" + index});
            }
            String insert = "INSERT INTO ma_session_head (tenant_id, session_id, harness_session_id, head_kind, state,"
                    + " journal_revision, committed_sequence, writer_generation, activation_epoch, gmt_create, gmt_modified)"
                    + " VALUES (?, ?, ?, 'MANAGED_SESSION', 'SEALED', 1, 1, 1, 1, 1, 1)";
            jdbc.batchUpdate(insert, others);
            jdbc.execute("ANALYZE TABLE ma_session_head");
            jdbc.batchUpdate(insert, heads);
            for (String session : List.of("session-0", "session-1000", "without-head")) {
                jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                        + " harness_instance_id, harness_owner_boot_id, harness_placement_epoch, harness_placement_state,"
                        + " harness_claim_requested_at) VALUES ('tenant', ?, 'agent', 'ACTIVE', 0, 0, 'pod', 'boot', 1,"
                        + " 'RELEASED', 1)", session);
            }

            assertThat(new JdbcHarnessPlacementStore(jdbc).findClaimCandidates(10))
                    .extracting(candidate -> candidate.placement().sessionId())
                    .containsExactly("session-0", "session-1000", "without-head");
            JsonNode plan = jsonPlan(jdbc, jdbc.captured);
            assertThat(usedKeyParts(plan, "h")).as(plan.toString()).contains("harness_session_id");
        }
    }

    private static JsonNode jsonPlan(ManagedSchemaJdbcTemplate jdbc, Query query) {
        try {
            return new ObjectMapper().readTree(jdbc.queryForObject("EXPLAIN FORMAT=JSON " + query.sql(), String.class,
                    query.arguments()));
        } catch (java.io.IOException error) {
            throw new IllegalStateException(error);
        }
    }

    private static List<String> usedKeyParts(JsonNode node, String alias) {
        if (alias.equals(node.path("table_name").asText())) {
            List<String> parts = new ArrayList<>();
            node.path("used_key_parts").forEach(part -> parts.add(part.asText()));
            return parts;
        }
        for (JsonNode child : node) {
            List<String> parts = usedKeyParts(child, alias);
            if (!parts.isEmpty()) {
                return parts;
            }
        }
        return List.of();
    }

    private static DataSource capturing(DataSource source, List<String> statements) {
        return new DelegatingDataSource(source) {
            @Override
            public Connection getConnection() throws java.sql.SQLException {
                Connection connection = super.getConnection();
                return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(),
                        new Class<?>[] {Connection.class}, (proxy, method, arguments) -> {
                            if ("prepareStatement".equals(method.getName())) {
                                statements.add((String) arguments[0]);
                            }
                            try {
                                return method.invoke(connection, arguments);
                            } catch (java.lang.reflect.InvocationTargetException error) {
                                throw error.getCause();
                            }
                        });
            }
        };
    }

    private record Query(String sql, Object[] arguments) {}

    private static final class CapturingJdbc extends ManagedSchemaJdbcTemplate {
        private final String marker;
        private Query captured;

        private CapturingJdbc(DataSource source, String marker) {
            super(source);
            this.marker = marker;
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
            capture(sql, args);
            return super.query(sql, mapper, args);
        }

        @Override
        public int update(String sql, Object... args) {
            capture(sql, args);
            return super.update(sql, args);
        }

        private void capture(String sql, Object[] args) {
            if (sql.contains(marker)) {
                captured = new Query(sql, args.clone());
            }
        }
    }
}
