package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.instructions.InstructionTexts;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SshWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;

@Component
public class WorkspaceFileStore implements WorkspaceGitHubExecutor {
    private LocalWorkspaceFiles localFiles;
    @Autowired
    public void configureLocalFiles(LocalWorkspaceFiles value) { localFiles = value; }

    private WorktreeFiles worktreeFiles;
    @Autowired
    public void configureWorktreeFiles(WorktreeFiles value) { worktreeFiles = value; }

    private final JdbcManagedWorkspaceRegistry registry;
    private final WorkspaceStorageGuard guard;
    private final SshWorkspaceFiles ssh;
    private final ManagedAgentSettings properties;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final TransactionTemplate readTransaction;
    private final ObjectMapper mapper;
    private final Semaphore reads = new Semaphore(4);
    private final Semaphore githubReads = new Semaphore(2);

    public WorkspaceFileStore(JdbcManagedWorkspaceRegistry registry, WorkspaceStorageGuard guard,
            SshWorkspaceFiles ssh, ManagedAgentSettings properties, @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, @Qualifier("managedAgentObjectMapper") ObjectMapper mapper) {
        this.registry = registry;
        this.guard = guard;
        this.ssh = ssh;
        this.properties = properties;
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.readTransaction = new TransactionTemplate(manager);
        this.readTransaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.mapper = mapper;
    }

    public record Entry(String path, String name, String kind) {
    }

    public record QueryResult(String scopeRevision, String directory, List<Entry> entries, boolean truncated,
            @JsonInclude(JsonInclude.Include.NON_NULL)
            Integer maxUploadBytes) {
    }

    public record FileResult(String scopeRevision, String path, String name, String mimeType,
            String text, int byteLength, String sha256) {
    }

    public record Locator(String sessionId, String workspaceId, String cwdRelative) {
        public Locator {
            if (sessionId != null) {
                if (!sessionId.matches("[A-Za-z0-9._:-]{1,128}") || workspaceId != null || cwdRelative != null) {
                    throw invalidLocator();
                }
            } else {
                if (workspaceId == null || cwdRelative == null) {
                    throw invalidLocator();
                }
                cwdRelative = new WorkspaceSelection(workspaceId, cwdRelative).cwdRelative();
            }
        }
    }

    public QueryResult query(String tenant, String actor, String workspace, String cwd,
            String directory, String query, String revision) {
        return query(tenant, actor, new Locator(null, workspace, cwd), directory, query, revision);
    }

    public QueryResult query(String tenant, String actor, Locator locator,
            String directory, String query, String revision) {
        Map<String, Object> request = Map.of("protocolVersion", 1, "operation", "query",
                "directory", directory, "query", query);
        var result = exchange(tenant, actor, locator, revision, request);
        try {
            Entry[] entries = mapper.convertValue(result.files().get("entries"), Entry[].class);
            if (entries == null || entries.length > 50 || Arrays.stream(entries).anyMatch(entry -> entry == null
                    || entry.path() == null || entry.name() == null || entry.kind() == null || !List.of("file", "directory").contains(entry.kind()))) {
                throw unavailable();
            }
            Integer maximum = mapper.convertValue(result.files().get("maxUploadBytes"), Integer.class);
            return new QueryResult(result.revision(), directory, List.of(entries),
                    Boolean.TRUE.equals(result.files().get("truncated")),
                    Integer.valueOf(LocalWorkspaceFiles.MAX_UPLOAD_BYTES).equals(maximum) ? maximum : null);
        } catch (IllegalArgumentException error) {
            throw unavailable();
        }
    }

    public FileResult read(String tenant, String actor, String workspace, String cwd, String path, String revision) {
        return read(tenant, actor, new Locator(null, workspace, cwd), path, revision);
    }

    public FileResult read(String tenant, String actor, Locator locator, String path, String revision) {
        var result = exchange(tenant, actor, locator, revision,
                Map.of("protocolVersion", 1, "operation", "read", "path", path));
        var file = result.files();
        try {
            String text = (String) file.get("text");
            byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
            if (bytes.length == 0 || bytes.length > 24576 || text.indexOf('\0') >= 0
                    || !path.equals(file.get("path")) || !DigestUtils.sha256Hex(bytes).equals(file.get("sha256"))) {
                throw unavailable();
            }
            return new FileResult(result.revision(), path, (String) file.get("name"), "text/plain",
                    text, bytes.length, DigestUtils.sha256Hex(bytes));
        } catch (ClassCastException | NullPointerException error) {
            throw unavailable();
        }
    }

    private static final int MAX_INSTRUCTION_CALLS = 12;
    private static final long MAX_INSTRUCTION_IMPORT_NANOS = TimeUnit.SECONDS.toNanos(30);

    /**
     * Reads a root Workspace's instruction files for import, outside any
     * transaction and without an actor: the caller has already decided the
     * Workspace is the one to import. Returns null when this server cannot
     * read the storage; any other failure throws.
     */
    public InstructionTexts.InstructionSet instructionFiles(String tenant, String workspaceId) {
        return instructionFiles(tenant, workspaceId, System::nanoTime);
    }

    InstructionTexts.InstructionSet instructionFiles(String tenant, String workspaceId, LongSupplier nanoClock) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        var rows = jdbc.queryForList("SELECT w.workspace_generation, w.storage_id, s.storage_kind FROM ma_workspace w"
                + " JOIN ma_storage s ON s.tenant_id = w.tenant_id AND s.storage_id = w.storage_id"
                + " WHERE w.tenant_id = ? AND w.workspace_id = ? AND w.workspace_kind = 'ROOT' AND w.state = 'ACTIVE'",
                tenant, workspaceId);
        if (rows.size() != 1) {
            throw unavailable();
        }
        String kind = (String) rows.getFirst().get("storage_kind");
        if (!"LOCAL".equals(kind) && !"SSH_LOCAL".equals(kind)) {
            return null;
        }
        var binding = new ContextBinding(tenant, workspaceId,
                ((Number) rows.getFirst().get("workspace_generation")).longValue(),
                (String) rows.getFirst().get("storage_id"), ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        if (!reads.tryAcquire()) {
            throw new ManagedAgentException(503, "workspace_files_busy", "Workspace file access is busy; try again.");
        }
        try {
            Map<String, String> localRoot = "LOCAL".equals(kind) ? guard.fileRootForRead(binding) : null;
            List<InstructionTexts.InstructionFile> collected = new ArrayList<>();
            int totalBytes = 0;
            int calls = 0;
            boolean truncated = false;
            String after = null;
            long deadline = nanoClock.getAsLong() + MAX_INSTRUCTION_IMPORT_NANOS;
            while (true) {
                Map<String, Object> request = new LinkedHashMap<>();
                request.put("protocolVersion", 1);
                request.put("operation", "instructions");
                request.put("recursive", true);
                if (after != null) {
                    request.put("after", after);
                }
                var result = "SSH_LOCAL".equals(kind) ? ssh.files(binding, request)
                        : local(localRoot, binding, null, request);
                if (!(result.get("files") instanceof Map<?, ?> contents)
                        || !Integer.valueOf(1).equals(mapper.convertValue(contents.get("protocolVersion"), Integer.class))) {
                    throw unavailable();
                }
                var page = mapper.convertValue(contents.get("files"), InstructionTexts.InstructionFile[].class);
                if (page == null) {
                    throw unavailable();
                }
                if (Boolean.TRUE.equals(contents.get("truncated"))) {
                    truncated = true;
                }
                boolean stoppedByLimit = false;
                for (InstructionTexts.InstructionFile file : page) {
                    if (file == null) {
                        throw unavailable();
                    }
                    int fileBytes = file.text() == null ? 0 : file.text().getBytes(StandardCharsets.UTF_8).length;
                    if (collected.size() >= InstructionTexts.MAX_FILES
                            || totalBytes + fileBytes > InstructionTexts.MAX_TOTAL_BYTES) {
                        truncated = true;
                        stoppedByLimit = true;
                        break;
                    }
                    collected.add(file);
                    totalBytes += fileBytes;
                }
                if (stoppedByLimit) {
                    break;
                }
                Object rawNext = contents.get("next");
                if (rawNext == null) {
                    break;
                }
                if (!(rawNext instanceof String nextCursor) || nextCursor.isEmpty()
                        || (after != null && nextCursor.compareTo(after) <= 0)) {
                    throw unavailable();
                }
                calls++;
                if (collected.size() >= InstructionTexts.MAX_FILES
                        || totalBytes >= InstructionTexts.MAX_TOTAL_BYTES
                        || calls >= MAX_INSTRUCTION_CALLS
                        || nanoClock.getAsLong() >= deadline) {
                    truncated = true;
                    break;
                }
                after = nextCursor;
            }
            return new InstructionTexts.InstructionSet(collected, truncated);
        } catch (IllegalArgumentException | NullPointerException error) {
            throw unavailable();
        } finally {
            reads.release();
        }
    }

    @Override
    public Map<String, Object> execute(String tenantId, String actorId,
            String sessionId, String workspaceId, String cwdRelative,
            Map<String, Object> githubRequest) {
        return github(tenantId, actorId, new Locator(sessionId, workspaceId, cwdRelative), githubRequest);
    }

    public Map<String, Object> github(String tenant, String actor, Locator locator, Map<String, Object> github) {
        boolean allowWorkspaceReader = locator.sessionId() == null;
        Scope before = readScope(tenant, actor, locator, allowWorkspaceReader);
        if (!githubReads.tryAcquire()) {
            throw new ManagedAgentException(503, "workspace_files_busy", "GitHub access is busy; try again.");
        }
        try {
            Map<String, Object> result;
            if ("SSH_LOCAL".equals(before.kind())) {
                result = ssh.github(before.binding(), before.sessionFileScope(), github);
            } else if ("LOCAL".equals(before.kind())) {
                var root = guard.fileRoot(before.binding());
                result = localGitHub(root, before.binding(), before.sessionFileScope(), github);
                if (!root.equals(guard.fileRoot(before.binding()))) {
                    throw changed();
                }
            } else {
                throw new ManagedAgentException(409, "workspace_github_unsupported",
                        "This Workspace storage does not support GitHub PR access.");
            }
            Scope after = readScope(tenant, actor, locator, allowWorkspaceReader);
            if (!before.revision().equals(after.revision())) {
                throw changed();
            }
            if (!(result.get("github") instanceof Map<?, ?> contents) || !Integer.valueOf(1).equals(
                    mapper.convertValue(contents.get("protocolVersion"), Integer.class))) {
                throw LocalWorkspaceFiles.unsupported();
            }
            return mapper.convertValue(contents,
                    mapper.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, Object.class));
        } finally {
            githubReads.release();
        }
    }

    private Map<String, Object> localGitHub(Map<String, String> root, ContextBinding binding,
            Map<String, Object> sessionFileScope, Map<String, Object> github) {
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("protocolVersion", 1);
        request.put("operation", "probe");
        request.put("nodeId", "local-files");
        request.put("stateDirectory", properties.getRuntimeBroker().getStateDirectory());
        request.put("root", root.get("root"));
        request.put("allowedRoots", List.of(root.get("root")));
        request.put("cwdRelative", binding.getCwdRelative());
        request.put("localRootIdentity", Map.of("device", root.get("device"), "inode", root.get("inode")));
        if (sessionFileScope != null) {
            request.put("sessionFileScope", sessionFileScope);
        }
        request.put("github", github);
        return localFiles.readGitHub(properties.getRuntimeBroker().getNodeExecutable(),
                properties.getRuntimeBroker().getWorkerEntry(), request);
    }

    private Map<String, Object> local(Map<String, String> root, ContextBinding binding,
            Map<String, Object> sessionFileScope, Map<String, Object> files) {
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("protocolVersion", 1);
        request.put("operation", "probe");
        request.put("nodeId", "local-files");
        request.put("stateDirectory", properties.getRuntimeBroker().getStateDirectory());
        request.put("root", root.get("root"));
        request.put("allowedRoots", List.of(root.get("root")));
        request.put("cwdRelative", binding.getCwdRelative());
        request.put("localRootIdentity", Map.of("device", root.get("device"), "inode", root.get("inode")));
        if (sessionFileScope != null) {
            request.put("sessionFileScope", sessionFileScope);
        }
        request.put("files", files);
        return localFiles.readFiles(properties.getRuntimeBroker().getNodeExecutable(),
                properties.getRuntimeBroker().getWorkerEntry(), request);
    }

    record Scope(ContextBinding binding, String kind, String revision, Map<String, Object> sessionFileScope, Long mountRevision) {
    }

    private record Exchange(String revision, Map<String, Object> files) {
    }

    private Exchange exchange(String tenant, String actor, Locator locator,
            String expectedRevision, Map<String, Object> files) {
        Scope before = readScope(tenant, actor, locator);
        if (expectedRevision != null && !expectedRevision.equals(before.revision())) {
            throw changed();
        }
        if (!reads.tryAcquire()) {
            throw new ManagedAgentException(503, "workspace_files_busy", "Workspace file access is busy; try again.");
        }
        try {
            Map<String, Object> result;
            if ("SSH_LOCAL".equals(before.kind())) {
                result = ssh.files(before.binding(), before.sessionFileScope(), files);
            } else if ("LOCAL".equals(before.kind())) {
                var root = guard.fileRoot(before.binding());
                result = local(root, before.binding(), before.sessionFileScope(), files);
                if (!root.equals(guard.fileRoot(before.binding()))) {
                    throw changed();
                }
            } else {
                throw new ManagedAgentException(409, "workspace_files_unsupported", "This Workspace storage does not support file references.");
            }
            Scope after = readScope(tenant, actor, locator);
            if (!before.revision().equals(after.revision())) {
                throw changed();
            }
            if (!(result.get("files") instanceof Map<?, ?> contents) || !Integer.valueOf(1).equals(
                    mapper.convertValue(contents.get("protocolVersion"), Integer.class))) {
                throw LocalWorkspaceFiles.unsupported();
            }
            return new Exchange(before.revision(), mapper.convertValue(contents,
                    mapper.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, Object.class)));
        } finally {
            reads.release();
        }
    }

    Scope scope(String tenant, String actor, String workspace, String cwd) {
        return scope(tenant, actor, new Locator(null, workspace, cwd));
    }

    Scope scope(String tenant, String actor, Locator locator) {
        return Objects.requireNonNull(
                transaction.execute(status -> resolveScope(tenant, actor, locator, true, false)));
    }

    Scope readScope(String tenant, String actor, Locator locator) {
        return readScope(tenant, actor, locator, false);
    }

    Scope readScope(String tenant, String actor, Locator locator, boolean allowWorkspaceReader) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        return Objects.requireNonNull(
                readTransaction.execute(status -> resolveScope(tenant, actor, locator, false, allowWorkspaceReader)));
    }

    private Scope resolveScope(String tenant, String actor, Locator locator, boolean lock,
            boolean allowWorkspaceReader) {
        ContextBinding binding = locator.sessionId() == null
                ? workspaceBinding(tenant, actor, locator, lock, allowWorkspaceReader)
                : sessionBinding(tenant, actor, locator.sessionId(), lock);
        if (!properties.getHarness().isWorkspaceFilesEnabled()) {
            throw new ManagedAgentException(409, "workspace_files_disabled", "Workspace file access is disabled.");
        }
        var rows = jdbc.queryForList("SELECT storage_kind, registration_json, registration_revision, mount_revision, fence_operation_id FROM ma_storage"
                + " WHERE tenant_id = ? AND storage_id = ?" + (lock ? " FOR UPDATE" : ""),
                tenant, binding.getStorageId());
        if (rows.size() != 1 || rows.getFirst().get("fence_operation_id") != null) {
            throw unavailable();
        }
        String storageKind = (String) rows.getFirst().get("storage_kind");
        Map<String, Object> sessionFileScope = null;
        long worktreeRevision = 0;
        if (locator.sessionId() != null) {
            var worktree = JdbcSessionWorktreeStore.descriptor(worktreeFiles, jdbc, tenant, locator.sessionId());
            JdbcSessionWorktreeStore.requireReady(worktree);
            if (worktree != null) {
                String prefix = ".qwen-managed-worktrees/" + worktree.worktreeId();
                if (!binding.getCwdRelative().equals(prefix) && !binding.getCwdRelative().startsWith(prefix + "/")) {
                    throw unavailable();
                }
                worktreeRevision = worktree.revision();
                Map<String, Object> worktreeRootIdentity;
                if ("SSH_LOCAL".equals(storageKind)) {
                    worktreeRootIdentity = remoteWorktreeRootIdentity(tenant, locator.sessionId());
                } else {
                    var root = lock ? guard.fileRoot(binding) : guard.fileRootForRead(binding);
                    try {
                        var identity = Files.readAttributes(Path.of((String) root.get("root"))
                                .resolve(".qwen-managed-worktrees").resolve(worktree.worktreeId()), "unix:dev,ino", LinkOption.NOFOLLOW_LINKS);
                        worktreeRootIdentity = Map.of("device", Long.toUnsignedString(((Number) identity.get("dev")).longValue()),
                                "inode", Long.toUnsignedString(((Number) identity.get("ino")).longValue()));
                    } catch (IOException error) {
                        throw unavailable();
                    }
                }
                sessionFileScope = Map.of("sessionId", locator.sessionId(), "contextDigest", binding.getContextDigest(),
                        "worktreeId", worktree.worktreeId(), "worktreeRevision", worktreeRevision, "cwdRelative", binding.getCwdRelative(),
                        "worktreeRootIdentity", worktreeRootIdentity);
            }
        }
        var owner = jdbc.queryForList("SELECT mount_revision, mount_registration_id, mount_state, mount_operation_id FROM ma_storage_owner"
                + " WHERE physical_id = (SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?)",
                tenant, binding.getStorageId());
        try {
            var identity = locator.sessionId() == null ? List.of(actor, binding.getContextDigest(), rows, owner)
                    : List.of(actor, binding.getContextDigest(), rows, owner, locator.sessionId(), worktreeRevision);
            String revision = DigestUtils.sha256Hex(mapper.writeValueAsBytes(identity));
            Long mountRevision = owner.size() == 1 && owner.getFirst().get("mount_revision") instanceof Number value ? value.longValue() : null;
            return new Scope(binding, storageKind, revision, sessionFileScope, mountRevision);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
    }

    private Map<String, Object> remoteWorktreeRootIdentity(String tenant, String sessionId) {
        var row = JdbcSessionWorktreeStore.find(jdbc, tenant, sessionId);
        if (row == null || row.identityJson() == null) {
            throw unavailable();
        }
        try {
            var node = mapper.readTree(row.identityJson());
            var target = node.path("target");
            String device = target.path("device").asText("");
            String inode = target.path("inode").asText("");
            if (device.isBlank() || inode.isBlank()) {
                throw unavailable();
            }
            return Map.of("device", device, "inode", inode);
        } catch (IOException error) {
            throw unavailable();
        }
    }

    private ContextBinding workspaceBinding(String tenant, String actor, Locator locator, boolean lock,
            boolean allowWorkspaceReader) {
        var selection = new WorkspaceSelection(locator.workspaceId(), locator.cwdRelative());
        if (lock) {
            return registry.resolveForCreation(tenant, actor, selection).binding();
        }
        return (allowWorkspaceReader
                ? registry.resolveForReader(tenant, actor, selection)
                : registry.resolveForRead(tenant, actor, selection)).binding();
    }

    private ContextBinding sessionBinding(String tenant, String actor, String sessionId, boolean lock) {
        var bindings = jdbc.query(
                "SELECT " + ManagedSchemaProjection.SESSION.columns()
                        + " FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                        + " AND status <> 'DELETED' AND (owner_only = 0 OR COALESCE(owner_actor_key, creator_actor_key) = ?)"
                        + (lock ? " FOR UPDATE" : ""),
                (result, row) -> ManagedAgentStore.readBinding(result), tenant, sessionId, actor);
        if (bindings.size() != 1 || bindings.getFirst() == null
                || !registry.accessOf(tenant, actor, bindings.getFirst().getWorkspaceId()).canCreate()) {
            throw sessionNotFound();
        }
        var binding = bindings.getFirst();
        if (jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ? AND state = 'ACTIVE'"
                + " AND workspace_generation = ? AND storage_id = ?", Integer.class, tenant, binding.getWorkspaceId(),
                binding.getWorkspaceGeneration(), binding.getStorageId()).isEmpty()) {
            throw unavailable();
        }
        registry.requireSshNodeAccess(tenant, actor, binding.getStorageId());
        return binding;
    }

    private static ManagedAgentException invalidLocator() {
        return new ManagedAgentException(400, "invalid_request", "Select either a Session or a Workspace directory.");
    }

    private static ManagedAgentException sessionNotFound() {
        return new ManagedAgentException(404, "session_not_found", "Session not found.");
    }

    private static ManagedAgentException changed() {
        return new ManagedAgentException(409, "workspace_file_scope_changed", "Workspace changed; select the file again.");
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(409, "workspace_file_unavailable", "Workspace file is unavailable.");
    }
}
