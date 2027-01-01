package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.DisabledSkillsStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.Arrays;
import java.util.List;

/**
 * The Skills that the host of a Session disabled and the list frozen per Turn; a stored null is an empty list.
 * See docs/design/2026-12-30-managed-disabled-skills.md.
 */
@Repository
@Qualifier("managedAgentTransactionManager")
public class JdbcDisabledSkillsStore implements DisabledSkillsStore {
    private static final TypeReference<List<String>> NAMES = new TypeReference<>() { };
    private static final TypeReference<SessionDisabledSkills> RESULT = new TypeReference<>() { };
    private static final String REPLACE = "SET_DISABLED_SKILLS";
    private static final String BIND_WAKE = "BIND_DISABLED_SKILLS";
    private static final ReceiptNamespace NAMESPACE = ReceiptNamespace.SESSION_COMMAND;
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final Clock clock;
    private final JdbcManagedWorkspaceRegistry workspaces;
    private final boolean enabled;

    private record Row(String status, String workspaceId, boolean child, String names, long revision) {
    }

    public JdbcDisabledSkillsStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json, @Qualifier("managedAgentClock") Clock clock,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings settings) {
        this.jdbc = jdbc;
        this.json = json;
        this.clock = clock;
        this.workspaces = workspaces;
        this.enabled = settings.isSkillDisablingEnabled();
    }

    @Override
    public boolean enabled() {
        return enabled;
    }

    @Override
    public SessionDisabledSkills read(String tenantId, String sessionId) {
        Row session = row(tenantId, sessionId, false);
        return new SessionDisabledSkills(session.revision(),
                session.names() == null ? List.of() : names(json, session.names()));
    }

    @Override
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public SessionDisabledSkills replace(String tenantId, String actorId, String sessionId, String idempotencyKey,
            String requestDigest, long expectedRevision, List<String> names, boolean harnessSupported) {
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
            return read(json, replay.resultJson(), RESULT);
        }
        if (session.workspaceId() != null && !access.atLeast(WorkspaceAccess.OPERATOR)) {
            throw new ManagedAgentException(403, "session_operation_forbidden",
                    "Only a Workspace operator may change the disabled Skills.");
        }
        if (!enabled || !harnessSupported || session.child()) {
            throw unsupported();
        }
        if (!"ACTIVE".equals(session.status())) {
            throw new ManagedAgentException(409, "session_not_active", "The Session does not accept changes.");
        }
        if (session.revision() != expectedRevision) {
            throw new ManagedAgentException(409, "disabled_skills_revision_conflict",
                    "The revision of the disabled Skills changed.");
        }
        SessionDisabledSkills result = new SessionDisabledSkills(expectedRevision + 1, names);
        long now = clock.millis();
        jdbc.update("UPDATE ma_session SET disabled_skills_json = ?, disabled_skills_revision = ?,"
                + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ? AND session_id = ?",
                stored(names), result.revision(), now, tenantId, sessionId);
        ManagedReceipts.insert(jdbc, NAMESPACE, tenantId, ReceiptScope.ACTOR, scope, idempotencyKey, requestDigest,
                REPLACE, actor, sessionId, null, "COMPLETED", session.status(), true, now);
        saveResult(ReceiptScope.ACTOR, tenantId, scope, idempotencyKey, write(result));
        return result;
    }

    /**
     * The names for a Turn that the Harness started itself, or null for none. The first answer for an input is
     * recorded, so a recovered Turn keeps its list. Runs in the transaction that checked the writer.
     */
    List<String> bindWake(String tenantId, String sessionId, String inputId) {
        String key = ManagedSchemaKeys.key(BIND_WAKE, inputId);
        ManagedReceipts.Receipt bound = ManagedReceipts.find(jdbc, NAMESPACE, tenantId, ReceiptScope.SESSION, sessionId,
                key, false);
        if (bound != null) {
            return names(json, bound.resultJson());
        }
        Row session = row(tenantId, sessionId, true);
        ManagedReceipts.insert(jdbc, NAMESPACE, tenantId, ReceiptScope.SESSION, sessionId, key, "", BIND_WAKE,
                null, sessionId, null, "COMPLETED", session.status(), true, clock.millis());
        if (session.names() != null) {
            saveResult(ReceiptScope.SESSION, tenantId, sessionId, key, session.names());
        }
        return names(json, session.names());
    }

    /** Runs in the creation transaction: saves the initial list and freezes it for the first Turn. */
    Admission created(SessionCreationCommand command, Admission admission) {
        return created(command.tenantId(), admission, command.disabledSkills());
    }

    Admission created(String tenantId, Admission admission, List<String> names) {
        if (names == null || admission.replayed()) {
            return admission;
        }
        if (!enabled) {
            throw unsupported();
        }
        return start(tenantId, admission, names);
    }

    /** Runs in the child creation transaction: the child starts from the list of its parent's Turn. */
    Admission createdChild(String tenantId, Admission admission, List<String> inherited) {
        return inherited == null || admission.replayed() || !enabled ? admission
                : start(tenantId, admission, inherited);
    }

    /** Runs in the admission transaction, which holds the Session row lock. A null override inherits. */
    Admission admitted(String tenantId, Admission admission, List<String> override) {
        if (admission.replayed() || override == null && !enabled) {
            return admission;
        }
        if (!enabled) {
            throw unsupported();
        }
        freeze(tenantId, admission, override == null ? row(tenantId, admission.sessionId(), false).names()
                : stored(override));
        return admission;
    }

    private Admission start(String tenantId, Admission admission, List<String> names) {
        jdbc.update("UPDATE ma_session SET disabled_skills_json = ?, disabled_skills_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", stored(names), tenantId, admission.sessionId());
        if (admission.turnId() != null) {
            freeze(tenantId, admission, stored(names));
        }
        return admission;
    }

    private void freeze(String tenantId, Admission admission, String names) {
        if (names != null) {
            jdbc.update("UPDATE ma_turn SET disabled_skills_json = ? WHERE tenant_id = ? AND session_id = ?"
                    + " AND turn_id = ?", names, tenantId, admission.sessionId(), admission.turnId());
        }
    }

    private static ManagedAgentException unsupported() {
        return new ManagedAgentException(409, "unsupported_feature",
                "Disabling Skills is unavailable for this Session.");
    }

    private Row row(String tenantId, String sessionId, boolean lock) {
        var found = jdbc.query("SELECT status, workspace_id, parent_session_id, disabled_skills_json,"
                + " disabled_skills_revision FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                + (lock ? " FOR UPDATE" : ""), (row, index) -> new Row(row.getString("status"),
                        row.getString("workspace_id"), row.getString("parent_session_id") != null,
                        row.getString("disabled_skills_json"), row.getLong("disabled_skills_revision")),
                tenantId, sessionId);
        if (found.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "The Session was not found.");
        }
        return found.getFirst();
    }

    private void saveResult(ReceiptScope scopeKind, String tenantId, String scope, String key, String result) {
        jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE receipt_key = ?", result,
                ManagedSchemaKeys.receiptKey(NAMESPACE, tenantId, scopeKind, scope, key));
    }

    private String stored(List<String> names) {
        return names.isEmpty() ? null : write(names);
    }

    private String write(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("The disabled Skills cannot be stored.", error);
        }
    }

    /** The names of a stored list; null for none. */
    static List<String> names(ObjectMapper json, String value) {
        return value == null ? null : read(json, value, NAMES);
    }

    private static <T> T read(ObjectMapper json, String value, TypeReference<T> type) {
        try {
            return json.readValue(value, type);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("The stored disabled Skills are invalid.", error);
        }
    }
}
