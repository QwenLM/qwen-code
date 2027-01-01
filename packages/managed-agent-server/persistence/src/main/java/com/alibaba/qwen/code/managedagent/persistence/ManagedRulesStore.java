package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.RuleFile;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.util.List;

/** The {@code .qwen/rules} files of a root Workspace, which the first Harness create of a Session pins. */
@Component
public class ManagedRulesStore {
    private final JdbcTemplate jdbc;

    public ManagedRulesStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    /** A Workspace's rules; the revision is null until they are first set. */
    public record Rules(Long revision, List<RuleFile> files) {
        public Rules {
            files = List.copyOf(files);
        }
    }

    public Rules rules(String tenant, String workspaceId) {
        Stored stored = read(tenant, workspaceId);
        return new Rules(stored.revision(), stored.files() == null ? List.of() : WorkspaceRules.decode(stored.files()));
    }

    /** Replaces the whole set. A retry of the write that is already stored answers the stored rules. */
    public Rules sync(String tenant, String workspaceId, Long expectedRevision, List<RuleFile> ruleFiles) {
        List<RuleFile> files = WorkspaceRules.normalize(ruleFiles);
        Stored written = new Stored(ManagedInstructionStore.next(expectedRevision), WorkspaceRules.encode(files));
        // Zero stands for a record that was never set: revisions start at one.
        int updated = jdbc.update("UPDATE ma_workspace SET rules_revision = ?, rules_files = ? WHERE tenant_id = ?"
                        + " AND workspace_id = ? AND" + ManagedInstructionStore.ROOT + " AND COALESCE(rules_revision, 0) = ?",
                written.revision(), written.files(), tenant, workspaceId, written.revision() - 1);
        if (updated != 1 && !written.equals(read(tenant, workspaceId))) {
            throw new ManagedAgentException(409, "rules_revision_conflict",
                    "The rules changed; read them again and retry with the current revision.");
        }
        return new Rules(written.revision(), files);
    }

    /** The encoded rules that a new Session of this root Workspace pins; empty when there are none. */
    String encodedForSession(String tenant, String workspaceId) {
        String files = read(tenant, workspaceId).files();
        return files == null || WorkspaceRules.decode(files).isEmpty() ? "" : files;
    }

    private record Stored(Long revision, String files) {
    }

    private Stored read(String tenant, String workspaceId) {
        var rows = jdbc.query("SELECT rules_revision, rules_files FROM ma_workspace WHERE tenant_id = ?"
                        + " AND workspace_id = ? AND" + ManagedInstructionStore.ROOT,
                (row, index) -> new Stored(row.getObject("rules_revision", Long.class), row.getString("rules_files")),
                tenant, workspaceId);
        if (rows.isEmpty()) {
            throw ManagedInstructionStore.missingWorkspace();
        }
        return rows.getFirst();
    }
}
