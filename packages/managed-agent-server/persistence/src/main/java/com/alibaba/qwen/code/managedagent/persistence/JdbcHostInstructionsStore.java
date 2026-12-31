package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.session.HostInstructionsStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.Arrays;

/**
 * The host's instructions of a Session and the text frozen per Turn. Each text is stored once, as an immutable
 * Session resource; rows and receipts name that resource. See
 * docs/design/2026-12-30-managed-host-instructions.md.
 */
@Repository
@Qualifier("managedAgentTransactionManager")
public class JdbcHostInstructionsStore implements HostInstructionsStore {
    private static final String REPLACE = "SET_HOST_INSTRUCTIONS";
    private static final String BIND_WAKE = "BIND_HOST_INSTRUCTIONS";
    private static final ReceiptNamespace NAMESPACE = ReceiptNamespace.SESSION_COMMAND;
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final Clock clock;
    private final JdbcManagedWorkspaceRegistry workspaces;
    private final JournalResourceWrites resources;
    private final String defaultWorkspaceId;
    private final boolean enabled;

    private record Row(String status, String workspaceId, boolean child, String resourceId, long revision) {
    }

    public JdbcHostInstructionsStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json, @Qualifier("managedAgentClock") Clock clock,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings settings) {
        this.jdbc = jdbc;
        this.json = json;
        this.clock = clock;
        this.workspaces = workspaces;
        this.resources = new JournalResourceWrites(null, new JournalStoreRows(jdbc, null), jdbc, null);
        this.defaultWorkspaceId = settings.getSessionStore().getWorkspaceId();
        this.enabled = settings.isHostInstructionsEnabled();
    }

    /** Whether the deployment lets a host set instructions. */
    public boolean enabled() {
        return enabled;
    }

    @Override
    public SessionInstructions read(String tenantId, String sessionId) {
        Row session = row(tenantId, sessionId, false);
        return new SessionInstructions(session.revision(), text(tenantId, sessionId, session.resourceId()));
    }

    @Override
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public SessionInstructions replace(String tenantId, String actorId, String sessionId, String idempotencyKey,
            String requestDigest, long expectedRevision, String text, boolean harnessSupported) {
        Row session = row(tenantId, sessionId, true);
        WorkspaceAccess access = session.workspaceId() == null ? WorkspaceAccess.NONE
                : workspaces.accessOf(tenantId, actorId, session.workspaceId());
        byte[] actor = actorId.getBytes(StandardCharsets.UTF_8);
        String scope = ManagedSchemaKeys.key(REPLACE, sessionId, actorId);
        ManagedReceipts.Receipt replay = ManagedReceipts.find(jdbc, NAMESPACE, tenantId, ReceiptScope.ACTOR, scope,
                idempotencyKey, false);
        if (replay != null) {
            if (!requestDigest.equals(replay.requestDigest()) || !sessionId.equals(replay.sessionId())
                    || !REPLACE.equals(replay.operation()) || !Arrays.equals(actor, replay.actorKey())) {
                throw new ManagedAgentException(409, "idempotency_conflict",
                        "The idempotency key was reused with different content.");
            }
            JsonNode saved = saved(replay);
            return new SessionInstructions(saved.required("revision").longValue(),
                    text(tenantId, sessionId, saved.required("resourceId").textValue()));
        }
        if (session.workspaceId() != null && !access.atLeast(WorkspaceAccess.OPERATOR)) {
            throw new ManagedAgentException(403, "session_operation_forbidden",
                    "Only a Workspace operator may change the additional instructions.");
        }
        if (!enabled || !harnessSupported || session.child()) {
            throw unsupported();
        }
        if (!"ACTIVE".equals(session.status())) {
            throw new ManagedAgentException(409, "session_not_active", "The Session does not accept changes.");
        }
        if (session.revision() != expectedRevision) {
            throw new ManagedAgentException(409, "additional_instructions_revision_conflict",
                    "The revision of the additional instructions changed.");
        }
        long revision = expectedRevision + 1;
        String resourceId = publish(tenantId, sessionId, session, text);
        long now = clock.millis();
        jdbc.update("UPDATE ma_session SET host_instructions_resource_id = ?, host_instructions_revision = ?,"
                + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ? AND session_id = ?",
                resourceId, revision, now, tenantId, sessionId);
        ManagedReceipts.insert(jdbc, NAMESPACE, tenantId, ReceiptScope.ACTOR, scope, idempotencyKey, requestDigest,
                REPLACE, actor, sessionId, null, "COMPLETED", session.status(), true, now);
        save(ReceiptScope.ACTOR, tenantId, scope, idempotencyKey, revision, resourceId);
        return new SessionInstructions(revision, text);
    }

    /**
     * The text of a Turn that the Harness started itself, or null. The first answer for an input is recorded, so
     * a recovered Turn keeps its text. Runs in the transaction that checked the writer.
     */
    public ToolResultResourceRef bindWake(String tenantId, String sessionId, String inputId) {
        String key = ManagedSchemaKeys.key(BIND_WAKE, inputId);
        ManagedReceipts.Receipt bound = ManagedReceipts.find(jdbc, NAMESPACE, tenantId, ReceiptScope.SESSION, sessionId,
                key, false);
        if (bound != null) {
            return ref(jdbc, tenantId, sessionId, saved(bound).required("resourceId").textValue());
        }
        Row session = row(tenantId, sessionId, true);
        ManagedReceipts.insert(jdbc, NAMESPACE, tenantId, ReceiptScope.SESSION, sessionId, key, "", BIND_WAKE,
                null, sessionId, null, "COMPLETED", session.status(), true, clock.millis());
        save(ReceiptScope.SESSION, tenantId, sessionId, key, session.revision(), session.resourceId());
        return ref(jdbc, tenantId, sessionId, session.resourceId());
    }

    /** Runs in the creation transaction: saves the initial text and freezes it for the first Turn. */
    Admission created(SessionCreationCommand command, Admission admission) {
        return created(command.tenantId(), admission, command.hostInstructions());
    }

    Admission created(String tenantId, Admission admission, String text) {
        if (text == null || admission.replayed()) {
            return admission;
        }
        if (!enabled) {
            throw unsupported();
        }
        return start(tenantId, admission, text);
    }

    /** Runs in the child creation transaction: the child starts from the text of its parent's Turn. */
    Admission createdChild(String tenantId, Admission admission, SessionLineage lineage) {
        if (lineage.hostInstructionsResourceId() == null || admission.replayed() || !enabled) {
            return admission;
        }
        return start(tenantId, admission,
                text(tenantId, lineage.parentSessionId(), lineage.hostInstructionsResourceId()));
    }

    /** Runs in the admission transaction, which holds the Session row lock. A null override inherits. */
    Admission admitted(String tenantId, Admission admission, String override) {
        if (admission.replayed() || override == null && !enabled) {
            return admission;
        }
        if (!enabled) {
            throw unsupported();
        }
        Row session = row(tenantId, admission.sessionId(), false);
        freeze(tenantId, admission, override == null ? session.resourceId()
                : publish(tenantId, admission.sessionId(), session, override));
        return admission;
    }

    private Admission start(String tenantId, Admission admission, String text) {
        String resourceId = publish(tenantId, admission.sessionId(), row(tenantId, admission.sessionId(), false), text);
        jdbc.update("UPDATE ma_session SET host_instructions_resource_id = ?, host_instructions_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", resourceId, tenantId, admission.sessionId());
        if (admission.turnId() != null) {
            freeze(tenantId, admission, resourceId);
        }
        return admission;
    }

    private void freeze(String tenantId, Admission admission, String resourceId) {
        if (resourceId != null) {
            jdbc.update("UPDATE ma_turn SET host_instructions_resource_id = ? WHERE tenant_id = ? AND session_id = ?"
                    + " AND turn_id = ?", resourceId, tenantId, admission.sessionId(), admission.turnId());
        }
    }

    /** The resource with the text; null for an empty text, which needs none. */
    private String publish(String tenantId, String sessionId, Row session, String text) {
        return text.isEmpty() ? null : resources.publishSessionInstructions(tenantId,
                session.workspaceId() == null ? defaultWorkspaceId : session.workspaceId(), sessionId,
                InstructionTexts.HOST_KIND, text).resourceId();
    }

    private String text(String tenantId, String sessionId, String resourceId) {
        if (resourceId == null) {
            return "";
        }
        var found = jdbc.queryForList("SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                + " AND resource_id = ? AND kind = ?", byte[].class, tenantId, sessionId, resourceId,
                InstructionTexts.HOST_KIND);
        if (found.isEmpty()) {
            throw missing();
        }
        return new String(found.getFirst(), StandardCharsets.UTF_8);
    }

    static ToolResultResourceRef ref(JdbcTemplate jdbc, String tenantId, String sessionId, String resourceId) {
        if (resourceId == null) {
            return null;
        }
        var found = jdbc.query("SELECT schema_version, byte_length, sha256 FROM ma_resource WHERE tenant_id = ?"
                + " AND session_id = ? AND resource_id = ? AND kind = ?",
                (row, index) -> new ToolResultResourceRef(resourceId, InstructionTexts.HOST_KIND,
                        row.getInt("schema_version"), row.getLong("byte_length"), row.getString("sha256")),
                tenantId, sessionId, resourceId, InstructionTexts.HOST_KIND);
        if (found.isEmpty()) {
            throw missing();
        }
        return found.getFirst();
    }

    private Row row(String tenantId, String sessionId, boolean lock) {
        var found = jdbc.query("SELECT status, workspace_id, parent_session_id, host_instructions_resource_id,"
                + " host_instructions_revision FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                + (lock ? " FOR UPDATE" : ""), (row, index) -> new Row(row.getString("status"),
                        row.getString("workspace_id"), row.getString("parent_session_id") != null,
                        row.getString("host_instructions_resource_id"),
                        row.getLong("host_instructions_revision")), tenantId, sessionId);
        if (found.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "The Session was not found.");
        }
        return found.getFirst();
    }

    private void save(ReceiptScope scopeKind, String tenantId, String scope, String key, long revision,
            String resourceId) {
        jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE receipt_key = ?",
                json.createObjectNode().put("revision", revision).put("resourceId", resourceId).toString(),
                ManagedSchemaKeys.receiptKey(NAMESPACE, tenantId, scopeKind, scope, key));
    }

    private JsonNode saved(ManagedReceipts.Receipt receipt) {
        try {
            return json.readTree(receipt.resultJson());
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("The receipt of the additional instructions is invalid.", error);
        }
    }

    private static ManagedAgentException unsupported() {
        return new ManagedAgentException(409, "unsupported_feature",
                "Additional instructions are unavailable for this Session.");
    }

    private static IllegalStateException missing() {
        return new IllegalStateException("The resource with the additional instructions is missing.");
    }
}
