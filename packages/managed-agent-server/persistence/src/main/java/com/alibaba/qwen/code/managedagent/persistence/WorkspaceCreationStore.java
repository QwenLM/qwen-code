package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationRoots.Details;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.WorkspaceSummary;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

@Repository
public class WorkspaceCreationStore {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final TransactionTemplate readTransaction;
    private final TransactionTemplate actionTransaction;
    private final WorkspaceStorageGuard guard;
    private final JdbcManagedWorkspaceRegistry registry;
    private final WorkspaceCreationRoots roots;
    private final WorkspaceLocalDirectories localDirectories;
    private final boolean localDirectoryImport;
    private final boolean privateWorkspaceSessions;
    private final ObjectMapper json;
    private final Clock clock;

    public WorkspaceCreationStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            WorkspaceStorageGuard guard, JdbcManagedWorkspaceRegistry registry,
            ManagedAgentSettings properties, @Qualifier("managedAgentObjectMapper") ObjectMapper json, @Qualifier("managedAgentClock") Clock clock) {
        this.jdbc = jdbc;
        transaction = new TransactionTemplate(manager);
        actionTransaction = new TransactionTemplate(manager);
        actionTransaction.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        readTransaction = new TransactionTemplate(manager);
        readTransaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.guard = guard;
        this.registry = registry;
        roots = new WorkspaceCreationRoots(jdbc, properties);
        localDirectories = new WorkspaceLocalDirectories(properties);
        localDirectoryImport = properties.getRuntimeBroker().isLocalDirectoryImportEnabled();
        privateWorkspaceSessions = properties.defaultWorkspaceSessionsToPrivate();
        this.json = json;
        this.clock = clock;
    }

    public boolean enabled() {
        return roots.enabled() && guard.enabled();
    }

    public WorkspaceSummary create(String tenant, String actor, String displayName, String key) {
        return create(tenant, actor, displayName, key, null, null);
    }

    public boolean directorySelectionEnabled() {
        return guard.enabled();
    }

    public boolean localDirectoryImportEnabled() {
        return localDirectoryImport && guard.enabled();
    }

    public WorkspaceSummary create(String tenant, String actor, String displayName, String key,
            String sourceWorkspaceId, String cwdRelative) {
        return create(tenant, actor, displayName, key, sourceWorkspaceId, cwdRelative, null);
    }

    public WorkspaceSummary create(String tenant, String actor, String displayName, String key,
            String sourceWorkspaceId, String cwdRelative, String localPath) {
        if (localPath != null && (sourceWorkspaceId != null || cwdRelative != null)) {
            throw new ManagedAgentException(400, "invalid_request",
                    "Local path and source Workspace must not be combined.");
        }
        if (sourceWorkspaceId == null && cwdRelative != null
                || sourceWorkspaceId != null && cwdRelative == null) {
            throw new ManagedAgentException(400, "invalid_request",
                    "Source Workspace and directory must be supplied together.");
        }
        WorkspaceSelection selected = sourceWorkspaceId == null ? null
                : new WorkspaceSelection(sourceWorkspaceId, cwdRelative);
        if (localPath != null ? !localDirectoryImportEnabled()
                : selected == null ? !enabled() : !directorySelectionEnabled()) {
            throw new ManagedAgentException(409, "workspace_creation_unavailable",
                    "Workspace creation is not enabled.");
        }
        String name = workspaceName(displayName);
        if (key == null || !key.matches("[\\x21-\\x7e]{1,128}")) {
            throw new ManagedAgentException(400, "invalid_idempotency_key",
                    "Idempotency-Key must contain 1-128 visible characters.");
        }
        WorkspaceStorageKindGuard.requireFreshTransaction();
        byte[] actorKey = ManagedWorkspaceRegistry.actorKey(tenant, actor);
        String scope = ManagedReceipts.actorScope(actorKey);
        String receiptKey = ManagedSchemaKeys.receiptKey(ReceiptNamespace.WORKSPACE_CREATE,
                tenant, ReceiptScope.ACTOR, scope, key);
        ManagedReceipts.Receipt receipt = find(tenant, scope, key, false);
        if (receipt == null) {
            try {
                receipt = transaction.execute(status -> {
                    long now = clock.millis();
                    ManagedReceipts.insert(jdbc, ReceiptNamespace.WORKSPACE_CREATE, tenant,
                            ReceiptScope.ACTOR, scope, key, ManagedSchemaKeys.key(name), "CREATE_WORKSPACE", actorKey,
                            null, null, "PENDING", null, null, now);
                    Details details;
                    if (localPath != null) {
                        Path project = localDirectories.project(localPath);
                        var existing = localSource(tenant, actor, project);
                        if (existing == null) {
                            Path root = localDirectories.root(project);
                            requireNoRemovedStorageOwner(tenant, actor, root);
                            String relative = new WorkspaceSelection("workspace-" + receiptKey,
                                    root.equals(project) ? "." : root.relativize(project).toString()).cwdRelative();
                            details = new Details("workspace-" + receiptKey, WorkspaceCreationRoots.IMPORTED_PREFIX + receiptKey, name,
                                    UUID.randomUUID().toString(), null, null, relative,
                                    guard.identity(root));
                        } else {
                            details = sourceDetails(tenant, actor, name, receiptKey, existing);
                        }
                    } else if (selected == null) {
                        details = new Details("workspace-" + receiptKey, "created-" + receiptKey,
                                name, UUID.randomUUID().toString());
                    } else {
                        details = sourceDetails(tenant, actor, name, receiptKey, selected);
                    }
                    jdbc.update("UPDATE ma_request_receipt SET result_json = ?, request_digest = ? WHERE receipt_key = ?",
                            encode(details), digest(name, selected, details.sourceGeneration(), localPath), receiptKey);
                    return find(tenant, scope, key, true);
                });
            } catch (DuplicateKeyException race) {
                receipt = find(tenant, scope, key, false);
                if (receipt == null) {
                    throw race;
                }
            }
        }
        Details details = WorkspaceCreationRoots.details(Objects.requireNonNull(receipt).resultJson(), receiptKey);
        String digest = digest(name, selected, details.sourceGeneration(), localPath);
        requireDigest(receipt, digest);
        if ("COMPLETED".equals(receipt.state())) {
            return replay(tenant, actor, details);
        }
        if (!"PENDING".equals(receipt.state())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (details.localRoot() != null) {
            details = reuseImportedRoot(tenant, actor, scope, key, details, digest);
            if ("COMPLETED".equals(find(tenant, scope, key, false).state())) {
                return replay(tenant, actor, details);
            }
        }
        final Details admitted = details;
        try {
            if (admitted.sourceWorkspaceId() == null) {
                if (admitted.localRoot() == null) {
                    roots.prepare(tenant, receiptKey);
                }
                guard.registerCreated(tenant, details.storageId(), details.registrationId());
            } else {
                transaction.executeWithoutResult(status -> verifySource(tenant, actor, admitted));
            }
        } catch (RuntimeException error) {
            ManagedReceipts.Receipt current = find(tenant, scope, key, false);
            if (current != null && "COMPLETED".equals(current.state())) {
                requireDigest(current, digest);
                return replay(tenant, actor, WorkspaceCreationRoots.details(current.resultJson(), receiptKey));
            }
            throw error;
        }
        transaction.executeWithoutResult(status -> {
            ManagedReceipts.Receipt current = find(tenant, scope, key, true);
            requireDigest(Objects.requireNonNull(current), digest);
            if ("COMPLETED".equals(current.state())) {
                return;
            }
            if (!"PENDING".equals(current.state())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            long now = clock.millis();
            Details completed = WorkspaceCreationRoots.details(current.resultJson(), receiptKey);
            var source = completed.sourceWorkspaceId() == null ? null : verifySource(tenant, actor, completed);
            if (completed.localRoot() != null) {
                Path root = Path.of(completed.localRoot().root());
                if (!completed.localRoot().equals(guard.identity(root, completed.localRoot()))) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                localDirectories.project(root.resolve(completed.cwdRelative()).toString());
            }
            publish(tenant, actor, receiptKey, completed, source, now);
        });
        return replay(tenant, actor, details);
    }

    static String workspaceName(String displayName) {
        String name = displayName == null ? "" : displayName.strip();
        if (!WorkspaceCreationRoots.validDisplayName(name)) {
            throw new ManagedAgentException(400, "invalid_workspace_name",
                    "Workspace name must contain 1-128 characters without control characters.");
        }
        return name;
    }

    public record Actions(boolean rename, boolean remove, boolean sharedStorage, boolean blocked) {}

    public record RemovedWorkspace(String workspaceId, String displayName) {}

    static final String TERMINAL_OPERATION_STATES =
            "'COMPLETED','FAILED','CANCELLED','SUPERSEDED','READY','SUCCEEDED','RETURNED','SUPPRESSED','REMOVED',"
                    + "'SEALED','VERIFIED','ABORTED','INVALIDATED','QUARANTINED','UNSUPPORTED','completed','failed','EXPIRED'";
    static final String TERMINAL_OPERATION_KINDS =
            " AND NOT (operation_kind IN ('CHILD_SESSION_START','CHILD_SESSION_CLOSE') AND state IN ('done','orphaned','unknown'))"
                    + " AND NOT (operation_kind IN ('CHANNEL_INGRESS','PR_WATCH_INJECT') AND state = 'admitted')";
    // Mirrors AgentLifecycleOperations.hasLiveTurn: only the permanently
    // refused workflow error settles a Turn without completing it.
    static final String LIVE_TURN =
            "t.status IN ('ACCEPTED','RUNNING','CANCELLING') AND (t.status = 'CANCELLING'"
                    + " OR t.error_code IS NULL OR t.error_code <> '" + AgentStateStore.WORKFLOW_RECOVERY_BLOCKED + "')";

    public List<RemovedWorkspace> removed(String tenant, String actor, String localPath) {
        ManagedWorkspaceRegistry.actorKey(tenant, actor);
        Path project = importPath(localPath);
        if (!guard.enabled()) {
            return List.of();
        }
        return jdbc.query("SELECT w.workspace_id, w.display_name, w.storage_id, a.actor_id, w.tenant_id, r.result_json"
                        + " FROM ma_workspace w JOIN ma_workspace_access a ON a.tenant_id = w.tenant_id AND a.workspace_id = w.workspace_id"
                        + " JOIN ma_storage s ON s.tenant_id = w.tenant_id AND s.storage_id = w.storage_id"
                        + " JOIN ma_request_receipt r ON r.tenant_id = w.tenant_id AND r.receipt_key = SUBSTRING(w.workspace_id, 11)"
                        + " AND r.namespace = 'WORKSPACE_CREATE' AND r.state = 'COMPLETED'"
                        + " WHERE w.tenant_id = ? AND a.actor_id = ? AND a.role = 'OWNER' AND w.state = 'REMOVED'"
                        + " AND w.workspace_kind = 'ROOT' AND w.is_default = FALSE AND s.storage_kind = 'LOCAL'"
                        + " AND s.registration_state = 'REGISTERED' ORDER BY w.workspace_id",
                (row, index) -> {
                    String id = row.getString("workspace_id");
                    if (!tenant.equals(row.getString("tenant_id")) || !actor.equals(row.getString("actor_id"))
                            || !removableRoot(id, row.getString("storage_id"))) {
                        return null;
                    }
                    if (project != null) {
                        var details = WorkspaceCreationRoots.details(row.getString("result_json"), id.substring("workspace-".length()));
                        if (details.localRoot() == null || !Path.of(details.localRoot().root()).resolve(details.cwdRelative()).normalize().equals(project)) {
                            return null;
                        }
                    }
                    return new RemovedWorkspace(id, row.getString("display_name"));
                }, tenant, actor).stream().filter(Objects::nonNull).toList();
    }

    private Path importPath(String localPath) {
        if (localPath == null) {
            return null;
        }
        if (!localDirectoryImportEnabled()) {
            throw conflict();
        }
        return localDirectories.project(localPath);
    }

    // Discovery and removal must agree. Only a revoked creator's untouched private Session
    // can be closed without a Harness lifecycle; never infer emptiness from the absence of a live Turn.
    private static final String RECLAIMABLE = "x.status = 'ACTIVE' AND x.session_kind = 'PUBLIC' AND x.owner_only = 1"
            + " AND x.creator_actor_key IS NOT NULL AND x.owner_actor_key = x.creator_actor_key"
            + " AND x.parent_session_id IS NULL AND x.memory_store_id IS NULL AND x.is_recovery_protected = 0"
            + " AND x.harness_placement_state = 'UNASSIGNED' AND x.harness_claim_requested_at IS NULL"
            + " AND x.harness_claim_reserved_until IS NULL AND x.harness_boot_id IS NULL"
            + " AND NOT EXISTS (SELECT 1 FROM ma_workspace_access g WHERE g.tenant_id = x.tenant_id"
            + " AND g.workspace_id = x.workspace_id AND g.actor_id = x.owner_actor_key)"
            + " AND EXISTS (SELECT 1 FROM ma_event_stream e WHERE e.tenant_id = x.tenant_id AND e.session_id = x.session_id"
            + " AND e.stream_kind = 'SESSION' AND e.last_sequence = 1)"
            + " AND NOT EXISTS (SELECT 1 FROM ma_turn t WHERE t.tenant_id = x.tenant_id AND t.session_id = x.session_id)"
            + " AND NOT EXISTS (SELECT 1 FROM ma_message m WHERE m.tenant_id = x.tenant_id AND m.session_id = x.session_id)"
            + " AND NOT EXISTS (SELECT 1 FROM ma_user_message u WHERE u.tenant_id = x.tenant_id AND u.session_id = x.session_id)"
            + " AND NOT EXISTS (SELECT 1 FROM ma_session_record r WHERE r.tenant_id = x.tenant_id AND r.session_id = x.session_id)"
            + " AND NOT EXISTS (SELECT 1 FROM ma_side_query q WHERE q.tenant_id = x.tenant_id AND q.session_id = x.session_id)"
            + " AND NOT EXISTS (SELECT 1 FROM ma_session_head h WHERE h.tenant_id = x.tenant_id AND h.session_id = x.session_id)";

    public Map<String, Actions> actions(String tenant, String actor, List<String> ids) {
        if (ids.isEmpty()) {
            return Map.of();
        }
        var arguments = new ArrayList<Object>();
        arguments.add(tenant);
        arguments.add(actor);
        arguments.addAll(ids);
        var result = new HashMap<String, Actions>();
        jdbc.query("SELECT w.workspace_id, w.storage_id, w.is_default, a.actor_id,"
                        + " (EXISTS (SELECT 1 FROM ma_workspace other_w WHERE other_w.tenant_id = w.tenant_id"
                        + " AND other_w.storage_id = w.storage_id AND other_w.workspace_id <> w.workspace_id)"
                        + " OR EXISTS (SELECT 1 FROM ma_storage other_s WHERE other_s.physical_id = s.physical_id"
                        + " AND (other_s.tenant_id <> s.tenant_id OR other_s.storage_id <> s.storage_id))) AS shared_storage,"
                        + " (EXISTS (SELECT 1 FROM ma_session x WHERE x.tenant_id = w.tenant_id"
                        + " AND (x.workspace_id = w.workspace_id OR x.workspace_storage_id = w.storage_id)"
                        + " AND x.status NOT IN ('CLOSED','ARCHIVED','DELETED')"
                        + (privateWorkspaceSessions ? " AND (x.workspace_id = w.workspace_id AND x.workspace_storage_id = w.storage_id"
                                + " AND x.workspace_generation = w.workspace_generation AND " + RECLAIMABLE + ") IS NOT TRUE" : "")
                        + ")"
                        + " OR EXISTS (SELECT 1 FROM ma_schedule x WHERE x.tenant_id = w.tenant_id"
                        + " AND x.workspace_id = w.workspace_id AND x.state <> 'retired')"
                        + " OR EXISTS (SELECT 1 FROM ma_session_worktree x WHERE x.tenant_id = w.tenant_id"
                        + " AND x.storage_id = w.storage_id AND x.state <> 'REMOVED')"
                        + " OR EXISTS (SELECT 1 FROM ma_operation x WHERE x.tenant_id = w.tenant_id"
                        + " AND (x.workspace_id = w.workspace_id OR x.storage_id = w.storage_id"
                        + " OR x.session_id IN (SELECT session_id FROM ma_session y WHERE y.tenant_id = w.tenant_id"
                        + " AND y.workspace_id = w.workspace_id))"
                        + " AND x.state NOT IN (" + TERMINAL_OPERATION_STATES + ")" + TERMINAL_OPERATION_KINDS + ")"
                        + " OR EXISTS (SELECT 1 FROM ma_turn t JOIN ma_session y ON y.tenant_id = t.tenant_id"
                        + " AND y.session_id = t.session_id WHERE y.tenant_id = w.tenant_id"
                        + " AND y.workspace_id = w.workspace_id AND " + LIVE_TURN + ")"
                        + " OR EXISTS (SELECT 1 FROM ma_operation_work x WHERE x.physical_id = s.physical_id"
                        + " AND x.work_kind = 'RUNTIME_BINDING' AND x.state = 'CONTROL_DISPATCH')"
                        + " OR EXISTS (SELECT 1 FROM ma_runtime_binding x WHERE x.tenant_id = w.tenant_id"
                        + " AND (x.storage_id = w.storage_id OR x.workspace_id = w.workspace_id)"
                        + " AND (x.binding_state NOT IN ('RELEASED','FAILED')"
                        + " OR (x.binding_state = 'FAILED' AND x.is_provision_seeded = TRUE)))"
                        + " OR EXISTS (SELECT 1 FROM ma_runtime_binding b JOIN ma_tool_execution e ON b.binding_id = e.binding_id"
                        + " WHERE b.tenant_id = w.tenant_id AND (b.storage_id = w.storage_id"
                        + " OR (b.storage_id IS NULL AND b.workspace_id = w.workspace_id))"
                        + " AND e.execution_state NOT IN ('SETTLED','ABANDONED'))"
                        + " OR EXISTS (SELECT 1 FROM ma_runtime_session x WHERE x.execution_storage_id = s.physical_id"
                        + " OR (x.tenant_id = w.tenant_id AND x.workspace_id = w.workspace_id"
                        + " AND (x.session_state NOT IN ('RELEASED','FAILED') OR x.mount_operation_id IS NOT NULL)))"
                        + " OR NOT EXISTS (SELECT 1 FROM ma_storage_owner x WHERE x.physical_id = s.physical_id"
                        + " AND x.tenant_id = w.tenant_id AND x.storage_id = w.storage_id)"
                        + " OR EXISTS (SELECT 1 FROM ma_storage_owner x WHERE x.physical_id = s.physical_id"
                        + " AND x.tenant_id = w.tenant_id AND x.storage_id = w.storage_id"
                        + " AND (x.mount_state <> 'READY' OR x.mount_operation_id IS NOT NULL OR x.member_count <> 0"
                        + " OR x.holder_id IS NOT NULL OR x.maintenance_id IS NOT NULL"
                        + " OR x.maintenance_generation IS NOT NULL OR x.binding_id IS NOT NULL"
                        + " OR x.runtime_generation IS NOT NULL OR x.runtime_session_id IS NOT NULL))"
                        + ") AS blocked"
                        + " FROM ma_workspace w"
                        + " JOIN ma_workspace_access a ON a.tenant_id = w.tenant_id AND a.workspace_id = w.workspace_id"
                        + " JOIN ma_storage s ON s.tenant_id = w.tenant_id AND s.storage_id = w.storage_id"
                        + " WHERE w.tenant_id = ? AND a.actor_id = ? AND a.role = 'OWNER' AND w.state = 'ACTIVE'"
                        + " AND w.workspace_kind = 'ROOT' AND s.storage_kind = 'LOCAL' AND s.registration_state = 'REGISTERED'"
                        + " AND w.workspace_id IN (" + String.join(",", Collections.nCopies(ids.size(), "?")) + ")",
                row -> {
                    String id = row.getString("workspace_id");
                    if (actor.equals(row.getString("actor_id"))) {
                        boolean shared = row.getBoolean("shared_storage");
                        boolean eligible = !shared && !row.getBoolean("is_default")
                                && removableRoot(id, row.getString("storage_id"));
                        boolean blocked = eligible && row.getBoolean("blocked");
                        result.put(id, new Actions(true, eligible && !blocked, shared, blocked));
                    }
                }, arguments.toArray());
        return result;
    }

    private boolean removableRoot(String workspace, String storage) {
        return guard.enabled() && storage.matches("(?:created|imported)-[a-f0-9]{64}")
                && workspace.equals("workspace-" + storage.substring(storage.indexOf('-') + 1));
    }

    public void rename(String tenant, String actor, String workspace, String displayName) {
        String name = workspaceName(displayName);
        WorkspaceStorageKindGuard.requireFreshTransaction();
        actionTransaction.executeWithoutResult(status -> {
            lockOwnedRoot(tenant, actor, workspace, null);
            jdbc.update("UPDATE ma_workspace SET display_name = ?, gmt_modified = ? WHERE tenant_id = ? AND workspace_id = ?",
                    name, clock.millis(), tenant, workspace);
        });
    }

    public void remove(String tenant, String actor, String workspace) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        actionTransaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant);
            String storage = lockOwnedRoot(tenant, actor, workspace, "ACTIVE");
            if (privateWorkspaceSessions) {
                // Serialize with Turn admission before reading related rows at READ_COMMITTED.
                // A failing idle check below rolls the entire close back with the removal.
                jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND status = 'ACTIVE' AND owner_only = 1 FOR UPDATE", String.class, tenant, workspace);
                jdbc.update("UPDATE ma_session x SET status = 'CLOSED', gmt_modified = ?, version = version + 1"
                        + " WHERE x.tenant_id = ? AND x.workspace_id = ? AND x.workspace_storage_id = ?"
                        + " AND x.workspace_generation = (SELECT workspace_generation FROM ma_workspace"
                        + " WHERE tenant_id = ? AND workspace_id = ?) AND " + RECLAIMABLE,
                        clock.millis(), tenant, workspace, storage, tenant, workspace);
                WakeRecoveryQueries.clearWakeOnClosedWorkspaceSessions(jdbc, tenant, workspace, clock.millis());
            }
            verifyExclusiveRoot(tenant, actor, workspace, storage, ".");
            if (jdbc.update("UPDATE ma_workspace SET state = 'REMOVED', gmt_modified = ? WHERE tenant_id = ?"
                    + " AND workspace_id = ? AND state = 'ACTIVE' AND is_default = FALSE", clock.millis(), tenant, workspace) != 1) {
                throw conflict();
            }
        });
    }

    public WorkspaceSummary restore(String tenant, String actor, String workspace, String localPath) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        return actionTransaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant);
            String storage = lockOwnedRoot(tenant, actor, workspace, "REMOVED");
            if (localPath != null && removed(tenant, actor, localPath).stream().noneMatch(item -> workspace.equals(item.workspaceId()))) {
                throw conflict();
            }
            // Binding resolution requires ACTIVE; the transaction rolls back if the retained storage changed.
            if (jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE', gmt_modified = ? WHERE tenant_id = ?"
                    + " AND workspace_id = ? AND state = 'REMOVED'", clock.millis(), tenant, workspace) != 1) {
                throw conflict();
            }
            var item = registry.findReadable(tenant, actor, workspace);
            verifyExclusiveRoot(tenant, actor, workspace, storage, item.defaultCwdRelative());
            return item;
        });
    }

    private void verifyExclusiveRoot(String tenant, String actor, String workspace, String storage, String cwd) {
        var binding = registry.resolveOwnedDirectory(tenant, actor, workspace, cwd).binding();
        // Lock the same physical owner as Git and storage admission before checking committed work.
        String physical = LocalStorageOwners.key(jdbc, tenant, storage, true);
        if (jdbc.queryForList("SELECT 1 FROM ma_storage WHERE physical_id = ? LIMIT 2 FOR UPDATE",
                Integer.class, physical).size() != 1
                || jdbc.queryForList("SELECT 1 FROM ma_storage_owner WHERE physical_id = ? AND tenant_id = ?"
                        + " AND storage_id = ? AND mount_state = 'READY' AND mount_operation_id IS NULL"
                        + " AND member_count = 0 AND holder_id IS NULL AND maintenance_id IS NULL AND maintenance_generation IS NULL"
                        + " AND binding_id IS NULL AND runtime_generation IS NULL AND runtime_session_id IS NULL FOR UPDATE",
                        Integer.class, physical, tenant, storage).size() != 1) {
            throw conflict();
        }
        guard.verifyLocked(binding);
        requireIdle(tenant, workspace, storage, physical);
    }

    private String lockOwnedRoot(String tenant, String actor, String workspace, String expectedState) {
        new WorkspaceSelection(workspace, ".");
        ManagedWorkspaceRegistry.actorKey(tenant, actor);
        var roots = jdbc.query("SELECT tenant_id, workspace_id, storage_id, state, is_default FROM ma_workspace"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND workspace_kind = 'ROOT' FOR UPDATE",
                (row, index) -> new Root(row.getString("tenant_id"), row.getString("workspace_id"),
                        row.getString("storage_id"), row.getString("state"), row.getBoolean("is_default")), tenant, workspace);
        if (roots.size() != 1 || !tenant.equals(roots.getFirst().tenant()) || !workspace.equals(roots.getFirst().workspace())
                || !jdbc.queryForList("SELECT actor_id FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND actor_id = ? AND role = 'OWNER' FOR UPDATE", String.class, tenant, workspace, actor).equals(List.of(actor))
                || !ExternalPrivateWorkspaceGuard.admitsStorage(jdbc, tenant, actor, roots.getFirst().storage())) {
            throw new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
        }
        Root root = roots.getFirst();
        if (!Objects.requireNonNullElse(expectedState, "ACTIVE").equals(root.state())
                || expectedState != null && (root.isDefault() || !removableRoot(workspace, root.storage()))
                || jdbc.queryForList("SELECT 1 FROM ma_storage WHERE tenant_id = ? AND storage_id = ? AND storage_kind = 'LOCAL'"
                        + " AND registration_state = 'REGISTERED' AND fence_operation_id IS NULL FOR UPDATE",
                        Integer.class, tenant, root.storage()).size() != 1) {
            throw conflict();
        }
        return root.storage();
    }

    private record Root(String tenant, String workspace, String storage, String state, boolean isDefault) {}

    private void requireIdle(String tenant, String workspace, String storage, String physical) {
        refuse("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND (parent_workspace_id = ? OR (storage_id = ? AND workspace_id <> ?))",
                tenant, workspace, storage, workspace);
        refuse("SELECT 1 FROM ma_session WHERE tenant_id = ? AND (workspace_id = ? OR workspace_storage_id = ?)"
                + " AND status NOT IN ('CLOSED', 'ARCHIVED', 'DELETED')", tenant, workspace, storage);
        refuse("SELECT 1 FROM ma_turn t JOIN ma_session s ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id"
                + " WHERE s.tenant_id = ? AND s.workspace_id = ? AND " + LIVE_TURN, tenant, workspace);
        refuse("SELECT 1 FROM ma_schedule WHERE tenant_id = ? AND workspace_id = ? AND state <> 'retired'", tenant, workspace);
        refuse("SELECT 1 FROM ma_session_worktree WHERE tenant_id = ? AND storage_id = ? AND state <> 'REMOVED'", tenant, storage);
        refuse("SELECT 1 FROM ma_operation WHERE tenant_id = ? AND (workspace_id = ? OR storage_id = ? OR session_id IN"
                + " (SELECT session_id FROM ma_session WHERE tenant_id = ? AND workspace_id = ?))"
                + " AND state NOT IN (" + TERMINAL_OPERATION_STATES + ")" + TERMINAL_OPERATION_KINDS,
                tenant, workspace, storage, tenant, workspace);
        refuse("SELECT 1 FROM ma_operation_work WHERE physical_id = ? AND work_kind = 'RUNTIME_BINDING' AND state = 'CONTROL_DISPATCH'", physical);
        refuse("SELECT 1 FROM ma_runtime_binding WHERE tenant_id = ? AND (storage_id = ? OR workspace_id = ?)"
                + " AND (binding_state NOT IN ('RELEASED', 'FAILED') OR (binding_state = 'FAILED' AND is_provision_seeded = TRUE))",
                tenant, storage, workspace);
        refuse("SELECT 1 FROM ma_runtime_binding b JOIN ma_tool_execution e ON b.binding_id = e.binding_id"
                + " WHERE b.tenant_id = ? AND (b.storage_id = ? OR (b.storage_id IS NULL AND b.workspace_id = ?))"
                + " AND e.execution_state NOT IN ('SETTLED', 'ABANDONED')", tenant, storage, workspace);
        refuse("SELECT 1 FROM ma_runtime_session WHERE execution_storage_id = ? OR (tenant_id = ? AND workspace_id = ?"
                + " AND (session_state NOT IN ('RELEASED', 'FAILED') OR mount_operation_id IS NOT NULL))", physical, tenant, workspace);
    }

    private void refuse(String sql, Object... args) {
        if (!jdbc.queryForList(sql + " LIMIT 1", Integer.class, args).isEmpty()) {
            throw conflict();
        }
    }

    private static ManagedAgentException conflict() {
        return new ManagedAgentException(409, "workspace_unavailable", "Workspace cannot be changed in its current state.");
    }

    private void publish(String tenant, String actor, String receiptKey, Details completed,
            JdbcManagedWorkspaceRegistry.ResolvedBinding source, long now) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE', ?, ?)",
                tenant, completed.workspaceId(), completed.storageId(), completed.displayName(),
                source == null ? WorkspaceExecutionProfile.CONFIG_REF : source.configRef(),
                source == null ? WorkspaceExecutionProfile.POLICY_REF : source.policyRef(), now, now);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OWNER')", tenant, completed.workspaceId(), actor);
        if (jdbc.update("UPDATE ma_request_receipt SET state = 'COMPLETED', gmt_modified = ?"
                + " WHERE receipt_key = ? AND state = 'PENDING'", now, receiptKey) != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    Path cloneParent(String tenant, boolean prepare) {
        return roots.cloneParent(tenant, prepare);
    }

    void requireCloneTransaction() {
        if (!TransactionSynchronizationManager.isActualTransactionActive()
                || !TransactionSynchronizationManager.hasResource(Objects.requireNonNull(jdbc.getDataSource()))) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    void reserveClone(String tenant, String actor, String key, String digest, Details details) {
        byte[] owner = ManagedWorkspaceRegistry.actorKey(tenant, actor);
        ManagedReceipts.insert(jdbc, ReceiptNamespace.WORKSPACE_CREATE, tenant, ReceiptScope.ACTOR,
                ManagedReceipts.actorScope(owner), key, digest, "CLONE_WORKSPACE", owner, null, null,
                "PENDING", null, null, encode(details), clock.millis());
    }

    void checkClone(String tenant, String actor, String key, String digest, Details details, boolean lock) {
        byte[] owner = ManagedWorkspaceRegistry.actorKey(tenant, actor);
        var receipt = find(tenant, ManagedReceipts.actorScope(owner), key, lock);
        if (receipt == null || !"CLONE_WORKSPACE".equals(receipt.operation()) || !"PENDING".equals(receipt.state())
                || !Arrays.equals(owner, receipt.actorKey()) || !digest.equals(receipt.requestDigest())
                || !details.equals(WorkspaceCreationRoots.details(receipt.resultJson(),
                        details.workspaceId().substring("workspace-".length())))) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    void linkRetry(String receiptKey, String next) {
        if (jdbc.update("UPDATE ma_request_receipt SET result_operation_ref = ?, gmt_modified = ?"
                + " WHERE receipt_key = ? AND result_operation_ref IS NULL AND state = 'PENDING'",
                ManagedSchemaKeys.identity(next), clock.millis(), receiptKey) != 1) {
            throw new ManagedAgentException(409, "clone_retry_conflict", "Clone already retried.");
        }
    }

    void publishClone(String tenant, String actor, String receiptKey, Details details, String physical) {
        String storage = details.storageId();
        WorkspaceStorageKindGuard.lockDomain(jdbc, tenant);
        if (!physical.equals(LocalStorageOwners.key(jdbc, tenant, storage, true))
                || jdbc.queryForList("SELECT storage_id FROM ma_storage WHERE physical_id = ? LIMIT 2 FOR UPDATE",
                        String.class, physical).size() != 1
                || jdbc.queryForList("SELECT 1 FROM ma_storage_owner WHERE physical_id = ? AND tenant_id = ?"
                        + " AND storage_id = ? AND mount_completed_operation_id = ? AND mount_revision = 1"
                        + " AND mount_state = 'READY' AND mount_operation_id IS NULL AND member_count = 0"
                        + " AND holder_id IS NULL AND binding_id IS NULL AND runtime_generation IS NULL"
                        + " AND runtime_session_id IS NULL AND maintenance_id IS NULL AND maintenance_generation IS NULL FOR UPDATE",
                        Integer.class,
                        physical, tenant, storage, details.registrationId()).size() != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
        publish(tenant, actor, receiptKey, details, null, clock.millis());
        guard.verifyLocked(registry.resolveOwnedDirectory(tenant, actor, details.workspaceId(), ".").binding());
    }

    public DirectoryPage localDirectories(String localPath) {
        if (!localDirectoryImportEnabled()) {
            throw new ManagedAgentException(409, "workspace_creation_unavailable",
                    "Local directory import is not enabled.");
        }
        return localDirectories.directories(localPath);
    }

    public DirectoryPage directories(String tenant, String actor, String workspace, String cwd) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        if (!directorySelectionEnabled()) {
            throw new ManagedAgentException(409, "workspace_creation_unavailable",
                    "Directory selection is not enabled.");
        }
        WorkspaceSelection selected = new WorkspaceSelection(workspace, cwd);
        var source = readTransaction.execute(status -> ownedSource(tenant, actor, selected, false));
        ContextBinding binding = Objects.requireNonNull(source).binding();
        Path root = guard.verifiedRoot(binding);
        Path directory = root.resolve(selected.cwdRelative()).normalize();
        List<Directory> children = new ArrayList<>();
        boolean truncated = false;
        try (var entries = Files.newDirectoryStream(directory)) {
            int scanned = 0;
            for (Path child : entries) {
                if (++scanned > 1024) {
                    truncated = true;
                    break;
                }
                String name = child.getFileName().toString();
                if (!reserved(name) && Files.isDirectory(child, LinkOption.NOFOLLOW_LINKS)
                        && child.equals(child.toRealPath()) && Files.isReadable(child) && Files.isExecutable(child)
                        && name.codePoints().noneMatch(Character::isISOControl)) {
                    if (children.size() == 100) {
                        truncated = true;
                        break;
                    }
                    children.add(new Directory(name, root.relativize(child).toString()));
                }
            }
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
        guard.verify(binding);
        var after = readTransaction.execute(status -> ownedSource(tenant, actor, selected, false));
        if (!binding.equals(Objects.requireNonNull(after).binding())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        children.sort(Comparator.comparing(Directory::name));
        return new DirectoryPage(root.toString(), selected.cwdRelative(), children, truncated);
    }

    private Details sourceDetails(String tenant, String actor, String name, String receiptKey, WorkspaceSelection selected) {
        var source = ownedSource(tenant, actor, selected);
        return new Details("workspace-" + receiptKey, source.binding().getStorageId(), name,
                UUID.randomUUID().toString(), selected.workspaceId(), source.binding().getWorkspaceGeneration(),
                selected.cwdRelative());
    }

    private WorkspaceSelection localSource(String tenant, String actor, Path project) {
        List<String> candidates = jdbc.queryForList("SELECT w.workspace_id FROM ma_workspace w"
                        + " JOIN ma_workspace_access a ON a.tenant_id = w.tenant_id AND a.workspace_id = w.workspace_id"
                        + " JOIN ma_storage s ON s.tenant_id = w.tenant_id AND s.storage_id = w.storage_id"
                        + " WHERE w.tenant_id = ? AND a.actor_id = ? AND a.role = 'OWNER'"
                        + " AND w.state = 'ACTIVE' AND w.workspace_kind = 'ROOT' AND s.storage_kind = 'LOCAL'"
                        + " ORDER BY w.workspace_id", String.class, tenant, actor);
        for (String workspace : candidates) {
            String storage = jdbc.queryForObject("SELECT storage_id FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?",
                    String.class, tenant, workspace);
            Path root;
            try {
                root = guard.configuredRoot(tenant, storage);
            } catch (ManagedAgentException | RuntimeBrokerException unavailable) {
                continue;
            }
            if (root != null && project.startsWith(root)) {
                var selection = new WorkspaceSelection(workspace, root.equals(project) ? "." : root.relativize(project).toString());
                ownedSource(tenant, actor, selection);
                return selection;
            }
        }
        return null;
    }

    private void requireNoRemovedStorageOwner(String tenant, String actor, Path root) {
        String physicalId = LocalStorageOwners.physicalKey(guard.identity(root));
        List<String> ids = jdbc.queryForList("SELECT w.workspace_id FROM ma_storage_owner o"
                        + " JOIN ma_workspace w ON w.tenant_id = o.tenant_id AND w.storage_id = o.storage_id"
                        + " JOIN ma_workspace_access a ON a.tenant_id = w.tenant_id AND a.workspace_id = w.workspace_id"
                        + " WHERE o.physical_id = ? AND w.tenant_id = ? AND w.state = 'REMOVED'"
                        + " AND w.workspace_kind = 'ROOT' AND a.actor_id = ? AND a.role = 'OWNER'"
                        + " ORDER BY w.workspace_id LIMIT 1",
                String.class, physicalId, tenant, actor);
        if (!ids.isEmpty()) {
            throw new ManagedAgentException(409, "workspace_storage_removed",
                    "A removed workspace still owns this folder's storage. Restore it before importing another folder from the same parent directory.",
                    Map.of("removedWorkspaceId", ids.get(0)));
        }
    }

    private Details reuseImportedRoot(String tenant, String actor, String scope, String key, Details details, String digest) {
        String receiptKey = details.workspaceId().substring("workspace-".length());
        Path root = Path.of(details.localRoot().root());
        localDirectories.requireStorageRoot(root);
        if (!details.localRoot().equals(guard.identity(root, details.localRoot()))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return transaction.execute(status -> {
            var receipt = find(tenant, scope, key, true);
            requireDigest(Objects.requireNonNull(receipt), digest);
            Details current = WorkspaceCreationRoots.details(receipt.resultJson(), receiptKey);
            if (!"PENDING".equals(receipt.state()) || current.localRoot() == null) {
                return current;
            }
            var existing = localSource(tenant, actor, root.resolve(current.cwdRelative()));
            if (existing == null) {
                requireNoRemovedStorageOwner(tenant, actor, root);
                return current;
            }
            Details reused = sourceDetails(tenant, actor, current.displayName(), receiptKey, existing);
            jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE receipt_key = ?", encode(reused), receiptKey);
            return reused;
        });
    }

    private JdbcManagedWorkspaceRegistry.ResolvedBinding ownedSource(String tenant, String actor,
            WorkspaceSelection selected) {
        return ownedSource(tenant, actor, selected, true);
    }

    private JdbcManagedWorkspaceRegistry.ResolvedBinding ownedSource(String tenant, String actor,
            WorkspaceSelection selected, boolean lock) {
        for (String segment : selected.cwdRelative().split("/")) {
            if (reserved(segment)) {
                throw new ManagedAgentException(400, "invalid_cwd", "Select a project directory.");
            }
        }
        var source = lock
                ? registry.resolveOwnedDirectory(tenant, actor, selected.workspaceId(), selected.cwdRelative())
                : registry.resolveOwnedDirectoryForRead(tenant, actor, selected.workspaceId(), selected.cwdRelative());
        Path root = lock ? guard.verifiedRoot(source.binding()) : guard.verifiedRootForRead(source.binding());
        Path directory = root.resolve(selected.cwdRelative()).normalize();
        if (!Files.isReadable(directory) || !Files.isExecutable(directory)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return source;
    }

    private JdbcManagedWorkspaceRegistry.ResolvedBinding verifySource(String tenant, String actor, Details details) {
        var source = ownedSource(tenant, actor,
                new WorkspaceSelection(details.sourceWorkspaceId(), details.cwdRelative()));
        if (source.binding().getWorkspaceGeneration() != details.sourceGeneration()
                || !source.binding().getStorageId().equals(details.storageId())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return source;
    }

    private static boolean reserved(String name) {
        return ".git".equals(name) || ".qwen-child-workspaces".equals(name);
    }

    private static String digest(String name, WorkspaceSelection selected, Long generation, String localPath) {
        if (localPath != null) {
            return ManagedSchemaKeys.key("local-directory-import/1", name, localPath);
        }
        return selected == null ? ManagedSchemaKeys.key(name)
                : ManagedSchemaKeys.key(name, selected.workspaceId(), selected.cwdRelative(), String.valueOf(generation));
    }

    public record Directory(String name, String cwdRelative) {}

    public record DirectoryPage(String root, String cwdRelative, List<Directory> directories, boolean truncated) {}

    private WorkspaceSummary replay(String tenant, String actor, Details details) {
        WorkspaceSummary found = registry.findReadable(tenant, actor, details.workspaceId());
        if (found == null) {
            throw new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
        }
        return found;
    }

    private ManagedReceipts.Receipt find(String tenant, String scope, String key, boolean lock) {
        return ManagedReceipts.find(jdbc, ReceiptNamespace.WORKSPACE_CREATE, tenant,
                ReceiptScope.ACTOR, scope, key, lock);
    }

    private static void requireDigest(ManagedReceipts.Receipt receipt, String digest) {
        if ("CLONE_WORKSPACE".equals(receipt.operation()) || !digest.equals(receipt.requestDigest())) {
            throw new ManagedAgentException(409, "idempotency_conflict",
                    "Idempotency key was already used for another Workspace request.");
        }
    }

    private String encode(Details details) {
        try {
            return json.writeValueAsString(details);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
    }
}
