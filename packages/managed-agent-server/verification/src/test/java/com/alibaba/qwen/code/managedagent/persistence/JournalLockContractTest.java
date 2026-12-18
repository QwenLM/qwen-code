package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.*;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.IllegalTransactionStateException;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class JournalLockContractTest {
    static final String TENANT = "journal-tenant";
    static final String SESSION = "journal-session";
    static final String TOKEN = "a".repeat(32);
    protected StoreLockTrace trace;
    private JdbcManagedSessionStore raw;
    JdbcManagedSessionStore proxy;
    private TransactionTemplate transactions;
    private int notifications;

    protected DataSource dataSource() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:journal-lock-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        ManagedSchema.initialize(source);
        return source;
    }

    @BeforeEach
    void setUp() {
        trace = new StoreLockTrace(dataSource());
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        raw = VerificationFixtures.managedSessionStore(jdbc, new JdbcManagedExtensionRecordStore(jdbc),
                null, null, null, null, null, bytes -> {
                    assertThat(trace.events()).anyMatch(event -> event.phase() == StoreLockTrace.Phase.COMMIT);
                    notifications++;
                }, WriterCredentialPolicy.unbound());
        proxy = AgentLockContractTest.transactional(raw, trace);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(trace));
        proxy.acquireWriter(TENANT, SESSION, TOKEN, new AcquireWriterRequest("workspace", "writer", 60_000L));
        trace.clear();
    }

    @ParameterizedTest
    @ValueSource(strings = {"commit", "authorize", "seal", "block", "publication", "tool-result", "renew"})
    void journalEntriesUseOneRootAndHeadInTheSameTransaction(String route) {
        switch (route) {
            case "commit" -> proxy.commit(TENANT, SESSION, TOKEN, genesis());
            case "authorize" -> authorize();
            case "seal" -> proxy.sealWriter(TENANT, SESSION, TOKEN, new SealWriterRequest("workspace", "writer", 1));
            case "block" -> proxy.blockRecovery(TENANT, SESSION, TOKEN,
                    new BlockRecoveryRequest("workspace", "writer", 1, "BLOCKED_EXECUTION", "failure"));
            case "publication" -> transactions.execute(status -> raw.lockPublicationWriter(TENANT, "workspace", SESSION, "writer", 1, TOKEN));
            case "tool-result" -> proxy.publishToolResult(TENANT, SESSION, TOKEN,
                    new PublishToolResultRequest("workspace", "writer", 1, "result", "managed-tool-result-content", 1,
                            1, DigestUtils.sha256Hex(new byte[] {1}), "AQ=="));
            case "renew" -> proxy.renewWriter(TENANT, SESSION, TOKEN, new RenewWriterRequest("workspace", "writer", 1, 60_000L));
            default -> throw new IllegalArgumentException(route);
        }
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.assertOneTransaction(TENANT, SESSION);
        assertThat(heads()).isEqualTo(1);
        assertThat(roots()).isEqualTo(1);
    }

    @Test
    void guardFreePublicationWriterTakesNoTenantGuard() {
        // An ordinary publication lane took the Session root instead of the
        // guards; the writer must not take either after it (design
        // 2026-11-04-managed-publication-placement).
        transactions.execute(status -> raw.lockPublicationWriter(TENANT, "workspace", SESSION, "writer", 1, TOKEN,
                false, false));
        assertThat(trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql)).noneMatch(sql -> sql.contains("ma_tenant_guard"));
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.assertOneTransaction(TENANT, SESSION);

        trace.clear();
        transactions.execute(status -> raw.lockPublicationWriter(TENANT, "workspace", SESSION, "writer", 1, TOKEN,
                true, false));
        assertThat(trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql)).anyMatch(sql -> sql.contains("guard_domain = 'placement'"))
                .noneMatch(sql -> sql.contains("guard_domain = 'publication'"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"publication", "placement-publication", "commit", "tool-result"})
    void ordinaryJournalAndPublicationCheckStorageWithoutLocking(String route) {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        String physical = "d".repeat(64);
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                        + " storage_kind, registration_state, registration_revision, registration_json)"
                        + " VALUES (?, 'storage', ?, 'LOCAL', 'REGISTERED', 1, '{}')",
                TENANT, physical);
        jdbc.update("INSERT INTO ma_storage_owner (physical_id, storage_kind, mount_state)"
                + " VALUES (?, 'LOCAL', 'READY')", physical);
        jdbc.update("UPDATE ma_session SET workspace_storage_id = 'storage' WHERE tenant_id = ?", TENANT);
        trace.clear();
        boolean placement = "placement-publication".equals(route);
        switch (route) {
            case "commit" -> proxy.commit(TENANT, SESSION, TOKEN, genesis());
            case "tool-result" -> proxy.publishToolResult(TENANT, SESSION, TOKEN, toolResult(new byte[] {1}));
            default -> transactions.execute(status -> raw.lockPublicationWriter(TENANT, "workspace", SESSION, "writer", 1, TOKEN,
                    placement, false));
        }
        var reads = trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).filter(sql -> sql.contains(" from ma_storage ")
                        || sql.contains(" from ma_storage_owner ")).toList();
        assertThat(reads).hasSize(2).allSatisfy(sql -> assertThat(sql.contains("for update") || sql.contains("for share")).isEqualTo(placement));
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.assertOneTransaction(TENANT, SESSION);
    }

    private List<String> commitStatements() {
        trace.clear();
        proxy.commit(TENANT, SESSION, TOKEN, genesis());
        return trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).toList();
    }

    @Test
    void commitReadsItsSessionRootAndHeadOnce() {
        var statements = commitStatements();
        assertThat(statements.getFirst()).contains(" from ma_session ").endsWith(" for update");
        assertThat(statements).filteredOn(sql -> sql.matches(".*\\b(from|into|update) ma_session .*")).hasSize(1);
        assertThat(statements).filteredOn(sql -> sql.contains(" from ma_session_head ")).hasSize(1);
        assertThat(statements).filteredOn(sql -> sql.contains("unix_timestamp") && !sql.contains("ma_operation")).isEmpty();
    }

    @Test
    void authorizationReadsItsSessionRowOnce() {
        authorize();
        var statements = trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).toList();
        assertThat(statements.getFirst()).contains(" from ma_session ").endsWith(" for update");
        assertThat(statements).filteredOn(sql -> sql.matches(".*\\b(from|into|update) ma_session .*")).hasSize(1);
        assertThat(statements).filteredOn(sql -> sql.contains(" from ma_session_head ")).hasSize(1);
    }

    @Test
    void authorizationFencesDrainingHeadAndRejectsHarnessOnlyHead() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING' WHERE tenant_id = ?", TENANT);
        assertThatThrownBy(this::authorize)
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_lifecycle_active"));

        jdbc.update("UPDATE ma_session_head SET head_kind = 'HARNESS', journal_revision = NULL,"
                + " committed_sequence = NULL, writer_generation = NULL, activation_epoch = NULL"
                + " WHERE tenant_id = ?", TENANT);
        assertThatThrownBy(this::authorize)
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_lifecycle_active"));

        jdbc.update("UPDATE ma_session_head SET phase = 'OPEN' WHERE tenant_id = ?", TENANT);
        assertThatThrownBy(this::authorize)
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_not_found"));
    }

    @Test
    void authorizationRefusesARetiredSession() {
        new ManagedSchemaJdbcTemplate(trace).update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ?", TENANT);
        assertThatThrownBy(this::authorize)
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("tool_output_session_retired"));
    }

    @Test
    void renewReadsItsSessionRootAndHeadOnce() {
        proxy.renewWriter(TENANT, SESSION, TOKEN, new RenewWriterRequest("workspace", "writer", 1, 60_000L));
        var statements = trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).toList();
        assertThat(statements.getFirst()).contains(" from ma_session ").endsWith(" for update");
        assertThat(statements).filteredOn(sql -> sql.matches(".*\\b(from|into|update) ma_session .*")).hasSize(1);
        assertThat(statements).filteredOn(sql -> sql.contains(" from ma_session_head ")).hasSize(1);
        assertThat(statements).filteredOn(sql -> sql.contains("unix_timestamp") && !sql.contains("ma_operation")).isEmpty();
    }

    @Test
    void activationRenewalUpdatesTheHeadOnce() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        byte[] record = ("{\"managedSession\":{\"kind\":\"activation.changed\",\"payload\":{\"phase\":\"active\","
                + "\"activationId\":\"current\",\"epoch\":2,\"renewalSeq\":1,\"expiresAt\":1000,"
                + "\"workerId\":\"writer\"}}}\n").getBytes(StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                        + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence,"
                        + " last_sequence, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch,"
                        + " record_encoding, record_bytes, byte_length, record_digest, gmt_create)"
                        + " VALUES (?, 'workspace', ?, 1, ?, 'tx-1', 'installActivation', 'command-1', ?, 0, 0, 0, 1,"
                        + " 'writer', ?, 2, 'identity', ?, ?, ?, 1)",
                TENANT, SESSION, ManagedIdentityRefs.commandRef("installActivation", "command-1"), "a".repeat(64),
                "b".repeat(64), record, record.length, DigestUtils.sha256Hex(record));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, activation_epoch = 2, activation_id = 'current',"
                + " activation_phase = 'active', activation_event_epoch = 2, activation_expires_at = 1000,"
                + " activation_head_revision = 1 WHERE tenant_id = ?", TENANT);
        // A boot-bounded writer: the activation branch advertises the boot lease like a plain renewal.
        jdbc.update("INSERT INTO ma_harness_boot (boot_id, instance_id, lease_until, lease_epoch, gmt_create,"
                + " gmt_modified) VALUES ('writer', 'pod', 4102444800000, 1, 1, 1)");
        jdbc.update("UPDATE ma_session_head SET writer_boot_epoch = 1 WHERE tenant_id = ?", TENANT);
        var renewal = new RenewWriterRequest("workspace", "writer", 1, 60_000L, new ActivationRenewal("current", 2, 2, 60_000L));
        long expiresAt = -1;
        // The second call repeats an applied renewal: it extends only the writer lease.
        for (int journalUpdates : new int[] {1, 0}) {
            trace.clear();
            var grant = proxy.renewWriter(TENANT, SESSION, TOKEN, renewal);
            var statements = trace.successful(TENANT, SESSION).stream().map(StoreLockTrace.Event::sql).toList();
            assertThat(statements).filteredOn(sql -> sql.startsWith("update ma_session_head ")).hasSize(1);
            assertThat(statements).filteredOn(sql -> sql.startsWith("update ma_session_journal_tx ")).hasSize(journalUpdates);
            trace.assertRootBeforeHead(TENANT, SESSION);
            trace.assertOneTransaction(TENANT, SESSION);
            if (journalUpdates == 1) {
                expiresAt = grant.activationLease().expiresAt();
                assertThat(expiresAt).isGreaterThan(1000);
            }
            assertThat(grant.activationLease()).isEqualTo(new ActivationLease("current", 2, 2, expiresAt));
            assertThat(grant.bootLease()).isTrue();
            assertThat(column("writer_lease_until", "ma_session_head")).isEqualTo(grant.leaseUntil());
            assertThat(column("activation_expires_at", "ma_session_head")).isEqualTo(expiresAt);
            assertThat(column("activation_lease_until", "ma_session_journal_tx")).isEqualTo(expiresAt);
            assertThat(column("activation_renewal_seq", "ma_session_journal_tx")).isEqualTo(2);
        }
        // A writer without a boot row (older Harness or non-boot writer) must not be advertised a boot lease.
        jdbc.update("UPDATE ma_session_head SET writer_boot_epoch = NULL WHERE tenant_id = ?", TENANT);
        jdbc.update("DELETE FROM ma_harness_boot WHERE boot_id = 'writer'");
        var unbounded = proxy.renewWriter(TENANT, SESSION, TOKEN,
                new RenewWriterRequest("workspace", "writer", 1, 60_000L,
                        new ActivationRenewal("current", 2, 3, 60_000L)));
        assertThat(unbounded.activationLease()).isNotNull();
        assertThat(unbounded.activationLease().renewalSeq()).isEqualTo(3);
        assertThat(unbounded.bootLease()).isFalse();
    }

    private long column(String column, String table) {
        return new ManagedSchemaJdbcTemplate(trace).queryForObject(
                "SELECT " + column + " FROM " + table + " WHERE tenant_id = ?", Long.class, TENANT);
    }

    @Test
    void renewRegistersARootNoWriterRegisteredAndRefusesRetired() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_session SET is_publication_retention_registered = 0 WHERE tenant_id = ?", TENANT);
        proxy.renewWriter(TENANT, SESSION, TOKEN, new RenewWriterRequest("workspace", "writer", 1, 60_000L));
        trace.assertRootBeforeHead(TENANT, SESSION);
        assertThat(jdbc.queryForObject("SELECT is_publication_retention_registered FROM ma_session WHERE tenant_id = ?",
                Integer.class, TENANT)).isEqualTo(1);

        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ?", TENANT);
        assertThatThrownBy(() -> proxy.renewWriter(TENANT, SESSION, TOKEN,
                new RenewWriterRequest("workspace", "writer", 1, 60_000L)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("tool_output_session_retired"));
    }

    @Test
    void approvalSelectionReadsOneStatementWithoutATransaction() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_session SET agent_id = 'qwen-code', workspace_id = 'workspace' WHERE tenant_id = ?", TENANT);
        trace.clear();
        var selection = proxy.approvalSelection(TENANT, SESSION, TOKEN,
                new AuthorizeLifecycleRequest("workspace", "writer", 1));
        assertThat(selection).containsEntry("mode", "yolo").containsEntry("revision", 0L);
        assertThat(trace.events()).noneMatch(event -> event.phase() == StoreLockTrace.Phase.BEGIN);
        assertThat(trace.events()).filteredOn(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .singleElement().satisfies(event -> {
                    assertThat(event.autoCommit()).isTrue();
                    assertThat(event.sql()).doesNotContain("for update");
                });
    }

    @Test
    void readOnlyAuthorizationAuthenticatesInOneStatementWithoutATransaction() {
        proxy.authorizeOrdinaryReadOnly(TENANT, SESSION, TOKEN,
                new AuthorizeLifecycleRequest("workspace", "writer", 1));
        assertThat(trace.events()).noneMatch(event -> event.phase() == StoreLockTrace.Phase.BEGIN);
        assertThat(trace.events()).filteredOn(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .singleElement().satisfies(event -> {
                    assertThat(event.autoCommit()).isTrue();
                    assertThat(event.sql()).doesNotContain("for update");
                });

        trace.clear();
        assertThatThrownBy(() -> proxy.authorizeOrdinaryReadOnly(TENANT, SESSION, TOKEN,
                new AuthorizeLifecycleRequest("workspace", "writer", 1, "legacy-close")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("invalid_managed_session_store_request"));
        assertThat(trace.events()).isEmpty();
    }

    @Test
    void readOnlyAuthorizationChecksPlacementClaimDrainConfigRetirementHeadAndWriter() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_session SET agent_id = 'qwen-code', workspace_id = 'workspace', retired_at = 1"
                + " WHERE tenant_id = ?", TENANT);
        place(jdbc, "ACTIVE");
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind,"
                + " tenant_id, session_id, target_kind, target_id, request_digest, lifecycle_protocol_version,"
                + " request_json, state, phase, gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, 'op-v2', 'CLOSE',"
                + " ?, ?, 'SESSION', ?, 'digest', 2, '{}', 'RUNNING', 'DRAINING', 1, 1)",
                ManagedSchemaKeys.identity("op-v2"), ManagedSchemaKeys.identity(SESSION),
                TENANT, SESSION, ManagedSchemaKeys.identity(SESSION));
        jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision,"
                + " record_resource_id, gmt_create, record_kind, settled_at) VALUES (?, 'workspace', ?,"
                + " 'config_install', ?, 1, 'res-config', 1, 'DOMAIN', NULL)",
                TENANT, SESSION, ManagedMcpSettings.RECORD_ID);
        jdbc.update("UPDATE ma_session_head SET phase = 'DRAINING', workspace_id = 'other', writer_lease_until = 1"
                + " WHERE tenant_id = ?", TENANT);

        readOnlyAndApprovalRefused(proxy, TOKEN, "writer", "writer_credential_invalid");
        jdbc.update("UPDATE ma_session SET harness_instance_id = NULL, harness_owner_boot_id = NULL,"
                + " harness_placement_epoch = 0, harness_placement_state = 'UNASSIGNED' WHERE tenant_id = ?", TENANT);
        readOnlyAndApprovalRefused(proxy, TOKEN, "writer", "workspace_lifecycle_claim_fenced");
        jdbc.update("DELETE FROM ma_operation WHERE tenant_id = ?", TENANT);
        readOnlyAndApprovalRefused(proxy, TOKEN, "writer", "managed_session_lifecycle_active");
        jdbc.update("UPDATE ma_session_head SET head_kind = 'HARNESS', journal_revision = NULL,"
                + " committed_sequence = NULL, writer_generation = NULL, activation_epoch = NULL"
                + " WHERE tenant_id = ?", TENANT);
        readOnlyAndApprovalRefused(proxy, TOKEN, "writer", "managed_session_lifecycle_active");
        jdbc.update("UPDATE ma_session_head SET phase = 'OPEN' WHERE tenant_id = ?", TENANT);
        readOnlyAndApprovalRefused(proxy, TOKEN, "writer", "session_config_recovery_required");
        jdbc.update("UPDATE ma_session_record SET settled_at = 2 WHERE tenant_id = ?", TENANT);
        readOnlyAndApprovalRefused(proxy, TOKEN, "writer", "tool_output_session_retired");
        jdbc.update("UPDATE ma_session SET retired_at = NULL WHERE tenant_id = ?", TENANT);
        readOnlyAndApprovalRefused(proxy, TOKEN, "writer", "managed_session_not_found");
        jdbc.update("UPDATE ma_session_head SET head_kind = 'MANAGED_SESSION', journal_revision = 0,"
                + " committed_sequence = 0, writer_generation = 1, activation_epoch = 0 WHERE tenant_id = ?", TENANT);
        readOnlyAndApprovalRefused(proxy, TOKEN, "writer", "managed_session_not_found");
        jdbc.update("UPDATE ma_session_head SET workspace_id = 'workspace' WHERE tenant_id = ?", TENANT);
        readOnlyAndApprovalRefused(proxy, TOKEN, "writer", "managed_session_writer_conflict");
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = " + ManagedSchemaTime.SQL_NOW
                + " + 60000 WHERE tenant_id = ?", TENANT);
        readOnlyAndApprovalRefused(proxy, TOKEN, "other", "managed_session_writer_conflict");

        proxy.authorizeOrdinaryReadOnly(TENANT, SESSION, TOKEN,
                new AuthorizeLifecycleRequest("workspace", "writer", 1));
        assertThat(proxy.approvalSelection(TENANT, SESSION, TOKEN,
                new AuthorizeLifecycleRequest("workspace", "writer", 1)))
                .containsEntry("mode", "yolo").containsEntry("revision", 0L);
    }

    @Test
    void approvalSelectionHandlesMissingSessionRowAndPermissionRules() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_session SET agent_id = 'qwen-code', workspace_id = 'workspace',"
                + " selected_approval_mode = 'auto-edit', approval_revision = 2,"
                + " permission_rules_json = ? WHERE tenant_id = ?",
                "{\"allow\":[\"Read\"],\"ask\":[],\"deny\":[]}", TENANT);
        var selection = proxy.approvalSelection(TENANT, SESSION, TOKEN,
                new AuthorizeLifecycleRequest("workspace", "writer", 1));
        assertThat(selection).containsEntry("mode", "auto-edit").containsEntry("revision", 2L)
                .containsKey("permissionRules");

        jdbc.update("UPDATE ma_session SET permission_rules_json = '{bad' WHERE tenant_id = ?", TENANT);
        assertThatThrownBy(() -> proxy.approvalSelection(TENANT, SESSION, TOKEN,
                new AuthorizeLifecycleRequest("workspace", "writer", 1)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("approval_selection_conflict"));

        jdbc.update("DELETE FROM ma_session WHERE tenant_id = ?", TENANT);
        trace.clear();
        assertThat(proxy.approvalSelection(TENANT, SESSION, TOKEN,
                new AuthorizeLifecycleRequest("workspace", "writer", 1))).isNull();
        proxy.authorizeOrdinaryReadOnly(TENANT, SESSION, TOKEN,
                new AuthorizeLifecycleRequest("workspace", "writer", 1));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?",
                Integer.class, TENANT)).isZero();
    }

    @Test
    void readOnlyAuthorizationRequiresTheCurrentPlacement() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_session SET agent_id = 'qwen-code', workspace_id = 'workspace' WHERE tenant_id = ?", TENANT);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("k".repeat(32));
        var credentials = new WriterCredentialPolicy(properties);
        var bound = VerificationFixtures.managedSessionStore(jdbc, new JdbcManagedExtensionRecordStore(jdbc),
                null, null, null, null, null, null, credentials);
        String token = credentials.issue(TENANT, "workspace", SESSION, "instance", "writer", 3);
        jdbc.update("UPDATE ma_session_head SET lease_token_hash = ? WHERE tenant_id = ?",
                JournalFencing.tokenHash(token), TENANT);

        readOnlyAndApprovalRefused(bound, token, "writer", "harness_placement_changed");
        place(jdbc, "ACTIVE");
        bound.authorizeOrdinaryReadOnly(TENANT, SESSION, token,
                new AuthorizeLifecycleRequest("workspace", "writer", 1));
        assertThat(bound.approvalSelection(TENANT, SESSION, token,
                new AuthorizeLifecycleRequest("workspace", "writer", 1))).containsEntry("mode", "yolo");
        readOnlyAndApprovalRefused(bound, token, "other", "harness_placement_changed");
        readOnlyAndApprovalRefused(bound, credentials.issue(TENANT, "workspace", SESSION, "instance", "writer", 2),
                "writer", "writer_credential_invalid");
        place(jdbc, "QUIESCING");
        bound.authorizeOrdinaryReadOnly(TENANT, SESSION, token,
                new AuthorizeLifecycleRequest("workspace", "writer", 1));
        assertThat(bound.approvalSelection(TENANT, SESSION, token,
                new AuthorizeLifecycleRequest("workspace", "writer", 1))).containsEntry("mode", "yolo");
        place(jdbc, "RELEASED");
        readOnlyAndApprovalRefused(bound, token, "writer", "harness_placement_released");
    }

    @Test
    void authorizedUserMessageClaimLocksSessionAndHeadOnce() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        var userMessages = new JdbcManagedUserMessageStore(jdbc, new ObjectMapper(), new RequestDigests(), null);
        var transactionalUserMessages = AgentLockContractTest.transactional(userMessages, trace);
        var readCommitted = new TransactionTemplate(new DataSourceTransactionManager(trace));
        readCommitted.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        trace.clear();

        var claimed = readCommitted.execute(status -> {
            String sessionStatus = proxy.authorizeOrdinaryStatus(TENANT, SESSION, TOKEN,
                    new AuthorizeLifecycleRequest("workspace", "writer", 1));
            return transactionalUserMessages.claimWithLockedSession(TENANT, SESSION, sessionStatus, "prompt-1", false);
        });
        assertThat(claimed).isEmpty();
        var statements = trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).toList();
        assertThat(statements.getFirst()).contains(" from ma_session ").endsWith(" for update");
        assertThat(statements).filteredOn(sql -> sql.matches(".*\\b(from|into|update) ma_session .*")).hasSize(1);
        assertThat(statements).filteredOn(sql -> sql.contains(" from ma_session_head ")).hasSize(1);
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.assertOneTransaction(TENANT, SESSION);

        assertThatThrownBy(() -> transactionalUserMessages.claimWithLockedSession(TENANT, SESSION, "ACTIVE", "prompt-1", false))
                .isInstanceOf(IllegalTransactionStateException.class);

        trace.clear();
        assertThat(userMessages.claimWithLockedSession(TENANT, SESSION, "ACTIVE", "prompt-1", false)).isEmpty();
        assertThat(trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql))
                .filteredOn(sql -> sql.contains(" from ma_session ") && sql.contains("for update")).hasSize(1);
    }

    @Test
    void emptyClaimCheckReadsOneStatementWithoutATransaction() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        var request = new AuthorizeLifecycleRequest("workspace", "writer", 1);
        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                + " actor_id, input_json, state) VALUES (?, 'other-session', 'other', 1, 1, 'actor', '[]', 'queued')",
                TENANT);
        trace.clear();
        assertThat(proxy.ordinaryClaimFindsNothing(TENANT, SESSION, TOKEN, request)).isTrue();
        assertThat(trace.events()).noneMatch(event -> event.phase() == StoreLockTrace.Phase.BEGIN);
        assertThat(trace.events()).filteredOn(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .singleElement().satisfies(event -> {
                    assertThat(event.autoCommit()).isTrue();
                    assertThat(event.sql()).doesNotContain("for update");
                });

        jdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision,"
                + " actor_id, input_json, state) VALUES (?, ?, 'message', 1, 1, 'actor', '[]', 'queued')",
                TENANT, SESSION);
        assertThat(proxy.ordinaryClaimFindsNothing(TENANT, SESSION, TOKEN, request)).isFalse();
        jdbc.update("UPDATE ma_user_message SET state = 'claimed' WHERE session_id = ?", SESSION);
        assertThat(proxy.ordinaryClaimFindsNothing(TENANT, SESSION, TOKEN, request)).isFalse();
        jdbc.update("UPDATE ma_user_message SET state = 'consumed' WHERE session_id = ?", SESSION);
        assertThat(proxy.ordinaryClaimFindsNothing(TENANT, SESSION, TOKEN, request)).isTrue();
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ?", TENANT);
        assertThat(proxy.ordinaryClaimFindsNothing(TENANT, SESSION, TOKEN, request)).isFalse();
        jdbc.update("DELETE FROM ma_session WHERE tenant_id = ?", TENANT);
        assertThat(proxy.ordinaryClaimFindsNothing(TENANT, SESSION, TOKEN, request)).isFalse();
    }

    @Test
    void commitRegistersARootNoWriterRegistered() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_session SET is_publication_retention_registered = 0 WHERE tenant_id = ?", TENANT);
        commitStatements();
        trace.assertRootBeforeHead(TENANT, SESSION);
        assertThat(jdbc.queryForObject("SELECT is_publication_retention_registered FROM ma_session WHERE tenant_id = ?",
                Integer.class, TENANT)).isEqualTo(1);
    }

    @Test
    void commitRefusesARetiredSession() {
        new ManagedSchemaJdbcTemplate(trace).update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ?", TENANT);
        assertThatThrownBy(() -> proxy.commit(TENANT, SESSION, TOKEN, genesis()))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("tool_output_session_retired"));
    }

    @Test
    void commitRefusesNewWorkWhileTheHeadNamesALifecycleOperation() {
        proxy.commit(TENANT, SESSION, TOKEN, genesis());
        new ManagedSchemaJdbcTemplate(trace).update("UPDATE ma_session_head SET operation_id = 'close' WHERE tenant_id = ?", TENANT);
        byte[] records = ("{\"subtype\":\"managed_session_event_v1\",\"managedSession\":{\"kind\":\"input.accepted\"}}\n"
                + "{\"subtype\":\"managed_session_commit_v1\"}\n").getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(records);
        var turn = new CommitTransactionRequest("workspace", "writer", 1, 1, 0, "turn", "turn.submit", "turn", digest,
                1, 1, 1, digest, null, digest, 0, null, 2, Base64.getEncoder().encodeToString(records), digest, List.of());
        assertThatThrownBy(() -> proxy.commit(TENANT, SESSION, TOKEN, turn))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_admission_closed"));
    }

    @Test
    void ordinaryReplayReturnsBeforeLockingTheHead() {
        proxy.commit(TENANT, SESSION, TOKEN, genesis());
        trace.clear();
        assertThat(proxy.commit(TENANT, SESSION, TOKEN, genesis()).replayed()).isTrue();
        assertThat(heads()).isZero();
        assertThat(notifications).isEqualTo(1);
        assertThat(roots()).isEqualTo(1);
    }

    @Test
    void newToolResultDoesNotLockAMissingResourceOrTenantGuard() {
        proxy.publishToolResult(TENANT, SESSION, TOKEN, toolResult(new byte[] {1}));
        var statements = trace.events().stream()
                .filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).toList();
        assertThat(statements).noneMatch(sql -> sql.contains("ma_tenant_guard"));
        assertThat(statements).filteredOn(sql -> sql.startsWith("select ") && sql.contains(" from ma_resource "))
                .singleElement().satisfies(sql -> assertThat(sql).doesNotContain("for update"));
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.assertOneTransaction(TENANT, SESSION);
    }

    @Test
    void toolResultReplayRequiresTheSameContent() {
        var request = toolResult(new byte[] {1});
        var first = proxy.publishToolResult(TENANT, SESSION, TOKEN, request);
        assertThat(proxy.publishToolResult(TENANT, SESSION, TOKEN, request)).isEqualTo(first);
        assertThatThrownBy(() -> proxy.publishToolResult(TENANT, SESSION, TOKEN, toolResult(new byte[] {2})))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_resource_conflict"));
    }

    @Test
    void toolResultReplayDoesNotReviveACollectedResource() {
        var request = toolResult(new byte[] {1});
        proxy.publishToolResult(TENANT, SESSION, TOKEN, request);
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_resource SET state = 'COLLECTED', inline_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?", TENANT, SESSION, request.resourceId());
        assertThatThrownBy(() -> proxy.publishToolResult(TENANT, SESSION, TOKEN, request))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_resource_corrupt"));
        assertThat(jdbc.queryForObject("SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                + " AND resource_id = ?", String.class, TENANT, SESSION, request.resourceId())).isEqualTo("COLLECTED");
        assertThat(jdbc.queryForObject("SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                + " AND resource_id = ?", byte[].class, TENANT, SESSION, request.resourceId())).isNull();
    }

    private static PublishToolResultRequest toolResult(byte[] bytes) {
        return new PublishToolResultRequest("workspace", "writer", 1, "result", "managed-tool-result-content", 1,
                bytes.length, DigestUtils.sha256Hex(bytes), Base64.getEncoder().encodeToString(bytes));
    }

    @Test
    void standaloneStillPerformsItsRootRead() {
        raw.sealWriter(TENANT, SESSION, TOKEN, new SealWriterRequest("workspace", "writer", 1));
        assertThat(roots()).isEqualTo(1);
        assertThat(heads()).isEqualTo(1);
        assertThat(trace.successful(TENANT, SESSION)).allMatch(StoreLockTrace.Event::autoCommit);
    }

    @Test
    void anUnrelatedTransactionDoesNotProveTheAutocommitConnectionHoldsRoot() {
        var business = new DriverManagerDataSource("jdbc:h2:mem:business-" + UUID.randomUUID(), "sa", "");
        var external = new TransactionTemplate(new DataSourceTransactionManager(business));
        external.executeWithoutResult(status -> raw.sealWriter(TENANT, SESSION, TOKEN,
                new SealWriterRequest("workspace", "writer", 1)));
        // The unrelated transaction is not on this DataSource, so the standalone
        // path still takes its own root lock on the autocommit connection ahead
        // of the head row; it must not skip that lock just because a transaction
        // is active elsewhere.
        assertThat(roots()).isEqualTo(1);
        assertThat(heads()).isEqualTo(1);
        assertThat(trace.successful(TENANT, SESSION)).allMatch(StoreLockTrace.Event::autoCommit);
    }

    @Test
    void rollbackReacquiresTheRootAndOldWritersAreRefused() {
        transactions.executeWithoutResult(status -> {
            proxy.commit(TENANT, SESSION, TOKEN, genesis());
            assertThat(notifications).isZero();
            status.setRollbackOnly();
        });
        assertThat(trace.events()).anyMatch(event -> event.phase() == StoreLockTrace.Phase.ROLLBACK);
        assertThat(notifications).isZero();
        trace.clear();
        assertThat(proxy.commit(TENANT, SESSION, TOKEN, genesis()).replayed()).isFalse();
        assertThat(notifications).isEqualTo(1);
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.clear();
        assertThatThrownBy(() -> proxy.renewWriter(TENANT, SESSION, "b".repeat(32),
                new RenewWriterRequest("workspace", "writer", 1, 60_000L))).isInstanceOf(RuntimeException.class);
        trace.assertRootBeforeHead(TENANT, SESSION);
    }

    @Test
    void eventIngestAuthenticatesInOneStatementWithoutATransaction() {
        proxy.commit(TENANT, SESSION, TOKEN, genesis());
        trace.clear();

        assertThat(authenticateIngest(proxy, TOKEN, "writer", false)).isZero();

        assertThat(trace.events()).noneMatch(event -> event.phase() == StoreLockTrace.Phase.BEGIN);
        assertThat(trace.events()).filteredOn(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .singleElement().satisfies(event -> {
                    assertThat(event.autoCommit()).isTrue();
                    assertThat(event.sql()).doesNotContain("for update");
                });
    }

    @Test
    void eventIngestChecksPlacementThenRetirementThenHeadThenWriter() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        place(jdbc, "ACTIVE");
        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ?", TENANT);
        jdbc.update("UPDATE ma_session_head SET workspace_id = 'other', writer_lease_until = 1 WHERE tenant_id = ?", TENANT);

        ingestRefused(proxy, TOKEN, "writer", false, "writer_credential_invalid");
        jdbc.update("UPDATE ma_session SET harness_instance_id = NULL, harness_owner_boot_id = NULL,"
                + " harness_placement_epoch = 0, harness_placement_state = 'UNASSIGNED' WHERE tenant_id = ?", TENANT);
        ingestRefused(proxy, TOKEN, "writer", false, "tool_output_session_retired");
        jdbc.update("UPDATE ma_session SET retired_at = NULL WHERE tenant_id = ?", TENANT);
        ingestRefused(proxy, TOKEN, "writer", false, "managed_session_not_found");
        jdbc.update("UPDATE ma_session_head SET workspace_id = 'workspace' WHERE tenant_id = ?", TENANT);
        ingestRefused(proxy, TOKEN, "writer", false, "managed_session_writer_conflict");
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = " + ManagedSchemaTime.SQL_NOW
                + " + 60000 WHERE tenant_id = ?", TENANT);
        ingestRefused(proxy, TOKEN, "other", false, "managed_session_writer_conflict");
        assertThat(authenticateIngest(proxy, TOKEN, "writer", false)).isZero();
    }

    @Test
    void eventIngestTellsAMissingSessionRowFromAMissingHead() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ?", TENANT);
        var head = jdbc.queryForObject("SELECT id FROM ma_session_head WHERE tenant_id = ?", Long.class, TENANT);
        jdbc.update("UPDATE ma_session_head SET harness_session_id = 'elsewhere' WHERE id = ?", head);
        ingestRefused(proxy, TOKEN, "writer", false, "tool_output_session_retired");
        jdbc.update("UPDATE ma_session SET session_id = 'elsewhere' WHERE tenant_id = ?", TENANT);
        ingestRefused(proxy, TOKEN, "writer", false, "managed_session_not_found");
        jdbc.update("UPDATE ma_session_head SET harness_session_id = ? WHERE id = ?", SESSION, head);
        assertThat(authenticateIngest(proxy, TOKEN, "writer", false)).isZero();
    }

    @Test
    void eventIngestAcceptsASealedWriterOnlyForAParkMarkerAfterACleanSeal() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        proxy.sealWriter(TENANT, SESSION, TOKEN, new SealWriterRequest("workspace", "writer", 1));
        ingestRefused(proxy, TOKEN, "writer", true, "managed_session_writer_conflict");
        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = journal_revision WHERE tenant_id = ?", TENANT);
        ingestRefused(proxy, TOKEN, "writer", false, "managed_session_writer_conflict");
        assertThat(authenticateIngest(proxy, TOKEN, "writer", true)).isZero();
    }

    @Test
    void eventIngestRequiresTheCurrentPlacement() {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("k".repeat(32));
        var credentials = new WriterCredentialPolicy(properties);
        var bound = VerificationFixtures.managedSessionStore(jdbc, new JdbcManagedExtensionRecordStore(jdbc),
                null, null, null, null, null, null, credentials);
        String token = credentials.issue(TENANT, "workspace", SESSION, "instance", "writer", 3);
        jdbc.update("UPDATE ma_session_head SET lease_token_hash = ? WHERE tenant_id = ?",
                JournalFencing.tokenHash(token), TENANT);

        ingestRefused(bound, token, "writer", false, "harness_placement_changed");
        place(jdbc, "ACTIVE");
        assertThat(authenticateIngest(bound, token, "writer", false)).isZero();
        ingestRefused(bound, token, "other", false, "harness_placement_changed");
        ingestRefused(bound, credentials.issue(TENANT, "workspace", SESSION, "instance", "writer", 2), "writer", false,
                "writer_credential_invalid");
        place(jdbc, "QUIESCING");
        assertThat(authenticateIngest(bound, token, "writer", false)).isZero();
        place(jdbc, "RELEASED");
        ingestRefused(bound, token, "writer", false, "harness_placement_released");
    }

    private static void place(ManagedSchemaJdbcTemplate jdbc, String state) {
        jdbc.update("UPDATE ma_session SET harness_instance_id = 'instance', harness_owner_boot_id = 'writer',"
                + " harness_placement_epoch = 3, harness_placement_state = ? WHERE tenant_id = ?", state, TENANT);
    }

    private void authorize() {
        proxy.authorizeOrdinary(TENANT, SESSION, TOKEN, new AuthorizeLifecycleRequest("workspace", "writer", 1));
    }

    private static long authenticateIngest(JdbcManagedSessionStore store, String token, String writer, boolean sealed) {
        return store.authenticateEventIngest(TENANT, SESSION, token, "workspace", writer, 1, sealed);
    }

    private static void readOnlyAndApprovalRefused(JdbcManagedSessionStore store, String token, String writer,
            String code) {
        var request = new AuthorizeLifecycleRequest("workspace", writer, 1);
        assertThatThrownBy(() -> store.authorizeOrdinaryReadOnly(TENANT, SESSION, token, request))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo(code));
        assertThatThrownBy(() -> store.approvalSelection(TENANT, SESSION, token, request))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo(code));
        assertThatThrownBy(() -> store.ordinaryClaimFindsNothing(TENANT, SESSION, token, request))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo(code));
    }

    private static void ingestRefused(JdbcManagedSessionStore store, String token, String writer, boolean sealed,
            String code) {
        assertThatThrownBy(() -> authenticateIngest(store, token, writer, sealed))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo(code));
    }

    private long roots() {
        return trace.successful(TENANT, SESSION).stream().filter(event -> event.sql().startsWith("select is_publication_retention_registered from ma_session ")
                || event.sql().contains("is_publication_retention_registered, retired_at from ma_session ")).count();
    }

    private long heads() {
        return trace.successful(TENANT, SESSION).stream().filter(StoreLockTrace.Event::mappedHead).count();
    }

    static CommitTransactionRequest genesis() {
        String records = "{\"subtype\":\"session_execution_engine\"}\n{\"subtype\":\"managed_session_header_v1\"}\n";
        byte[] bytes = records.getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(bytes);
        byte[] resource = "context".getBytes(StandardCharsets.UTF_8);
        return new CommitTransactionRequest("workspace", "writer", 1, 0, 0, "transaction", "session.create", "command", digest,
                0, 0, 0, null, null, null, 0, null, 2, Base64.getEncoder().encodeToString(bytes), digest,
                List.of(new CommitResource("context", "managed-context", 1, resource.length,
                        DigestUtils.sha256Hex(resource), Base64.getEncoder().encodeToString(resource))));
    }
}
