package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionFile;
import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts.InstructionSet;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.fasterxml.jackson.annotation.JsonInclude;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.Objects;

/**
 * The Workspace, user and default user instructions that Session admission
 * pins. Writes are optimistic on the record's revision; operator writes also
 * accept a lost-reply retry of the write that is already stored.
 */
@Component
public class ManagedInstructionStore {
    public static final String SOURCE_API = "API";
    public static final String SOURCE_IMPORTED = "IMPORTED";
    static final String ROOT = " workspace_kind = 'ROOT' AND state <> 'REMOVED'";

    private static final Logger LOG = LoggerFactory.getLogger(ManagedInstructionStore.class);
    private final JdbcTemplate jdbc;
    private final ManagedWorkspaceRegistry workspaces;
    private final WorkspaceFileStore files;

    public ManagedInstructionStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            ManagedWorkspaceRegistry workspaces, WorkspaceFileStore files) {
        this.jdbc = jdbc;
        this.workspaces = workspaces;
        this.files = files;
    }

    /** A Workspace record; core fields are null until the record is first set. */
    public record WorkspaceInstructions(
            Long revision,
            String source,
            String text,
            @JsonInclude(JsonInclude.Include.NON_NULL) List<InstructionFile> files,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean filesTruncated) {
        public WorkspaceInstructions {
            files = files == null ? null : List.copyOf(files);
        }

        public WorkspaceInstructions(Long revision, String source, String text) {
            this(revision, source, text, null, null);
        }
    }

    /** A user or default record; both fields are null when there is none. */
    public record UserInstructions(Long revision, String text) {
    }

    public WorkspaceInstructions workspace(String tenant, String actor, String workspaceId) {
        requireAccess(tenant, actor, workspaceId, WorkspaceAccess.READER);
        return readWorkspace(tenant, workspaceId);
    }

    public WorkspaceInstructions setWorkspace(String tenant, String actor, String workspaceId,
            Long expectedRevision, String text) {
        requireAccess(tenant, actor, workspaceId, WorkspaceAccess.OPERATOR);
        return writeWorkspace(tenant, workspaceId, expectedRevision, SOURCE_API,
                InstructionTexts.requireText(text), null, false);
    }

    /** Replaces the record with the Workspace's files, read now; a failed read changes nothing. */
    public WorkspaceInstructions importWorkspace(String tenant, String actor, String workspaceId,
            Long expectedRevision) {
        requireAccess(tenant, actor, workspaceId, WorkspaceAccess.OPERATOR);
        readWorkspace(tenant, workspaceId);
        var read = files.instructionFiles(tenant, workspaceId);
        if (read == null) {
            throw new ManagedAgentException(409, "workspace_files_unsupported",
                    "This Workspace storage does not support file references.");
        }
        InstructionSet normalized = normalizeImported(tenant, workspaceId, read);
        String rootText = InstructionTexts.assembleForDirectory(normalized.files(), WorkspaceRelativePath.ROOT);
        return writeWorkspace(tenant, workspaceId, expectedRevision, SOURCE_IMPORTED, rootText, normalized, false);
    }

    /** The Workspace text a new Session at the root pins. */
    public String workspaceTextForSession(String tenant, String workspaceId) {
        return workspaceTextForSession(tenant, workspaceId, WorkspaceRelativePath.ROOT);
    }

    /**
     * The Workspace text a new Session at {@code logicalDirectory} pins: the
     * stored record, imported once from the Workspace files when it was never
     * set. Storage this server cannot read records an empty import; individual
     * refused files are skipped and logged; a failed read records nothing so
     * the next Session tries again and this one pins no Workspace text.
     */
    public String workspaceTextForSession(String tenant, String workspaceId, String logicalDirectory) {
        WorkspaceInstructions stored = readWorkspace(tenant, workspaceId);
        if (stored.revision() == null) {
            InstructionSet read;
            try {
                read = files.instructionFiles(tenant, workspaceId);
            } catch (RuntimeException failed) {
                LOG.warn("Workspace instruction import failed for tenant={} workspace={}: {}", tenant, workspaceId,
                        failed.toString());
                return "";
            }
            InstructionSet normalized = read == null
                    ? new InstructionSet(List.of(), false)
                    : normalizeImported(tenant, workspaceId, read);
            String rootText = InstructionTexts.assembleForDirectory(normalized.files(), WorkspaceRelativePath.ROOT);
            try {
                stored = writeWorkspace(tenant, workspaceId, null, SOURCE_IMPORTED, rootText, normalized, true);
            } catch (ManagedAgentException concurrent) {
                // Another writer set the record first: its record wins.
                stored = readWorkspace(tenant, workspaceId);
            }
        }
        String directory = logicalDirectory == null || logicalDirectory.isBlank()
                ? WorkspaceRelativePath.ROOT : WorkspaceRelativePath.normalize(logicalDirectory);
        if (WorkspaceRelativePath.ROOT.equals(directory) || stored.files() == null) {
            return stored.text() == null ? "" : stored.text();
        }
        return InstructionTexts.assembleForDirectory(stored.files(), directory);
    }

    /**
     * The user text a Session pins for its owner: the owner's own record,
     * where an empty text also turns off the default, else the tenant default.
     */
    public String userTextForSession(String tenant, String owner) {
        UserInstructions own = owner == null ? new UserInstructions(null, null)
                : readUser("ma_user_instructions", tenant, owner);
        if (own.revision() != null) {
            return own.text();
        }
        UserInstructions fallback = readUser("ma_default_user_instructions", tenant, null);
        return fallback.revision() == null ? "" : fallback.text();
    }

    /** The root Workspace whose record a child Workspace resolves to. */
    public String rootWorkspace(String tenant, String workspaceId) {
        String current = workspaceId;
        for (int depth = 0; depth < 32; depth++) {
            var parents = jdbc.queryForList("SELECT parent_workspace_id FROM ma_workspace"
                    + " WHERE tenant_id = ? AND workspace_id = ? AND workspace_kind = 'CHILD_GIT'",
                    String.class, tenant, current);
            if (parents.isEmpty()) {
                return current;
            }
            if (parents.getFirst() == null) {
                throw missingWorkspace();
            }
            current = parents.getFirst();
        }
        throw missingWorkspace();
    }

    public WorkspaceInstructions operatorWorkspace(String tenant, String workspaceId) {
        return readWorkspace(tenant, workspaceId);
    }

    public WorkspaceInstructions syncWorkspace(String tenant, String workspaceId, Long expectedRevision,
            List<InstructionFile> instructionFiles) {
        List<InstructionFile> normalized = InstructionTexts.normalizeStrict(instructionFiles);
        String rootText = InstructionTexts.assembleForDirectory(normalized, WorkspaceRelativePath.ROOT);
        return writeWorkspace(tenant, workspaceId, expectedRevision, SOURCE_IMPORTED, rootText,
                new InstructionSet(normalized, false), true);
    }

    public UserInstructions user(String tenant, String actor) {
        return readUser("ma_user_instructions", tenant, requireActor(tenant, actor));
    }

    public UserInstructions setUser(String tenant, String actor, Long expectedRevision, String text) {
        return writeUser("ma_user_instructions", tenant, requireActor(tenant, actor), expectedRevision,
                InstructionTexts.requireText(text), false);
    }

    public UserInstructions defaultUser(String tenant) {
        return readUser("ma_default_user_instructions", tenant, null);
    }

    public UserInstructions setDefaultUser(String tenant, Long expectedRevision, String text) {
        return writeUser("ma_default_user_instructions", tenant, null, expectedRevision,
                InstructionTexts.requireText(text), true);
    }

    private InstructionSet normalizeImported(String tenant, String workspaceId, InstructionSet read) {
        return InstructionTexts.normalizeImported(read.files(), read.truncated(), reason ->
                LOG.warn("Skipped refused Workspace instruction file for tenant={} workspace={}: {}",
                        tenant, workspaceId, reason));
    }

    private WorkspaceInstructions readWorkspace(String tenant, String workspaceId) {
        var rows = jdbc.query("SELECT instructions_revision, instructions_source, instructions_text, instructions_files"
                        + " FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ? AND" + ROOT,
                (row, index) -> fromStored(row.getObject("instructions_revision", Long.class),
                        row.getString("instructions_source"), row.getString("instructions_text"),
                        row.getString("instructions_files")),
                tenant, workspaceId);
        if (rows.isEmpty()) {
            throw missingWorkspace();
        }
        return rows.getFirst();
    }

    private WorkspaceInstructions writeWorkspace(String tenant, String workspaceId, Long expectedRevision,
            String source, String text, InstructionSet fileSet, boolean acceptRetry) {
        long revision = next(expectedRevision);
        String filesJson = SOURCE_IMPORTED.equals(source)
                ? InstructionTexts.toStorageJson(revision, fileSet) : null;
        String sql = "UPDATE ma_workspace SET instructions_revision = ?, instructions_source = ?,"
                + " instructions_text = ?, instructions_files = ? WHERE tenant_id = ? AND workspace_id = ? AND" + ROOT
                + (expectedRevision == null ? " AND instructions_revision IS NULL"
                        : " AND instructions_revision = ?");
        int updated = expectedRevision == null
                ? jdbc.update(sql, revision, source, text, filesJson, tenant, workspaceId)
                : jdbc.update(sql, revision, source, text, filesJson, tenant, workspaceId, expectedRevision);
        WorkspaceInstructions written = fromStored(revision, source, text, filesJson);
        if (updated == 1) {
            return written;
        }
        WorkspaceInstructions stored = readWorkspace(tenant, workspaceId);
        if (acceptRetry && written.equals(stored)) {
            return stored;
        }
        throw conflict();
    }

    private static WorkspaceInstructions fromStored(Long revision, String source, String text, String filesJson) {
        if (revision == null || !SOURCE_IMPORTED.equals(source) || filesJson == null) {
            return new WorkspaceInstructions(revision, source, text);
        }
        InstructionSet set = InstructionTexts.fromStorageJson(filesJson, revision);
        if (set == null || (set.files().isEmpty() && !set.truncated())) {
            return new WorkspaceInstructions(revision, source, text);
        }
        return new WorkspaceInstructions(revision, source, text, set.files(), set.truncated());
    }

    private UserInstructions readUser(String table, String tenant, String actor) {
        var rows = actor == null
                ? jdbc.query("SELECT revision, instructions_text FROM " + table + " WHERE tenant_id = ?",
                        (row, index) -> new UserInstructions(row.getLong("revision"),
                                row.getString("instructions_text")), tenant)
                : jdbc.query("SELECT revision, instructions_text FROM " + table
                                + " WHERE tenant_id = ? AND actor_key = ?",
                        (row, index) -> new UserInstructions(row.getLong("revision"),
                                row.getString("instructions_text")), tenant, actor);
        return rows.isEmpty() ? new UserInstructions(null, null) : rows.getFirst();
    }

    private UserInstructions writeUser(String table, String tenant, String actor, Long expectedRevision,
            String text, boolean acceptRetry) {
        long revision = next(expectedRevision);
        long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
        String scope = actor == null ? " WHERE tenant_id = ?" : " WHERE tenant_id = ? AND actor_key = ?";
        int updated;
        if (expectedRevision == null) {
            try {
                updated = actor == null
                        ? jdbc.update("INSERT INTO " + table + " (tenant_id, revision, instructions_text,"
                                + " gmt_create, gmt_modified) VALUES (?, ?, ?, ?, ?)", tenant, revision, text, now, now)
                        : jdbc.update("INSERT INTO " + table + " (tenant_id, actor_key, revision,"
                                + " instructions_text, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, ?, ?)",
                                tenant, actor, revision, text, now, now);
            } catch (DuplicateKeyException existing) {
                updated = 0;
            }
        } else {
            String sql = "UPDATE " + table + " SET revision = ?, instructions_text = ?, gmt_modified = ?"
                    + scope + " AND revision = ?";
            updated = actor == null
                    ? jdbc.update(sql, revision, text, now, tenant, expectedRevision)
                    : jdbc.update(sql, revision, text, now, tenant, actor, expectedRevision);
        }
        UserInstructions written = new UserInstructions(revision, text);
        if (updated == 1) {
            return written;
        }
        if (acceptRetry && written.equals(readUser(table, tenant, actor))) {
            return written;
        }
        throw conflict();
    }

    private void requireAccess(String tenant, String actor, String workspaceId, WorkspaceAccess required) {
        requireAccess(workspaces, tenant, actor, workspaceId, required);
    }

    static void requireAccess(ManagedWorkspaceRegistry workspaces, String tenant, String actor, String workspaceId,
            WorkspaceAccess required) {
        requireActor(tenant, actor);
        WorkspaceAccess access = workspaces.accessOf(tenant, actor, workspaceId);
        if (!access.canRead()) {
            throw missingWorkspace();
        }
        if (!access.atLeast(required)) {
            throw new ManagedAgentException(403, "workspace_forbidden",
                    "Changing Workspace instructions or rules requires a Workspace operator.");
        }
    }

    private static String requireActor(String tenant, String actor) {
        if (actor == null || actor.isEmpty()) {
            throw new ManagedAgentException(401, "actor_required", "A trusted actor is required.");
        }
        ManagedWorkspaceRegistry.actorKey(tenant, actor);
        return actor;
    }

    static long next(Long expectedRevision) {
        if (expectedRevision != null && expectedRevision < 1) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid expected revision.");
        }
        return Objects.requireNonNullElse(expectedRevision, 0L) + 1;
    }

    static ManagedAgentException missingWorkspace() {
        return new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
    }

    private static ManagedAgentException conflict() {
        return new ManagedAgentException(409, "instructions_revision_conflict",
                "The instructions changed; read them again and retry with the current revision.");
    }
}
