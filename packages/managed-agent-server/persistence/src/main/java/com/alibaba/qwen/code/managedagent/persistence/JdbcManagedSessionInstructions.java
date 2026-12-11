package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.ManagedSessionInstructions;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;

/**
 * Pins a Session's instruction layers as content-addressed Session resources.
 * The texts resolve outside any transaction (the Workspace import may read
 * files); the publication then runs under the Session row lock, so the first
 * pin wins and every later Harness create answers the same refs. A Session
 * whose layers are both empty publishes nothing and resolves again next time.
 */
@Component
public class JdbcManagedSessionInstructions implements ManagedSessionInstructions {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final ManagedInstructionStore instructions;
    private final ManagedSessionStore resources;

    public JdbcManagedSessionInstructions(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            ManagedInstructionStore instructions, ManagedSessionStore resources) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.instructions = instructions;
        this.resources = resources;
    }

    @Override
    public Pinned pin(String tenantId, String sessionId, String resourceWorkspaceId) {
        Pinned existing = pinned(tenantId, sessionId);
        if (existing != null && existing.user() != null) {
            return existing;
        }
        String[] texts = existing == null ? resolve(tenantId, sessionId) : null;
        return transaction.execute(status -> {
            String executionActor = jdbc.queryForObject("SELECT execution_actor_key FROM ma_session"
                            + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                    (row, index) -> ManagedSchemaRows.identity(row, "execution_actor_key"), tenantId, sessionId);
            Pinned raced = pinned(tenantId, sessionId);
            if (raced != null && (raced.user() != null || executionActor == null)) {
                return raced;
            }
            // Handover retains the Workspace pin. Resolve the new actor's user layer under the same row lock.
            String userText = executionActor == null ? texts[1] : instructions.userTextForSession(tenantId, executionActor);
            ToolResultResourceRef workspace = raced != null ? raced.workspace()
                    : publish(tenantId, resourceWorkspaceId, sessionId, InstructionTexts.WORKSPACE_KIND, texts[0]);
            return new Pinned(workspace, publish(tenantId, resourceWorkspaceId, sessionId,
                    InstructionTexts.USER_KIND, userText));
        });
    }

    /**
     * The Workspace and user texts a Session runs with: its pinned resources,
     * else its parent's texts for a child, else a fresh resolution. Ancestors
     * are only read here; each Session publishes its own resources.
     */
    private String[] resolve(String tenantId, String sessionId) {
        Pinned existing = pinned(tenantId, sessionId);
        if (existing != null) {
            return new String[] {text(tenantId, sessionId, existing.workspace()),
                    text(tenantId, sessionId, existing.user())};
        }
        var rows = jdbc.query("SELECT workspace_id, parent_session_id,"
                        + " COALESCE(owner_actor_key, creator_actor_key) AS owner FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (result, index) -> new String[] {ManagedSchemaRows.identity(result, "workspace_id"),
                        ManagedSchemaRows.identity(result, "parent_session_id"), ManagedSchemaRows.identity(result, "owner")},
                tenantId, sessionId);
        if (rows.size() != 1) {
            throw new ManagedAgentException(404, "session_not_found", "Session not found.");
        }
        String workspace = rows.getFirst()[0];
        String parent = rows.getFirst()[1];
        if (parent != null) {
            // A child Session follows the instructions its parent runs with.
            return resolve(tenantId, parent);
        }
        return new String[] {workspace == null ? ""
                : instructions.workspaceTextForSession(tenantId, instructions.rootWorkspace(tenantId, workspace)),
                instructions.userTextForSession(tenantId, rows.getFirst()[2])};
    }

    private ToolResultResourceRef publish(String tenantId, String workspaceId, String sessionId, String kind,
            String text) {
        return text.isEmpty() ? null : resources.publishSessionInstructions(tenantId, workspaceId, sessionId, kind, text);
    }

    private Pinned pinned(String tenantId, String sessionId) {
        var rows = jdbc.query("SELECT resource_id, kind, byte_length, sha256 FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND kind IN (?, ?) ORDER BY gmt_create, resource_id",
                (row, index) -> new ToolResultResourceRef(row.getString("resource_id"), row.getString("kind"), 1,
                        row.getLong("byte_length"), row.getString("sha256")),
                tenantId, sessionId, InstructionTexts.WORKSPACE_KIND, InstructionTexts.USER_KIND);
        if (rows.isEmpty()) {
            return null;
        }
        return new Pinned(rows.stream().filter(ref -> InstructionTexts.WORKSPACE_KIND.equals(ref.kind()))
                .findFirst().orElse(null),
                rows.stream().filter(ref -> InstructionTexts.USER_KIND.equals(ref.kind())).findFirst().orElse(null));
    }

    private String text(String tenantId, String sessionId, ToolResultResourceRef ref) {
        if (ref == null) {
            return "";
        }
        byte[] bytes = jdbc.queryForObject("SELECT inline_bytes FROM ma_resource"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?", byte[].class,
                tenantId, sessionId, ref.resourceId());
        return new String(bytes, StandardCharsets.UTF_8);
    }
}
