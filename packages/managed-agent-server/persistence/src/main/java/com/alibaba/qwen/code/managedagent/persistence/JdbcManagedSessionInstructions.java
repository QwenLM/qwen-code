package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.ManagedSessionInstructions;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * Pins a Session's instruction layers as content-addressed Session resources.
 * The texts resolve outside any transaction (the Workspace import may read
 * files); the publication then runs under the Session row lock, so the first
 * pin wins and every later Harness create answers the same refs. A Session
 * whose layers are both empty publishes nothing and resolves again next time.
 */
@Component
public class JdbcManagedSessionInstructions implements ManagedSessionInstructions {
    private static final Logger LOG = LoggerFactory.getLogger(JdbcManagedSessionInstructions.class);
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final ManagedInstructionStore instructions;
    private final ManagedRulesStore rules;
    private final ManagedSessionStore resources;

    public JdbcManagedSessionInstructions(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            ManagedInstructionStore instructions, ManagedRulesStore rules, ManagedSessionStore resources) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.instructions = instructions;
        this.rules = rules;
        this.resources = resources;
    }

    @Override
    public Pinned pin(String tenantId, String sessionId, String resourceWorkspaceId, boolean rulesSupported) {
        Pinned existing = pinned(tenantId, sessionId);
        if (existing != null) {
            return existing;
        }
        Layers layers = resolve(tenantId, sessionId);
        if (!rulesSupported && !layers.rules().isEmpty()) {
            LOG.warn("Session {} of tenant {} starts without the Workspace rules: its Harness does not support them",
                    sessionId, tenantId);
        }
        return transaction.execute(status -> {
            jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                    tenantId, sessionId);
            Pinned raced = pinned(tenantId, sessionId);
            if (raced != null) {
                return raced;
            }
            return new Pinned(
                    publish(tenantId, resourceWorkspaceId, sessionId, InstructionTexts.WORKSPACE_KIND, layers.workspace()),
                    publish(tenantId, resourceWorkspaceId, sessionId, InstructionTexts.USER_KIND, layers.user()),
                    publish(tenantId, resourceWorkspaceId, sessionId, WorkspaceRules.KIND,
                            rulesSupported ? layers.rules() : ""));
        });
    }

    @Override
    public boolean hasRules(String tenantId, String sessionId) {
        // No index has the kind. The id prefix keeps the read off the other resources of a long Session.
        return !jdbc.queryForList("SELECT 1 FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                        + " AND resource_id LIKE 'workspace-rules-%' AND kind = ? LIMIT 1",
                tenantId, sessionId, WorkspaceRules.KIND).isEmpty();
    }

    private record Layers(String workspace, String user, String rules) {
    }

    /**
     * The layers a Session runs with: its pinned resources, else its parent's
     * layers for a child, else a fresh resolution. Ancestors
     * are only read here; each Session publishes its own resources.
     */
    private Layers resolve(String tenantId, String sessionId) {
        Pinned existing = pinned(tenantId, sessionId);
        if (existing != null) {
            return new Layers(text(tenantId, sessionId, existing.workspace()),
                    text(tenantId, sessionId, existing.user()), text(tenantId, sessionId, existing.rules()));
        }
        var rows = jdbc.query("SELECT workspace_id, parent_session_id, cwd_relative,"
                        + " COALESCE(owner_actor_key, creator_actor_key) AS owner FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?",
                (result, index) -> new String[] {ManagedSchemaRows.identity(result, "workspace_id"),
                        ManagedSchemaRows.identity(result, "parent_session_id"),
                        result.getString("cwd_relative"),
                        ManagedSchemaRows.identity(result, "owner")},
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
        String user = instructions.userTextForSession(tenantId, rows.getFirst()[3]);
        if (workspace == null) {
            return new Layers("", user, "");
        }
        String root = instructions.rootWorkspace(tenantId, workspace);
        return new Layers(instructions.workspaceTextForSession(tenantId, root,
                logicalDirectory(tenantId, rows.getFirst()[2])), user, rules.encodedForSession(tenantId, root));
    }

    private String logicalDirectory(String tenantId, String cwdRelative) {
        return cwdRelative == null || cwdRelative.isBlank() ? WorkspaceRelativePath.ROOT
                : ProjectDirectories.projectRelative(jdbc, tenantId, WorkspaceRelativePath.normalize(cwdRelative));
    }

    private ToolResultResourceRef publish(String tenantId, String workspaceId, String sessionId, String kind,
            String text) {
        return text.isEmpty() ? null : resources.publishSessionInstructions(tenantId, workspaceId, sessionId, kind, text);
    }

    private Pinned pinned(String tenantId, String sessionId) {
        var rows = jdbc.query("SELECT resource_id, kind, byte_length, sha256 FROM ma_resource"
                        + " WHERE tenant_id = ? AND session_id = ? AND kind IN (?, ?, ?) ORDER BY gmt_create, resource_id",
                (row, index) -> new ToolResultResourceRef(row.getString("resource_id"), row.getString("kind"), 1,
                        row.getLong("byte_length"), row.getString("sha256")),
                tenantId, sessionId, InstructionTexts.WORKSPACE_KIND, InstructionTexts.USER_KIND, WorkspaceRules.KIND);
        if (rows.isEmpty()) {
            return null;
        }
        return new Pinned(ofKind(rows, InstructionTexts.WORKSPACE_KIND), ofKind(rows, InstructionTexts.USER_KIND),
                ofKind(rows, WorkspaceRules.KIND));
    }

    private static ToolResultResourceRef ofKind(List<ToolResultResourceRef> refs, String kind) {
        return refs.stream().filter(ref -> kind.equals(ref.kind())).findFirst().orElse(null);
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
