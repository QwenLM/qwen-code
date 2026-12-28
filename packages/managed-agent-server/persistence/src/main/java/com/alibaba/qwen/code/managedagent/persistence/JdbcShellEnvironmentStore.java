package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.session.ShellEnvironmentStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.ManagedShellEnvironment;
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
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

/**
 * The host-supplied Shell environment of a Session and its frozen copy per Turn. A stored null means
 * "never used", an empty object means "cleared". See docs/design/2026-12-27-managed-shell-environment.md.
 */
@Repository
@Qualifier("managedAgentTransactionManager")
public class JdbcShellEnvironmentStore implements ShellEnvironmentStore {
    static final TypeReference<TreeMap<String, String>> VALUES = new TypeReference<>() { };
    private static final TypeReference<SessionEnvironment> RESULT = new TypeReference<>() { };
    private static final String REPLACE = "SET_SHELL_ENVIRONMENT";
    private static final String BIND_WAKE = "BIND_SHELL_ENVIRONMENT";
    private static final ReceiptNamespace NAMESPACE = ReceiptNamespace.SESSION_COMMAND;
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final Clock clock;
    private final JdbcManagedWorkspaceRegistry workspaces;
    private final Set<String> keys;

    private record Row(String status, String workspaceId, String toolProfile, boolean child,
            Map<String, String> values, long revision) {
        private boolean hasShell() {
            return WorkspaceToolProfiles.isPublicShell(toolProfile) || WorkspaceToolProfiles.isExternalShell(toolProfile);
        }
    }

    public JdbcShellEnvironmentStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json, @Qualifier("managedAgentClock") Clock clock,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings settings) {
        this.jdbc = jdbc;
        this.json = json;
        this.clock = clock;
        this.workspaces = workspaces;
        this.keys = ManagedShellEnvironment.allowlist(settings.getShellEnvironmentKeys());
    }

    @Override
    public boolean enabled() {
        return !keys.isEmpty();
    }

    @Override
    public SessionEnvironment read(String tenantId, String sessionId) {
        Row session = row(tenantId, sessionId, false);
        return new SessionEnvironment(session.revision(), session.values() == null ? Map.of() : session.values());
    }

    @Override
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public SessionEnvironment replace(String tenantId, String actorId, String sessionId, String idempotencyKey,
            String requestDigest, long expectedRevision, Map<String, String> values, boolean harnessSupported) {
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
                    "Only a Workspace operator may change the Shell environment.");
        }
        if (!harnessSupported || session.child()) {
            throw unsupported();
        }
        requireAllowed(session, values);
        if (!"ACTIVE".equals(session.status())) {
            throw new ManagedAgentException(409, "session_not_active", "The Session does not accept changes.");
        }
        if (session.revision() != expectedRevision) {
            throw new ManagedAgentException(409, "shell_environment_revision_conflict",
                    "The Shell environment revision changed.");
        }
        SessionEnvironment result = new SessionEnvironment(expectedRevision + 1, values);
        long now = clock.millis();
        jdbc.update("UPDATE ma_session SET shell_environment_json = ?, shell_environment_revision = ?,"
                + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ? AND session_id = ?",
                write(values), result.revision(), now, tenantId, sessionId);
        ManagedReceipts.insert(jdbc, NAMESPACE, tenantId, ReceiptScope.ACTOR, scope, idempotencyKey, requestDigest,
                REPLACE, actor, sessionId, null, "COMPLETED", session.status(), true, now);
        saveResult(ReceiptScope.ACTOR, tenantId, scope, idempotencyKey, write(result));
        return result;
    }

    @Override
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public Map<String, String> bindWake(String tenantId, String sessionId, String inputId, Runnable authorize) {
        authorize.run();
        ManagedReceipts.Receipt bound = ManagedReceipts.find(jdbc, NAMESPACE, tenantId, ReceiptScope.SESSION, sessionId,
                BIND_WAKE + ":" + inputId, false);
        if (bound != null) {
            return bound.resultJson() == null ? null : read(json, bound.resultJson(), VALUES);
        }
        if (!enabled()) {
            return null;
        }
        Row session = row(tenantId, sessionId, true);
        Map<String, String> effective = session.hasShell() ? effective(session.values(), null) : null;
        ManagedReceipts.insert(jdbc, NAMESPACE, tenantId, ReceiptScope.SESSION, sessionId, BIND_WAKE + ":" + inputId,
                "", BIND_WAKE, null, sessionId, null, "COMPLETED", session.status(), true, clock.millis());
        if (effective != null) {
            saveResult(ReceiptScope.SESSION, tenantId, sessionId, BIND_WAKE + ":" + inputId, write(effective));
        }
        return effective;
    }

    /** Runs in the creation transaction: saves the initial values and freezes the first Turn. */
    Admission created(SessionCreationCommand command, Admission admission) {
        if (command.shellEnvironment() == null || admission.replayed()) {
            return admission;
        }
        requireAllowed(row(command.tenantId(), admission.sessionId(), false), command.shellEnvironment());
        return start(command.tenantId(), admission, new TreeMap<>(command.shellEnvironment()));
    }

    /** Runs in the child creation transaction: the child starts from the frozen values of its parent's Turn. */
    Admission createdChild(String tenantId, Admission admission, Map<String, String> inherited) {
        if (inherited == null || admission.replayed() || !enabled()
                || !row(tenantId, admission.sessionId(), false).hasShell()) {
            return admission;
        }
        Map<String, String> values = new TreeMap<>(inherited);
        values.values().removeIf(value -> value == null);
        values.keySet().retainAll(keys);
        return start(tenantId, admission, values);
    }

    /** Runs in the admission transaction, which holds the Session row lock. */
    Admission admitted(String tenantId, Admission admission, Map<String, String> override) {
        if (admission.replayed() || override == null && !enabled()) {
            return admission;
        }
        Row session = row(tenantId, admission.sessionId(), false);
        if (override != null) {
            requireAllowed(session, override);
        }
        freeze(tenantId, admission, effective(session.values(), override));
        return admission;
    }

    private Admission start(String tenantId, Admission admission, Map<String, String> values) {
        jdbc.update("UPDATE ma_session SET shell_environment_json = ?, shell_environment_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", write(values), tenantId, admission.sessionId());
        if (admission.turnId() != null) {
            freeze(tenantId, admission, effective(values, null));
        }
        return admission;
    }

    private void freeze(String tenantId, Admission admission, Map<String, String> effective) {
        if (effective != null) {
            jdbc.update("UPDATE ma_turn SET shell_environment_json = ? WHERE tenant_id = ? AND session_id = ?"
                    + " AND turn_id = ?", write(effective), tenantId, admission.sessionId(), admission.turnId());
        }
    }

    /** Every listed name once the feature is in use: a name without a value is removed from the child. */
    private Map<String, String> effective(Map<String, String> values, Map<String, String> override) {
        if (!enabled() || values == null && override == null) {
            return null;
        }
        Map<String, String> result = new TreeMap<>();
        for (String key : keys) {
            result.put(key, override != null && override.containsKey(key) ? override.get(key)
                    : values == null ? null : values.get(key));
        }
        try {
            ManagedShellEnvironment.requireLimits(result);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_shell_environment", error.getMessage());
        }
        return result;
    }

    private void requireAllowed(Row session, Map<String, String> values) {
        if (!enabled() || !session.hasShell()) {
            throw unsupported();
        }
        for (String key : values.keySet()) {
            if (!keys.contains(key)) {
                throw new ManagedAgentException(400, "shell_environment_key_not_allowed",
                        "The deployment does not allow the Shell variable " + key + ".");
            }
        }
    }

    private static ManagedAgentException unsupported() {
        return new ManagedAgentException(409, "unsupported_feature",
                "Shell environment variables are unavailable for this Session.");
    }

    private Row row(String tenantId, String sessionId, boolean lock) {
        var found = jdbc.query("SELECT status, workspace_id, tool_profile, parent_session_id, shell_environment_json,"
                + " shell_environment_revision FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                + (lock ? " FOR UPDATE" : ""), (row, index) -> new Row(row.getString("status"),
                        row.getString("workspace_id"), row.getString("tool_profile"),
                        row.getString("parent_session_id") != null,
                        row.getString("shell_environment_json") == null ? null
                                : read(json, row.getString("shell_environment_json"), VALUES),
                        row.getLong("shell_environment_revision")), tenantId, sessionId);
        if (found.isEmpty()) {
            throw new ManagedAgentException(404, "session_not_found", "The Session was not found.");
        }
        return found.getFirst();
    }

    private void saveResult(ReceiptScope scopeKind, String tenantId, String scope, String key, String result) {
        jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE receipt_key = ?", result,
                ManagedSchemaKeys.receiptKey(NAMESPACE, tenantId, scopeKind, scope, key));
    }

    private String write(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("The Shell environment cannot be stored.");
        }
    }

    static <T> T read(ObjectMapper json, String value, TypeReference<T> type) {
        try {
            return json.readValue(value, type);
        } catch (JsonProcessingException error) {
            // The cause quotes the stored text.
            throw new IllegalStateException("The stored Shell environment is invalid.");
        }
    }
}
