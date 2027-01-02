package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.PublicationJournalFixture;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedLocalWorkspaceMembersTest {
    private static final TenantContext OWNER = new TenantContext("tenant", "admin");
    private JdbcTemplate jdbc;
    private ManagedLocalWorkspaceMembers members;
    private WorkspaceStorageGuard guard;

    protected DataSource dataSource() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:members-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setup() {
        var source = dataSource();
        jdbc = new ManagedSchemaJdbcTemplate(source);
        members = new ManagedLocalWorkspaceMembers(jdbc, new DataSourceTransactionManager(source));
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, storage_kind) VALUES ('tenant', 's', 'LOCAL')");
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state)"
                + " VALUES ('tenant', 'w', 1, 's', 'name', 'config', 'policy', 'ACTIVE')");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES ('tenant', 'w', 'admin', 'OWNER'), ('tenant', 'w', 'other', 'OWNER'),"
                + " ('foreign', 'w', 'member', 'OWNER')");
    }

    private static MockEnvironment teamEnvironment() {
        var env = new MockEnvironment().withProperty("QWEN_MANAGED_AGENT_LOCAL_WORKSPACE_MEMBERS_ENABLED", "true");
        env.setActiveProfiles("managed-local");
        return env;
    }

    @Test
    void teamSessionsArePrivateForBothRolesUntilShared() {
        members.set(OWNER, "w", "member", "OPERATOR");
        var store = store(teamEnvironment());
        String admin = create(store, "admin");
        String member = create(store, "member");
        assertThat(store.listSessions("tenant", "admin", null, null, 10).sessions())
                .extracting(session -> session.sessionId()).containsExactly(admin);
        assertThat(store.listSessions("tenant", "member", null, null, 10).sessions())
                .extracting(session -> session.sessionId()).containsExactly(member);

        assertThat(jdbc.update("UPDATE ma_session SET owner_only = 0 WHERE tenant_id = 'tenant' AND session_id = ?",
                member)).isOne();
        assertThat(store.listSessions("tenant", "admin", null, null, 10).sessions())
                .extracting(session -> session.sessionId()).containsExactlyInAnyOrder(admin, member);
        assertThat(create(store, "member")).isEqualTo(member);
        assertThat(store.requireSession("tenant", member).ownerOnly()).isFalse();
        members.set(OWNER, "w", "member", "NONE");
        assertThat(store.listSessions("tenant", "member", null, null, 10).sessions()).isEmpty();
    }

    @Test
    void workspacePrivacyRequiresBothLocalProfileAndTeamFlag() {
        var env = new MockEnvironment();
        env.setActiveProfiles("managed-local");
        var personal = store(env);
        assertThat(personal.requireSession("tenant", create(personal, "admin")).ownerOnly()).isFalse();
        env.setActiveProfiles("hosted");
        env.setProperty("QWEN_MANAGED_AGENT_LOCAL_WORKSPACE_MEMBERS_ENABLED", "true");
        var hosted = store(env);
        assertThat(hosted.requireSession("tenant", create(hosted, "other")).ownerOnly()).isFalse();
    }

    private ManagedAgentStore store(MockEnvironment environment) {
        var properties = new ManagedAgentProperties();
        properties.setEnvironment(environment);
        return VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new SdkHarnessRules());
    }

    private String create(ManagedAgentStore store, String actor) {
        return create(store, actor, new WorkspaceSelection("w", "."));
    }

    private String create(ManagedAgentStore store, String actor, WorkspaceSelection selection) {
        var command = SessionCreationCommand.builder().tenantId("tenant").actorId(actor)
                .idempotencyKey(actor).requestDigest("digest-" + actor).agentId("qwen-code")
                .selection(selection).build();
        var tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        return tx.execute(status -> store.insertWorkspaceSessionCommand(command).sessionId());
    }

    @Test
    void removalClosesOnlyRevokedEmptyPrivateSessions(@TempDir Path temp) throws Exception {
        var creation = creation(temp);
        var sessions = store(teamEnvironment());
        String workspace = creation.create("tenant", "admin", "Project", "project").workspaceId();
        members.set(OWNER, workspace, "member", "OPERATOR");
        String session = create(sessions, "member", new WorkspaceSelection(workspace, "."));
        assertBlocked(creation, workspace);
        members.set(OWNER, workspace, "member", "NONE");
        assertThat(sessions.listSessions("tenant", "admin", null, null, 10).sessions()).isEmpty();
        assertThat(sessions.listSessions("tenant", "member", null, null, 10).sessions()).isEmpty();
        assertThatThrownBy(() -> creation.remove("foreign", "admin", workspace)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> creation.remove("tenant", "member", workspace)).isInstanceOf(ManagedAgentException.class);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("ACTIVE");
        var actions = creation.actions("tenant", "admin", List.of(workspace)).get(workspace);
        assertThat(actions.blocked()).isFalse();
        assertThat(actions.remove()).isTrue();
        creation.remove("tenant", "admin", workspace);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("CLOSED");
        assertThat(sessions.requireSession("tenant", session).ownerOnly()).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = 'tenant'"
                + " AND session_id = ? AND operation_kind = 'CLOSE' AND state = 'COMPLETED'"
                + " AND receipt_id IS NOT NULL", Integer.class, session)).isOne();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id = 'tenant'"
                + " AND session_id = ? AND namespace = 'SESSION_COMMAND' AND operation = 'CLOSE'"
                + " AND state = 'COMPLETED'", Integer.class, session)).isOne();
        assertThat(jdbc.queryForObject("SELECT last_sequence FROM ma_event_stream WHERE tenant_id = 'tenant'"
                + " AND session_id = ? AND stream_kind = 'SESSION' AND stream_id = ''", Long.class, session))
                .isGreaterThan(1L);
        assertThat(creation.restore("tenant", "admin", workspace, null).state()).isEqualTo("ACTIVE");
        assertThat(sessions.listSessions("tenant", "member", null, null, 10).sessions()).isEmpty();
        members.set(OWNER, workspace, "member", "OPERATOR");
        assertThat(create(sessions, "member", new WorkspaceSelection(workspace, "."))).isEqualTo(session);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("CLOSED");
        var tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        var archived = tx.execute(status -> sessions.beginWorkspaceLifecycle("tenant", session,
                OperationKind.ARCHIVE, "member", "a".repeat(64), "archive-1", "d".repeat(71), true));
        assertThat(archived.operation().state()).isEqualTo("COMPLETED");
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("ARCHIVED");
        var deleted = tx.execute(status -> sessions.beginWorkspaceLifecycle("tenant", session,
                OperationKind.DELETE, "member", "a".repeat(64), "delete-1", "d".repeat(71), true));
        assertThat(deleted.operation().kind()).isEqualTo(OperationKind.DELETE);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("DELETING");
    }

    @Test
    void tasksAndQueuedMessagesBlockWhileQuiescentSessionsClose(@TempDir Path temp) throws Exception {
        var creation = creation(temp);
        var sessions = store(teamEnvironment());
        String workspace = creation.create("tenant", "admin", "Project", "project").workspaceId();
        var selection = new WorkspaceSelection(workspace, ".");
        members.set(OWNER, workspace, "member", "OPERATOR");
        String session = create(sessions, "member", selection);
        members.set(OWNER, workspace, "member", "NONE");
        members.set(OWNER, workspace, "second", "OPERATOR");
        String empty = create(sessions, "second", selection);
        members.set(OWNER, workspace, "second", "NONE");
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                + " record_resource_id, task_kind, task_state, gmt_create) VALUES ('tenant', ?, ?, 'child_run', 'run',"
                + " 1, 'resource', 'child_agent', 'running', 1)", workspace, session);
        assertBlocked(creation, workspace);
        assertThat(sessions.requireSession("tenant", empty).status()).isEqualTo("ACTIVE");
        jdbc.update("DELETE FROM ma_session_record WHERE tenant_id = 'tenant' AND session_id = ?", session);
        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                + " actor_id, input_json, state) VALUES ('tenant', ?, 'm', 1, 1, 'member', '[]', 'queued')", session);
        assertBlocked(creation, workspace);
        assertThat(sessions.requireSession("tenant", empty).status()).isEqualTo("ACTIVE");
        jdbc.update("DELETE FROM ma_user_message WHERE tenant_id = 'tenant' AND session_id = ?", session);
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                + " gmt_create, gmt_modified) VALUES ('tenant', ?, 'turn', 'prompt', '[]', ?, 'COMPLETED', 1, 1)",
                session, "d".repeat(71));
        var actions = creation.actions("tenant", "admin", List.of(workspace)).get(workspace);
        assertThat(actions.blocked()).isFalse();
        creation.remove("tenant", "admin", workspace);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("CLOSED");
        assertThat(sessions.requireSession("tenant", empty).status()).isEqualTo("CLOSED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = 'tenant' AND session_id = ?",
                Integer.class, session)).isOne();
    }

    @Test
    void liveTurnAndSharedSessionsStillBlockRemoval(@TempDir Path temp) throws Exception {
        var creation = creation(temp);
        var sessions = store(teamEnvironment());
        String workspace = creation.create("tenant", "admin", "Project", "project").workspaceId();
        members.set(OWNER, workspace, "member", "OPERATOR");
        String session = create(sessions, "member", new WorkspaceSelection(workspace, "."));
        members.set(OWNER, workspace, "member", "NONE");
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                + " gmt_create, gmt_modified) VALUES ('tenant', ?, 'live', 'prompt', '[]', ?, 'RUNNING', 1, 1)",
                session, "d".repeat(71));
        assertBlocked(creation, workspace);
        jdbc.update("UPDATE ma_turn SET status = 'COMPLETED' WHERE tenant_id = 'tenant' AND session_id = ?", session);
        jdbc.update("UPDATE ma_session SET owner_only = 0 WHERE tenant_id = 'tenant' AND session_id = ?", session);
        assertBlocked(creation, workspace);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("ACTIVE");
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void expiredWriterDoesNotProveJournalSettlement(boolean settled, @TempDir Path temp) throws Exception {
        var creation = creation(temp);
        var sessions = store(teamEnvironment());
        String workspace = creation.create("tenant", "admin", "Project", "project").workspaceId();
        members.set(OWNER, workspace, "member", "OPERATOR");
        String session = create(sessions, "member", new WorkspaceSelection(workspace, "."));
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                + " gmt_create, gmt_modified) VALUES ('tenant', ?, 'turn', 'prompt', '[]', ?, 'FAILED', 1, 1)",
                session, "d".repeat(71));
        var journal = new ExtensionRecordJournal(VerificationFixtures.managedSessionStore(jdbc), "tenant", workspace, session);
        var tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        tx.executeWithoutResult(status -> journal.open());
        var json = new ObjectMapper();
        var key = json.createObjectNode().put("tenantId", "tenant").put("workspaceId", workspace).put("sessionId", session);
        var input = json.createObjectNode();
        var ref = PublicationJournalFixture.ref("input", "managed-session-input", input);
        var payload = json.createObjectNode().put("turnId", "prompt").put("inputId", "input").put("source", "user").putNull("deadline");
        payload.set("contentRef", ref);
        payload.set("admissionRef", ref);
        String records = PublicationJournalFixture.event(1, "input.accepted", payload, key, 1);
        if (settled) {
            records += PublicationJournalFixture.event(2, "turn.settled",
                    json.createObjectNode().put("turnId", "prompt").put("outcome", "failed"), key, 1);
        }
        records += PublicationJournalFixture.COMMIT_MARKER;
        int events = settled ? 2 : 1;
        String digest = PublicationJournalFixture.digest(records);
        var commit = new CommitTransactionRequest(workspace, "writer-extension", 1, 1, 0, "tx", "completeTurn", "command",
                digest, 1, events, events, digest, null, digest, 0, null, events + 1,
                Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)), digest,
                List.of(PublicationJournalFixture.resource(ref, input)));
        tx.executeWithoutResult(status -> journal.commit(commit));
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 0 WHERE tenant_id = 'tenant' AND session_id = ?", session);
        members.set(OWNER, workspace, "member", "NONE");
        int[] scans = {0};
        var counting = new JdbcWorkspaceLifecycleStore(jdbc, new ObjectMapper(), null) {
            @Override
            boolean idleForWorkspaceRemoval(String tenant, String session, String profile, LockMode lock) {
                scans[0]++;
                return super.idleForWorkspaceRemoval(tenant, session, profile, lock);
            }
        };
        creation.setSessions(store(teamEnvironment()), counting);
        if (settled) {
            assertThat(creation.actions("tenant", "admin", List.of(workspace)).get(workspace).remove()).isTrue();
            assertThat(creation.actions("tenant", "admin", List.of(workspace)).get(workspace).remove()).isTrue();
            assertThat(scans[0]).isEqualTo(1);
            creation.remove("tenant", "admin", workspace);
            assertThat(scans[0]).isEqualTo(2);
            assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("CLOSED");
        } else {
            assertBlocked(creation, workspace);
            assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("ACTIVE");
            assertThat(jdbc.queryForObject("SELECT state FROM ma_workspace WHERE workspace_id = ?", String.class, workspace)).isEqualTo("ACTIVE");
            assertThat(jdbc.queryForList("SELECT 1 FROM ma_operation WHERE session_id = ? AND operation_kind = 'CLOSE'", session)).isEmpty();
            assertThat(jdbc.queryForList("SELECT 1 FROM ma_request_receipt WHERE session_id = ? AND operation = 'CLOSE'", session)).isEmpty();
        }
    }

    @Test
    void wakeArmedHeadBlocksRemoval(@TempDir Path temp) throws Exception {
        var creation = creation(temp);
        var sessions = store(teamEnvironment());
        String workspace = creation.create("tenant", "admin", "Project", "project").workspaceId();
        members.set(OWNER, workspace, "member", "OPERATOR");
        String session = create(sessions, "member", new WorkspaceSelection(workspace, "."));
        var journal = new ExtensionRecordJournal(VerificationFixtures.managedSessionStore(jdbc), "tenant", workspace, session);
        var tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        tx.executeWithoutResult(status -> journal.open());
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = 1, writer_lease_until = 0"
                + " WHERE tenant_id = 'tenant' AND harness_session_id = ?", session);
        members.set(OWNER, workspace, "member", "NONE");
        assertBlocked(creation, workspace);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("ACTIVE");
    }

    @Test
    void placementClaimsRequestsAndStagedDeliveriesBlockUntilReleased(@TempDir Path temp) throws Exception {
        var creation = creation(temp);
        var sessions = store(teamEnvironment());
        String workspace = creation.create("tenant", "admin", "Project", "project").workspaceId();
        members.set(OWNER, workspace, "member", "OPERATOR");
        String session = create(sessions, "member", new WorkspaceSelection(workspace, "."));
        var journal = new ExtensionRecordJournal(VerificationFixtures.managedSessionStore(jdbc), "tenant", workspace, session);
        var tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        tx.executeWithoutResult(status -> journal.open());
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 0"
                + " WHERE tenant_id = 'tenant' AND harness_session_id = ?", session);
        members.set(OWNER, workspace, "member", "NONE");
        String released = "UPDATE ma_session SET harness_placement_state = 'RELEASED', harness_instance_id = 'instance',"
                + " harness_owner_boot_id = 'owner', harness_placement_epoch = 1, harness_boot_id = 'boot',"
                + " harness_claim_requested_at = NULL, harness_claim_reserved_until = NULL"
                + " WHERE tenant_id = 'tenant' AND session_id = ?";
        jdbc.update(released, session);
        assertThat(creation.actions("tenant", "admin", List.of(workspace)).get(workspace).remove()).isTrue();
        for (String update : List.of(
                "UPDATE ma_session SET harness_placement_state = 'ACTIVE' WHERE tenant_id = 'tenant' AND session_id = ?",
                "UPDATE ma_session SET harness_placement_state = 'QUIESCING' WHERE tenant_id = 'tenant' AND session_id = ?",
                "UPDATE ma_session SET harness_placement_state = 'UNASSIGNED', harness_instance_id = NULL,"
                        + " harness_owner_boot_id = NULL, harness_placement_epoch = 0"
                        + " WHERE tenant_id = 'tenant' AND session_id = ?",
                "UPDATE ma_session SET harness_claim_requested_at = 1 WHERE tenant_id = 'tenant' AND session_id = ?",
                "UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = 'tenant' AND session_id = ?")) {
            jdbc.update(update, session);
            assertBlocked(creation, workspace);
            jdbc.update(released, session);
        }
        jdbc.update("INSERT INTO ma_harness_request (tenant_id, session_id, request_id, placement_epoch, holder_boot_id,"
                + " method, path, headers_json, state, deadline, gmt_create, gmt_modified) VALUES ('tenant', ?, 'req', 1,"
                + " 'boot', 'POST', '/x', '{}', 'PENDING', 9999999999999, 1, 1)", session);
        assertBlocked(creation, workspace);
        jdbc.update("DELETE FROM ma_harness_request WHERE tenant_id = 'tenant' AND session_id = ?", session);
        String scopeKey = ManagedSessionStore.sessionScopeKey("tenant", session);
        jdbc.update("INSERT INTO ma_runtime_stage (execution_call_id_hash, execution_call_id, delivery_seq,"
                + " runtime_session_key, binding_id, runtime_generation, entry_kind, entry_json, is_wake_worthy,"
                + " staged_bytes, gmt_create) VALUES (?, ?, 1, ?, ?, 1, 'observation', '{}', 1, 0, 1)",
                "a".repeat(64), "call".getBytes(StandardCharsets.UTF_8), scopeKey,
                "binding".getBytes(StandardCharsets.UTF_8));
        assertBlocked(creation, workspace);
        jdbc.update("DELETE FROM ma_runtime_stage WHERE runtime_session_key = ?", scopeKey);
        creation.remove("tenant", "admin", workspace);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("CLOSED");
    }

    @Test
    void runningSideQueryBlocksRemovalUntilTerminal(@TempDir Path temp) throws Exception {
        var creation = creation(temp);
        var sessions = store(teamEnvironment());
        String workspace = creation.create("tenant", "admin", "Project", "project").workspaceId();
        members.set(OWNER, workspace, "member", "OPERATOR");
        String session = create(sessions, "member", new WorkspaceSelection(workspace, "."));
        jdbc.update("INSERT INTO ma_side_query (query_id, tenant_id, session_id, actor_id, actor_scope_ref, kind,"
                + " trigger_kind, question, state, source_json, private_history_json, model_config_digest,"
                + " processing_version, read_deadline_at, deadline_at, gmt_create, gmt_modified)"
                + " VALUES ('side-1', 'tenant', ?, 'member', ?, 'btw', 'manual', 'q', 'running', '{}', '[]',"
                + " 'digest', '1', 9999999999999, 9999999999999, 1, 1)",
                session, "scope".getBytes(StandardCharsets.UTF_8));
        members.set(OWNER, workspace, "member", "NONE");
        assertBlocked(creation, workspace);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("ACTIVE");
        jdbc.update("UPDATE ma_side_query SET state = 'completed' WHERE query_id = 'side-1'");
        creation.remove("tenant", "admin", workspace);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("CLOSED");
    }

    @Test
    void settlementAndCompactionInvalidateCachedPreview(@TempDir Path temp) throws Exception {
        var creation = creation(temp);
        var sessions = store(teamEnvironment());
        String workspace = creation.create("tenant", "admin", "Project", "project").workspaceId();
        members.set(OWNER, workspace, "member", "OPERATOR");
        String session = create(sessions, "member", new WorkspaceSelection(workspace, "."));
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status,"
                + " gmt_create, gmt_modified) VALUES ('tenant', ?, 'turn', 'prompt', '[]', ?, 'FAILED', 1, 1)",
                session, "d".repeat(71));
        var journal = new ExtensionRecordJournal(VerificationFixtures.managedSessionStore(jdbc), "tenant", workspace, session);
        var tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        tx.executeWithoutResult(status -> journal.open());
        var json = new ObjectMapper();
        var key = json.createObjectNode().put("tenantId", "tenant").put("workspaceId", workspace).put("sessionId", session);
        var input = json.createObjectNode();
        var ref = PublicationJournalFixture.ref("input", "managed-session-input", input);
        var payload = json.createObjectNode().put("turnId", "prompt").put("inputId", "input").put("source", "user").putNull("deadline");
        payload.set("contentRef", ref);
        payload.set("admissionRef", ref);
        String accepted = PublicationJournalFixture.event(1, "input.accepted", payload, key, 1);
        String unsettled = accepted + PublicationJournalFixture.COMMIT_MARKER;
        String digest = PublicationJournalFixture.digest(unsettled);
        var inputCommit = new CommitTransactionRequest(workspace, "writer-extension", 1, 1, 0, "tx", "completeTurn", "command",
                digest, 1, 1, 1, digest, null, digest, 0, null, 2,
                Base64.getEncoder().encodeToString(unsettled.getBytes(StandardCharsets.UTF_8)), digest,
                List.of(PublicationJournalFixture.resource(ref, input)));
        tx.executeWithoutResult(status -> journal.commit(inputCommit));
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 0 WHERE tenant_id = 'tenant' AND session_id = ?", session);
        members.set(OWNER, workspace, "member", "NONE");
        int[] scans = {0};
        var counting = new JdbcWorkspaceLifecycleStore(jdbc, new ObjectMapper(), null) {
            @Override
            boolean idleForWorkspaceRemoval(String tenant, String session, String profile, LockMode lock) {
                scans[0]++;
                return super.idleForWorkspaceRemoval(tenant, session, profile, lock);
            }
        };
        creation.setSessions(store(teamEnvironment()), counting);
        assertThat(creation.actions("tenant", "admin", List.of(workspace)).get(workspace).remove()).isFalse();
        assertThat(scans[0]).isEqualTo(1);
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = ? WHERE tenant_id = 'tenant' AND session_id = ?",
                System.currentTimeMillis() + 60_000, session);
        String settled = PublicationJournalFixture.event(2, "turn.settled",
                json.createObjectNode().put("turnId", "prompt").put("outcome", "failed"), key, 1)
                + PublicationJournalFixture.COMMIT_MARKER;
        String settledDigest = PublicationJournalFixture.digest(settled);
        var settleCommit = new CommitTransactionRequest(workspace, "writer-extension", 1, 2, 1, "tx-settle",
                "completeTurn", "command-settle", settledDigest, 2, 2, 1, settledDigest, digest, settledDigest,
                0, null, 2, Base64.getEncoder().encodeToString(settled.getBytes(StandardCharsets.UTF_8)),
                settledDigest, List.of());
        tx.executeWithoutResult(status -> journal.commit(settleCommit));
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 0 WHERE tenant_id = 'tenant' AND session_id = ?", session);
        assertThat(creation.actions("tenant", "admin", List.of(workspace)).get(workspace).remove()).isTrue();
        assertThat(scans[0]).isEqualTo(2);
        assertThat(creation.actions("tenant", "admin", List.of(workspace)).get(workspace).remove()).isTrue();
        assertThat(scans[0]).isEqualTo(2);
        jdbc.update("UPDATE ma_session_head SET compacted_through_revision = 1"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
        assertThat(creation.actions("tenant", "admin", List.of(workspace)).get(workspace).blocked()).isTrue();
        assertThat(scans[0]).isEqualTo(3);
        jdbc.update("UPDATE ma_session_head SET compacted_through_revision = 0"
                + " WHERE tenant_id = 'tenant' AND session_id = ?", session);
        assertThat(creation.actions("tenant", "admin", List.of(workspace)).get(workspace).remove()).isTrue();
        assertThat(scans[0]).isEqualTo(3);
        creation.remove("tenant", "admin", workspace);
        assertThat(scans[0]).isEqualTo(4);
        assertThat(sessions.requireSession("tenant", session).status()).isEqualTo("CLOSED");
    }

    @Test
    void skipsRemainingJournalChecksOnceWorkspaceBlocked(@TempDir Path temp) throws Exception {
        var creation = creation(temp);
        var sessions = store(teamEnvironment());
        String firstWorkspace = creation.create("tenant", "admin", "Project", "project").workspaceId();
        String secondWorkspace = creation.create("tenant", "admin", "Other", "other").workspaceId();
        members.set(OWNER, firstWorkspace, "first", "OPERATOR");
        members.set(OWNER, firstWorkspace, "second", "OPERATOR");
        members.set(OWNER, secondWorkspace, "third", "OPERATOR");
        String first = create(sessions, "first", new WorkspaceSelection(firstWorkspace, "."));
        String second = create(sessions, "second", new WorkspaceSelection(firstWorkspace, "."));
        String third = create(sessions, "third", new WorkspaceSelection(secondWorkspace, "."));
        var tx = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        for (String session : List.of(first, second, third)) {
            String workspace = session.equals(third) ? secondWorkspace : firstWorkspace;
            var journal = new ExtensionRecordJournal(VerificationFixtures.managedSessionStore(jdbc), "tenant", workspace, session);
            tx.executeWithoutResult(status -> journal.open());
            jdbc.update("UPDATE ma_session_head SET writer_lease_until = 0"
                    + " WHERE tenant_id = 'tenant' AND harness_session_id = ?", session);
        }
        members.set(OWNER, firstWorkspace, "first", "NONE");
        members.set(OWNER, firstWorkspace, "second", "NONE");
        members.set(OWNER, secondWorkspace, "third", "NONE");
        var checked = new ArrayList<String>();
        var counting = new JdbcWorkspaceLifecycleStore(jdbc, new ObjectMapper(), null) {
            @Override
            boolean idleForWorkspaceRemoval(String tenant, String session, String profile, LockMode lock) {
                checked.add(session);
                return !session.equals(first);
            }
        };
        creation.setSessions(sessions, counting);
        var actions = creation.actions("tenant", "admin", List.of(firstWorkspace, secondWorkspace));
        assertThat(actions.get(firstWorkspace).blocked()).isTrue();
        assertThat(actions.get(firstWorkspace).remove()).isFalse();
        assertThat(actions.get(secondWorkspace).remove()).isTrue();
        assertThat(checked).containsExactly(first, third);
    }

    @Test
    void memberSessionPersistsTheSelectedWorkspaceDefault(@TempDir Path temp) throws Exception {
        var creation = creation(temp);
        String parent = creation.create("tenant", "admin", "Parent", "parent").workspaceId();
        String storage = jdbc.queryForObject("SELECT storage_id FROM ma_workspace WHERE tenant_id = 'tenant'"
                + " AND workspace_id = ?", String.class, parent);
        Files.createDirectory(guard.createdStorageRoot("tenant", storage).resolve("example"));
        String child = creation.create("tenant", "admin", "Child", "child", parent, "example").workspaceId();
        members.set(OWNER, child, "member", "OPERATOR");
        var selected = new JdbcManagedWorkspaceRegistry(jdbc).findReadable("tenant", "member", child);
        var sessions = store(teamEnvironment());
        String session = create(sessions, "member", new WorkspaceSelection(child, selected.defaultCwdRelative()));
        assertThat(sessions.requireSession("tenant", session).workspace().getCwdRelative()).isEqualTo("example");
    }

    private void assertBlocked(WorkspaceCreationStore creation, String workspace) {
        assertThat(creation.actions("tenant", "admin", List.of(workspace)).get(workspace).blocked()).isTrue();
        assertThatThrownBy(() -> creation.remove("tenant", "admin", workspace))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(409));
    }

    private WorkspaceCreationStore creation(Path temp) throws Exception {
        var properties = new ManagedAgentProperties();
        properties.setEnvironment(teamEnvironment());
        var runtime = properties.getRuntimeBroker();
        runtime.setWorkspaceCreationRoot(Files.createDirectory(temp.resolve("created")).toRealPath().toString());
        runtime.setStateDirectory(Files.createDirectory(temp.resolve("runtime")).toRealPath().toString());
        runtime.setVerifiedWorkspaceRecoveryEnabled(true);
        var manager = new DataSourceTransactionManager(jdbc.getDataSource());
        guard = new WorkspaceStorageGuard(jdbc, manager, properties, path -> {
            var attributes = Files.readAttributes(path, "unix:dev,ino");
            return new StorageIdentityReader.Identity(path.toString(), "a".repeat(64),
                    Long.toUnsignedString(((Number) attributes.get("dev")).longValue()),
                    Long.toUnsignedString(((Number) attributes.get("ino")).longValue()), "2026-10-15T00:00:00.123456789Z");
        });
        var creation = new WorkspaceCreationStore(jdbc, manager, guard, new JdbcManagedWorkspaceRegistry(jdbc),
                properties, new ObjectMapper(), Clock.systemUTC());
        creation.setSessions(store(teamEnvironment()), new JdbcWorkspaceLifecycleStore(jdbc, new ObjectMapper(), null));
        return creation;
    }

    @Test
    void changesTheRegistryGrantAndReturnsOnlyThisWorkspacesMembers() {
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state)"
                + " VALUES ('tenant', 'w2', 1, 's', 'second', 'config', 'policy', 'ACTIVE')");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES ('tenant', 'w2', 'member', 'READER'), ('tenant', 'w2', 'only-second', 'OWNER')");
        var owners = List.of(Map.of("actorId", "admin", "role", "OWNER"), Map.of("actorId", "other", "role", "OWNER"));
        assertThat(members.query(OWNER, "w")).isEqualTo(owners);
        for (String role : List.of("READER", "OPERATOR", "OPERATOR", "READER")) {
            assertThat(members.set(OWNER, "w", "member", role)).containsExactly(
                    owners.getFirst(), Map.of("actorId", "member", "role", role), owners.getLast());
            assertThat(registry.accessOf("tenant", "member", "w")).isEqualTo(WorkspaceAccess.valueOf(role));
            assertThat(registry.accessOf("tenant", "member", "w2")).isEqualTo(WorkspaceAccess.READER);
        }
        assertThat(members.set(OWNER, "w", "member", "NONE")).isEqualTo(owners);
        assertThat(members.set(OWNER, "w", "member", "NONE")).isEqualTo(owners);
        assertThat(registry.accessOf("tenant", "member", "w")).isEqualTo(WorkspaceAccess.NONE);
        assertThat(registry.accessOf("tenant", "member", "w2")).isEqualTo(WorkspaceAccess.READER);
        assertThat(jdbc.queryForObject("SELECT role FROM ma_workspace_access WHERE tenant_id = 'foreign'",
                String.class)).isEqualTo("OWNER");
    }

    @Test
    void rejectsOwnerChangesAndConcealsInaccessibleWorkspaces() {
        for (String actor : List.of("admin", "other")) {
            for (String role : List.of("NONE", "READER", "OPERATOR")) {
                assertThatThrownBy(() -> members.set(OWNER, "w", actor, role))
                        .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(403));
            }
        }
        for (String role : List.of("OWNER", "reader", "")) {
            assertThatThrownBy(() -> members.set(OWNER, "w", "member", role))
                    .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(400));
        }
        assertThatThrownBy(() -> members.set(OWNER, "w", "admin ", "NONE"))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(members.query(OWNER, "w")).hasSize(2);
        denied(new TenantContext("foreign", "member"), "w");
        denied(OWNER, "missing");
        var member = new TenantContext("tenant", "member");
        denied(member, "w");
        for (String role : List.of("READER", "OPERATOR")) {
            members.set(OWNER, "w", "member", role);
            denied(member, "w");
        }
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'");
        denied(OWNER, "w");
        jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE'");
        jdbc.update("UPDATE ma_storage SET storage_kind = 'EXTERNAL'");
        denied(OWNER, "w");
    }

    private void denied(TenantContext caller, String workspace) {
        assertThatThrownBy(() -> members.query(caller, workspace))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(404));
        assertThatThrownBy(() -> members.set(caller, workspace, "target", "READER"))
                .isInstanceOfSatisfying(ManagedAgentException.class, e -> assertThat(e.getStatus()).isEqualTo(404));
    }

    @Test
    void serializesConcurrentFirstGrants() throws Exception {
        var start = new CyclicBarrier(2);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            var writes = List.of("READER", "OPERATOR").stream().map(role -> executor.submit(() -> {
                start.await(5, TimeUnit.SECONDS);
                assertThat(members.set(OWNER, "w", "member", role))
                        .contains(Map.of("actorId", "member", "role", role));
                return role;
            })).toList();
            for (var write : writes) {
                write.get(10, TimeUnit.SECONDS);
            }
        }
        assertThat(members.query(OWNER, "w")).hasSize(3);
    }
}
