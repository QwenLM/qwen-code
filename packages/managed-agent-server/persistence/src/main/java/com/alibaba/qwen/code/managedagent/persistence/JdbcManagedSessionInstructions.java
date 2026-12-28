package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.ManagedSessionInstructions;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SessionWorktreeOperations;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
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
    private static final Logger LOG = LoggerFactory.getLogger(JdbcManagedSessionInstructions.class);
    private static final ObjectMapper JSON = new ObjectMapper();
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
        if (existing != null) {
            return existing;
        }
        String[] texts = resolve(tenantId, sessionId);
        return transaction.execute(status -> {
            jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                    tenantId, sessionId);
            Pinned raced = pinned(tenantId, sessionId);
            if (raced != null) {
                return raced;
            }
            return new Pinned(publish(tenantId, resourceWorkspaceId, sessionId, InstructionTexts.WORKSPACE_KIND,
                    texts[0]), publish(tenantId, resourceWorkspaceId, sessionId, InstructionTexts.USER_KIND, texts[1]));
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
        String logicalDirectory = workspace == null ? WorkspaceRelativePath.ROOT
                : logicalDirectory(tenantId, sessionId, rows.getFirst()[2]);
        return new String[] {workspace == null ? ""
                : instructions.workspaceTextForSession(tenantId,
                        instructions.rootWorkspace(tenantId, workspace), logicalDirectory),
                instructions.userTextForSession(tenantId, rows.getFirst()[3])};
    }

    private String logicalDirectory(String tenantId, String sessionId, String cwdRelative) {
        if (cwdRelative == null || cwdRelative.isBlank()) {
            return WorkspaceRelativePath.ROOT;
        }
        String cwd = WorkspaceRelativePath.normalize(cwdRelative);
        String prefix = SessionWorktreeOperations.CONTAINER + "/";
        if (!cwd.equals(SessionWorktreeOperations.CONTAINER) && !cwd.startsWith(prefix)) {
            return cwd;
        }
        var plans = jdbc.queryForList("SELECT plan_json FROM ma_session_worktree"
                + " WHERE tenant_id = ? AND session_id = ?", String.class, tenantId, sessionId);
        if (plans.size() != 1 || plans.getFirst() == null) {
            return WorkspaceRelativePath.ROOT;
        }
        try {
            SessionWorktreeStore.Plan plan = JSON.readValue(plans.getFirst(), SessionWorktreeStore.Plan.class);
            if (plan == null || plan.worktreeRoot() == null || plan.repositoryRelative() == null) {
                return WorkspaceRelativePath.ROOT;
            }
            String worktreeRoot = WorkspaceRelativePath.normalize(plan.worktreeRoot());
            String remainder;
            if (cwd.equals(worktreeRoot)) {
                remainder = "";
            } else if (cwd.startsWith(worktreeRoot + "/")) {
                remainder = cwd.substring(worktreeRoot.length() + 1);
            } else {
                return WorkspaceRelativePath.ROOT;
            }
            String repo = WorkspaceRelativePath.normalize(plan.repositoryRelative());
            if (remainder.isEmpty()) {
                return repo;
            }
            return WorkspaceRelativePath.ROOT.equals(repo)
                    ? remainder : WorkspaceRelativePath.normalize(repo + "/" + remainder);
        } catch (IOException | RuntimeException error) {
            LOG.warn("Could not map worktree directory for tenant={} session={}: {}",
                    tenantId, sessionId, error.toString());
            return WorkspaceRelativePath.ROOT;
        }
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
