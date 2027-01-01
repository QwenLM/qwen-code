package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.RuleFile;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.RuleSet;
import com.alibaba.qwen.code.managedagent.contracts.instructions.WorkspaceRules.SkippedRule;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.util.List;

/** The {@code .qwen/rules} files of a root Workspace, which the first Harness create of a Session pins. */
@Component
public class ManagedRulesStore {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedRulesStore.class);
    private final JdbcTemplate jdbc;
    private final ManagedWorkspaceRegistry workspaces;
    private final WorkspaceFileStore files;

    public ManagedRulesStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, ManagedWorkspaceRegistry workspaces,
            WorkspaceFileStore files) {
        this.jdbc = jdbc;
        this.workspaces = workspaces;
        this.files = files;
    }

    /** A Workspace's rules; the revision is null until they are first set. */
    public record Rules(Long revision, List<RuleFile> files, List<SkippedRule> skipped, boolean truncated) {
        public Rules {
            files = List.copyOf(files);
            skipped = List.copyOf(skipped);
        }

        private Rules(Long revision, RuleSet rules) {
            this(revision, rules.files(), rules.skipped(), rules.truncated());
        }
    }

    public Rules rules(String tenant, String actor, String workspaceId) {
        ManagedInstructionStore.requireAccess(workspaces, tenant, actor, workspaceId, WorkspaceAccess.READER);
        return rules(tenant, workspaceId);
    }

    public Rules rules(String tenant, String workspaceId) {
        Stored stored = read(tenant, workspaceId);
        return new Rules(stored.revision(), stored.rules());
    }

    /** Replaces the rules with the files of the Workspace, read now; a failed read changes nothing. */
    public Rules importRules(String tenant, String actor, String workspaceId, Long expectedRevision) {
        ManagedInstructionStore.requireAccess(workspaces, tenant, actor, workspaceId, WorkspaceAccess.OPERATOR);
        read(tenant, workspaceId);
        RuleSet imported = files.ruleFiles(tenant, workspaceId);
        if (imported == null) {
            throw new ManagedAgentException(409, "workspace_files_unsupported",
                    "Rules cannot be read from this Workspace storage.");
        }
        return write(tenant, workspaceId, expectedRevision, imported);
    }

    /** Replaces the whole set with the files of a host. */
    public Rules sync(String tenant, String workspaceId, Long expectedRevision, List<RuleFile> ruleFiles) {
        return write(tenant, workspaceId, expectedRevision,
                new RuleSet(WorkspaceRules.normalize(ruleFiles), List.of(), false));
    }

    /**
     * The encoded rules that a new Session of this root Workspace pins; empty when there are none. Rules that were
     * never set are first imported from the Workspace. If that fails, or its storage cannot be read, nothing is stored
     * and the next Session tries again.
     */
    String encodedForSession(String tenant, String workspaceId) {
        Stored stored = read(tenant, workspaceId);
        if (stored.revision() == null) {
            try {
                RuleSet imported = files.ruleFiles(tenant, workspaceId);
                if (imported == null) {
                    return "";
                }
                write(tenant, workspaceId, null, imported);
            } catch (RuntimeException failed) {
                // This can also be another writer that set the record first: its record wins.
                LOG.warn("Workspace rules import failed for tenant={} workspace={}: {}", tenant, workspaceId,
                        failed.toString());
            }
            stored = read(tenant, workspaceId);
        }
        List<RuleFile> current = stored.rules().files();
        return current.isEmpty() ? "" : WorkspaceRules.encode(current);
    }

    /** A retry of the write that is already stored answers the stored rules. */
    private Rules write(String tenant, String workspaceId, Long expectedRevision, RuleSet rules) {
        Stored written = new Stored(ManagedInstructionStore.next(expectedRevision), WorkspaceRules.encode(rules));
        // Zero stands for a record that was never set: revisions start at one.
        int updated = jdbc.update("UPDATE ma_workspace SET rules_revision = ?, rules_files = ? WHERE tenant_id = ?"
                        + " AND workspace_id = ? AND" + ManagedInstructionStore.ROOT + " AND COALESCE(rules_revision, 0) = ?",
                written.revision(), written.encoded(), tenant, workspaceId, written.revision() - 1);
        if (updated != 1 && !written.equals(read(tenant, workspaceId))) {
            throw new ManagedAgentException(409, "rules_revision_conflict",
                    "The rules changed; read them again and retry with the current revision.");
        }
        return new Rules(written.revision(), rules);
    }

    private record Stored(Long revision, String encoded) {
        RuleSet rules() {
            return encoded == null ? new RuleSet(List.of(), List.of(), false) : WorkspaceRules.decode(encoded);
        }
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
