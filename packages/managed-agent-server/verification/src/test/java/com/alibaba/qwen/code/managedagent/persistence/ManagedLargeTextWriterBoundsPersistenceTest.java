package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.ChannelInstanceStore.ChannelInstance;
import com.alibaba.qwen.code.managedagent.repository.ChildWorkspaceStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedTaskEventStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ResolvedBinding;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;

import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedLargeTextWriterBoundsPersistenceTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    private ConsolidatedStoreFixture fixture;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager txManager;

    @BeforeEach
    void setUp() {
        fixture = ConsolidatedStoreFixture.open("large-text-bounds");
        ManagedSchema.initialize(fixture.source());
        jdbc = new ManagedSchemaJdbcTemplate(fixture.source());
        txManager = new DataSourceTransactionManager(fixture.source());
        jdbc.update("INSERT INTO ma_session (tenant_id,session_id,session_kind,"
                + "workspace_id,status,gmt_create,gmt_modified)"
                + " VALUES ('tenant','session','CONTROL','workspace','ACTIVE',1,1)");
    }

    @AfterEach
    void tearDown() {
        if (fixture != null) {
            fixture.close();
        }
    }

    @Test
    void sideQueryUsageJsonRejectsPayloadsOver32KiBAndAcceptsBoundedPayloads() {
        Map<String, Object> valid = Map.of("promptTokens", 120, "completionTokens", 45);
        assertThat(SideQueryRequests.encodeUsage(JSON, valid)).contains("promptTokens");
        assertThat(SideQueryRequests.encodeUsage(JSON, null)).isNull();

        Map<String, Object> oversized = Map.of("padding", "a".repeat(SideQueryRequests.MAX_USAGE_BYTES));
        assertThatThrownBy(() -> SideQueryRequests.encodeUsage(JSON, oversized))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("invalid_side_query_result");
                });
    }

    @Test
    void workspaceLifecycleReceiptRejectsOversizedPayloadWhileAllowingExtraHarnessFields() {
        long future = System.currentTimeMillis() + 60_000L;
        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = 'tenant' AND session_id = 'session'");
        jdbc.update("INSERT INTO ma_operation (operation_ref,scope_kind,scope_id,operation_kind,tenant_id,session_id,"
                        + "operation_id,target_kind,target_id,request_digest,request_json,state,phase,delivery_state,"
                        + "claim_generation,claim_until,lifecycle_protocol_version,gmt_create,gmt_modified)"
                        + " VALUES (?,'SESSION',?,'CLOSE','tenant','session','op-1','SESSION',?,'digest','{}',"
                        + "'RUNNING','LIFECYCLE_ONLY','LEASED',1,?,1,1,1)",
                ManagedSchemaKeys.identity("op-1"), ManagedSchemaKeys.identity("session"),
                ManagedSchemaKeys.identity("session"), future);
        jdbc.update("INSERT INTO ma_session_head (tenant_id,workspace_id,session_id,harness_session_id,head_kind,state,"
                        + "phase,operation_id,journal_revision,committed_sequence,writer_generation,activation_epoch,"
                        + "compacted_through_revision,gmt_create,gmt_modified)"
                        + " VALUES ('tenant','workspace','session','session','MANAGED_SESSION','CLOSED','LIFECYCLE_ONLY',"
                        + "'op-1',0,0,0,0,0,1,1)");

        @SuppressWarnings("unchecked")
        ObjectProvider<RuntimeBindingRepository> bindings = mock(ObjectProvider.class);
        JdbcWorkspaceLifecycleStore store = new JdbcWorkspaceLifecycleStore(jdbc, JSON, bindings);
        OperationRecord op = new OperationRecord(
                "tenant", "session", "op-1", OperationKind.CLOSE,
                "digest", "RUNNING", "ADMITTED", "LEASED",
                "ACTIVE", null, "owner", 1L, 0, null, 1);

        ObjectNode oversized = JSON.createObjectNode();
        oversized.put("protocolVersion", 1);
        oversized.put("operationId", "op-1");
        oversized.put("kind", "close");
        oversized.put("neverInitialized", true);
        oversized.putArray("effects");
        oversized.putObject("sessionKey")
                .put("tenantId", "tenant")
                .put("workspaceId", "workspace")
                .put("sessionId", "session");
        oversized.put("padding", "x".repeat(JdbcWorkspaceLifecycleStore.MAX_EFFECTS_RECEIPT_BYTES));

        assertThatThrownBy(() -> store.saveEffects(op, oversized))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("workspace_lifecycle_receipt_invalid"));

        // Extra Harness metadata keys (phase, toolProfile) remain accepted within the 65,535-byte bound.
        oversized.remove("padding");
        oversized.put("phase", "effects");
        oversized.put("toolProfile", "hosted-workspace-files/1");
        store.saveEffects(op, oversized);
        String saved = jdbc.queryForObject(
                "SELECT lifecycle_effects_receipt_json FROM ma_operation WHERE operation_id = 'op-1'",
                String.class);
        assertThat(saved).contains("hosted-workspace-files/1");
    }

    @Test
    void sshWorkspaceReserveRejectsUnexpectedIdentityKeysAndOversizedRegistration() {
        JdbcSshWorkspaceStore store = new JdbcSshWorkspaceStore(jdbc, txManager);
        var op = store.begin("tenant", "actor", "idem-1", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", op.operationId(), "owner-1");
        assertThat(intent).isNotNull();

        Map<String, Object> badKeysIdentity = new LinkedHashMap<>();
        badKeysIdentity.put("root", "/work/project");
        badKeysIdentity.put("hostId", "host-1");
        badKeysIdentity.put("device", "dev-1");
        badKeysIdentity.put("inode", "ino-1");
        badKeysIdentity.put("birthTime", "2026-01-01T00:00:00Z");
        badKeysIdentity.put("unexpected", "boom");
        Map<String, Object> badKeysReg = sshRegistration(intent, badKeysIdentity, "darwin");
        assertThatThrownBy(() -> store.reserve(intent, "owner-1", badKeysReg))
                .isInstanceOf(RuntimeBrokerException.class);

        Map<String, Object> hugeIdentity = new LinkedHashMap<>();
        hugeIdentity.put("root", "/work/project");
        hugeIdentity.put("hostId", "host-1");
        hugeIdentity.put("device", "dev-1");
        hugeIdentity.put("inode", "ino-1");
        hugeIdentity.put("birthTime", "b".repeat(JdbcSshWorkspaceStore.MAX_REGISTRATION_JSON_BYTES));
        Map<String, Object> hugeReg = sshRegistration(intent, hugeIdentity, "darwin");
        assertThatThrownBy(() -> store.reserve(intent, "owner-1", hugeReg))
                .isInstanceOf(RuntimeBrokerException.class);
    }

    @Test
    void externalStorageCapabilityUpdateRejectsRegistrationOver65535Bytes() {
        ExternalStorageRegistrationStore store = new ExternalStorageRegistrationStore(jdbc, txManager);
        String pad = "p".repeat(ExternalStorageRegistrationStore.MAX_REGISTRATION_JSON_BYTES);
        String seededJson = "{\"identity\":{\"providerId\":\"prov-1\",\"physicalKey\":\"phys-1\","
                + "\"registrationRevision\":1},"
                + "\"alias\":{\"tenantWorkspaceId\":\"ext-ws-1\",\"mountRoot\":\"/ext/root\","
                + "\"aliasPath\":\"/ext/root\",\"foregroundShellSupported\":false,"
                + "\"futureMetadata\":\"" + pad + "\"}}";
        var decoded = ExternalStorageRegistry.decodeRegistration(seededJson);
        assertThat(decoded).isNotNull();
        String ownerKey = decoded.ownerKey();
        jdbc.update("INSERT INTO ma_storage_owner (physical_id,tenant_id,storage_id,storage_kind,mount_root,mount_revision)"
                        + " VALUES (?,'tenant','ext-ws-1','EXTERNAL','/ext/root',1)",
                ManagedSchemaKeys.identity(ownerKey));
        jdbc.update("INSERT INTO ma_storage (tenant_id,storage_id,physical_id,alias_path_hash,storage_kind,"
                        + "registration_state,registration_revision,registration_json,gmt_create,gmt_modified)"
                        + " VALUES ('tenant','ext-ws-1',?,?, 'EXTERNAL','REGISTERED',1,?,1,1)",
                ManagedSchemaKeys.identity(ownerKey),
                ManagedSchemaKeys.key("external-storage-alias-path/1", "/ext/root"),
                seededJson);

        assertThatThrownBy(() -> store.updateExternalStorageCapabilities("tenant", "prov-1", "ext-ws-1", true))
                .isInstanceOf(RuntimeBrokerException.class)
                .satisfies(error -> assertThat(((RuntimeBrokerException) error).getCode())
                        .isEqualTo("workspace_unavailable"));
        assertThat(jdbc.queryForObject(
                "SELECT registration_json FROM ma_storage WHERE tenant_id = 'tenant' AND storage_id = 'ext-ws-1'",
                String.class)).isEqualTo(seededJson);
    }

    @Test
    void sessionWorktreeStoreRejectsOversizedPlanJsonAndIdentityJson() {
        JdbcManagedWorkspaceRegistry registry = new JdbcManagedWorkspaceRegistry(jdbc);
        WorkspaceStorageGuard guard = mock(WorkspaceStorageGuard.class);
        JdbcSessionWorktreeStore store = VerificationFixtures.configure(
                new JdbcSessionWorktreeStore(jdbc, registry, guard));

        SessionWorktreeStore.Row dummyRow = new SessionWorktreeStore.Row(
                "tenant", "session", "workspace", "wt-1", "PREPARING",
                null, null, "op-wt", "owner", 1L, null, "PREPARING", 0, 1L, null, "actor");
        String hugeIdentity = "{\"gitdir\":\"" + "g".repeat(JdbcSessionWorktreeStore.MAX_WORKTREE_JSON_BYTES) + "\"}";
        assertThatThrownBy(() -> store.complete(dummyRow, "owner", "READY", hugeIdentity, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("worktree_identity_conflict"));

        Plan hugePlan = new Plan(
                "tenant", "workspace", 1L, "storage-1", ".", "cfg-1", 1L,
                "/work", "d1:i1:t1", ".", ".", "/work/.git", "common-id",
                "b".repeat(JdbcSessionWorktreeStore.MAX_WORKTREE_JSON_BYTES),
                "0".repeat(40), "wt-1", "/work/.wt/wt-1", ".", "branch-1",
                null, "ssh-node-1");
        var binding = new ContextBinding(
                "tenant", "workspace", 1L, "storage-1", ".", "cfg-1", 1L);
        var resolved = new ResolvedBinding(binding, "cfg-1", "pol-1");
        jdbc.update("INSERT INTO ma_storage (tenant_id,storage_id,physical_id,storage_kind,"
                        + "registration_state,registration_revision,registration_json,gmt_create,gmt_modified)"
                        + " VALUES ('tenant','storage-1',?,'SSH_LOCAL','REGISTERED',1,?,1,1)",
                ManagedSchemaKeys.identity("ssh-phys-1"),
                "{\"nodeId\":\"ssh-node-1\",\"platform\":\"linux\",\"identity\":{\"root\":\"/work\","
                        + "\"hostId\":\"h1\",\"device\":\"d1\",\"inode\":\"i1\",\"birthTime\":\"t1\"}}");

        assertThatThrownBy(() -> store.admit("tenant", "actor", "session", hugePlan, resolved))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("worktree_layout_unsupported"));
    }

    @Test
    void taskEventStoreRejects513thDistinctOutputStreamWithoutAdvancingSequence() {
        JdbcManagedTaskEventStore events = new JdbcManagedTaskEventStore(jdbc);
        for (int i = 0; i < ManagedTaskEventStore.OUTPUT_RANGE_BOUND; i++) {
            long seq = events.appendOutput("tenant", "session", "task-1", "x", false,
                    "cap-" + i, "stdout", 0L, 1L, i + 1L);
            events.markOutputArchived("tenant", "session", "task-1", seq);
            events.expireThrough("tenant", "session", "task-1", seq);
        }
        assertThat(events.positions("tenant", "session", "task-1").lastSequence())
                .isEqualTo(ManagedTaskEventStore.OUTPUT_RANGE_BOUND);

        // Appending a 513th distinct stream key refuses BEFORE advancing last_sequence.
        assertThatThrownBy(() -> events.appendOutput("tenant", "session", "task-1", "x", false,
                "cap-overflow", "stdout", 0L, 1L, 9999L))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo(ManagedTaskEventStore.CODE_ADMISSION_REFUSED));
        assertThat(events.positions("tenant", "session", "task-1").lastSequence())
                .isEqualTo(ManagedTaskEventStore.OUTPUT_RANGE_BOUND);

        // Continuing an already-tracked stream still succeeds.
        long continued = events.appendOutput("tenant", "session", "task-1", "y", false,
                "cap-0", "stdout", 1L, 2L, 10_000L);
        assertThat(continued).isEqualTo(ManagedTaskEventStore.OUTPUT_RANGE_BOUND + 1L);
    }

    @Test
    void clientFilesRelayStoreRejectsPayloadsOverMediumtextLimit() {
        ClientFilesRelayStore store = new ClientFilesRelayStore(jdbc);
        String oversized = "a".repeat(ManagedAgentSettings.ClientFiles.MAX_PAYLOAD_BYTES + 1);
        assertThatThrownBy(() -> store.enqueue("tenant", "session", 1L, "req-1", oversized, 10_000L, 1L))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("payload_json");
        assertThatThrownBy(() -> store.enqueueBounded("tenant", "session", 1L, "req-1", oversized, 10_000L, 1L, 32))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("payload_json");
        assertThatThrownBy(() -> store.answer("tenant", "session", 1L, "conn-1", "req-1", oversized, 1L))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("response_json");
    }

    @Test
    void channelInstanceStoreRejectsPolicyJsonOverMediumtextLimit() {
        JdbcChannelInstanceStore store = new JdbcChannelInstanceStore(jdbc);
        String oversizedPolicy = "{\"adapter\":\"slack\",\"pad\":\""
                + "a".repeat(JdbcChannelInstanceStore.MAX_POLICY_JSON_BYTES) + "\"}";
        ChannelInstance candidate = new ChannelInstance(
                "tenant", "ch-1", "slack", "acct-1", 1L, "connected",
                "actor-1", "workspace", ".", oversizedPolicy, 1L, 1L);
        assertThatThrownBy(() -> store.register(candidate))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("policy_json");
    }

    @Test
    void sideQueryConversationRejectsOversizedTurnIdAndManagedActionValidationRejectsNullOrOversizedResource() {
        String maxTurnId = "t".repeat(SideQueryConversation.MAX_TURN_ID_BYTES);
        String validLine = "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":"
                + "{\"kind\":\"input.accepted\",\"payload\":{\"turnId\":\"" + maxTurnId
                + "\",\"source\":\"user\"}}}";
        byte[] validBytes = validLine.getBytes(StandardCharsets.UTF_8);
        String validDigest = DigestUtils.sha256Hex(validBytes);
        String commit1 = DigestUtils.sha256Hex("commit-1");
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id,workspace_id,session_id,journal_revision,command_ref,"
                        + "transaction_id,operation,command_id,content_digest,first_sequence,last_sequence,event_count,"
                        + "previous_commit_digest,commit_digest,writer_generation,writer_id,writer_token_hash,"
                        + "activation_epoch,record_encoding,record_bytes,byte_length,record_digest,gmt_create)"
                        + " VALUES ('tenant','workspace','session',1,?,'tx-1','commit','cmd-1',?,1,1,1,NULL,?,"
                        + "1,'writer-1',?,1,'jsonl',?,?,?,1)",
                ManagedSchemaKeys.identity("cmd-ref-1"), validDigest, commit1,
                DigestUtils.sha256Hex("token"), validBytes, validBytes.length, validDigest);
        assertThat(SideQueryConversation.capture(jdbc, "tenant", "session", 1L, 1L, commit1, null)
                .journalRevision()).isEqualTo(1L);

        String longTurnId = "t".repeat(SideQueryConversation.MAX_TURN_ID_BYTES + 1);
        String recordLine = "{\"subtype\":\"managed_session_event_v1\",\"managedSession\":"
                + "{\"kind\":\"input.accepted\",\"payload\":{\"turnId\":\"" + longTurnId
                + "\",\"source\":\"user\"}}}";
        byte[] recordBytes = recordLine.getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(recordBytes);
        String commit2 = DigestUtils.sha256Hex("commit-2");
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id,workspace_id,session_id,journal_revision,command_ref,"
                        + "transaction_id,operation,command_id,content_digest,first_sequence,last_sequence,event_count,"
                        + "previous_commit_digest,commit_digest,writer_generation,writer_id,writer_token_hash,"
                        + "activation_epoch,record_encoding,record_bytes,byte_length,record_digest,gmt_create)"
                        + " VALUES ('tenant','workspace','session',2,?,'tx-2','commit','cmd-2',?,2,2,1,?,?,"
                        + "1,'writer-1',?,1,'jsonl',?,?,?,2)",
                ManagedSchemaKeys.identity("cmd-ref-2"), digest, commit1, commit2,
                DigestUtils.sha256Hex("token"), recordBytes, recordBytes.length, digest);

        assertThatThrownBy(() -> SideQueryConversation.capture(jdbc, "tenant", "session", 2L, 2L, commit2, null))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(409);
                    assertThat(ex.getCode()).isEqualTo("side_query_history_unavailable");
                });

        // ManagedActionJournalValidation: null resource bytes and oversized JSON both fail cleanly with 400.
        ObjectNode ref = JSON.createObjectNode()
                .put("resourceId", "res-1")
                .put("kind", "managed-action-options")
                .put("schemaVersion", 1)
                .put("byteLength", 2)
                .put("digest", DigestUtils.sha256Hex("{}"));
        StoredResource nullBytesResource = new StoredResource(
                "res-1", "managed-action-options", 1, 2L, DigestUtils.sha256Hex("{}"), null);
        assertThatThrownBy(() -> ManagedActionJournalValidation.resource(ref, "managed-action-options",
                id -> nullBytesResource))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("managed_session_action_rejected"));

        String oversizedJson = "{\"k\":\"" + "x".repeat(ManagedActionJournalValidation.MAX_ACTION_JSON_BYTES) + "\"}";
        assertThatThrownBy(() -> ManagedActionJournalValidation.read(oversizedJson))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("managed_session_action_rejected"));
    }

    @Test
    void extensionPackageRepositoryRejectsPermissionDeclarationsOverMediumtextLimit() {
        @SuppressWarnings("unchecked")
        ObjectProvider<SecretProtector> secrets = mock(ObjectProvider.class);
        when(secrets.getIfAvailable()).thenReturn(null);
        JdbcExtensionPackageRepository repo = new JdbcExtensionPackageRepository(jdbc, txManager, JSON, secrets);

        String oversized = "{\"schemaVersion\":1,\"pad\":\""
                + "x".repeat(JdbcExtensionPackageRepository.MAX_PERMISSION_DECLARATIONS_BYTES) + "\"}";
        assertThatThrownBy(() -> repo.preparePublish(
                "tenant", "actor", "workspace", null, "ext_00000000-0000-0000-0000-000000000001",
                "a".repeat(64), "op-1", "b".repeat(64), "{}", null, null, false, oversized, write -> {}))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(400);
                    assertThat(ex.getCode()).isEqualTo("extension_permission_declarations_too_large");
                });
    }

    @Test
    void childWorkspaceStoreRejectsConflictPathsOverMediumtextLimit() {
        JdbcChildWorkspaceStore store = new JdbcChildWorkspaceStore(jdbc, txManager);
        jdbc.update("INSERT INTO ma_storage_owner (physical_id,tenant_id,storage_id,storage_kind,mount_state,"
                        + "mount_root,mount_revision) VALUES (?,'tenant','storage-1','LOCAL','READY','/tmp/ws',1)",
                ManagedSchemaKeys.identity("phys-child-1"));
        jdbc.update("INSERT INTO ma_storage (tenant_id,storage_id,physical_id,storage_kind,registration_state,"
                        + "registration_revision,registration_json,mount_revision,gmt_create,gmt_modified)"
                        + " VALUES ('tenant','storage-1',?,'LOCAL','REGISTERED',1,'{}',1,1,1)",
                ManagedSchemaKeys.identity("phys-child-1"));
        jdbc.update("INSERT INTO ma_workspace (tenant_id,workspace_id,workspace_generation,storage_id,display_name,"
                        + "config_ref,policy_ref,state,gmt_create,gmt_modified)"
                        + " VALUES ('tenant','workspace',1,'storage-1','Parent','cfg','pol','ACTIVE',1,1)");

        ContextBinding parent = new ContextBinding("tenant", "workspace", 1L, "storage-1", ".", "cfg", 1L);
        ChildWorkspaceStore.Row admitted = store.admit("tenant", "session", "run-1", parent, 1L);
        ChildWorkspaceStore.Row claimed = store.claim(admitted, "worker-1", 2L, 60_000L);
        assertThat(claimed).isNotNull();
        List<String> oversizedConflicts = List.of("c".repeat(JdbcChildWorkspaceStore.MAX_CONFLICT_PATHS_BYTES));
        assertThatThrownBy(() -> store.transition(claimed, "worker-1", ChildWorkspaceStore.CONFLICTED,
                ChildWorkspaceStore.columns("conflict_paths", oversizedConflicts), 3L))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Conflict paths");
    }

    private static Map<String, Object> sshRegistration(SshWorkspaceStore.Intent intent,
            Map<String, Object> identity, String platform) {
        Map<String, Object> registration = new LinkedHashMap<>();
        registration.put("nodeId", intent.nodeId());
        registration.put("qwenVersion", "0.25.1");
        registration.put("platform", platform);
        registration.put("identity", identity);
        registration.put("marker", Map.of(
                "version", 1,
                "tenantId", intent.tenantId(),
                "storageId", intent.storageId(),
                "registrationId", intent.registrationId()));
        return registration;
    }
}
