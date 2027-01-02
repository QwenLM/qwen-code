package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ResolvedBinding;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses.LockMode;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.util.ConcurrentReferenceHashMap;

import javax.sql.DataSource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

@Repository
public class JdbcSessionWorktreeStore
        implements SessionWorktreeStore {
    static final int MAX_WORKTREE_JSON_BYTES = 65_535;
    private WorktreeFiles worktreeFiles;
    @Autowired
    public void configureWorktreeFiles(WorktreeFiles value) { worktreeFiles = value; }

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Map<DataSource, TransactionTemplate> BLOCK_TRANSACTIONS = new ConcurrentReferenceHashMap<>();
    private static final String SELECT = "SELECT w.*, o.claim_owner, o.claim_generation, o.claim_until, o.phase, o.attempt_count"
            + " FROM ma_session_worktree w JOIN ma_operation o ON o.operation_kind = 'SESSION_WORKTREE'"
            + " AND o.tenant_id = w.tenant_id AND o.operation_id = w.operation_id";
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final TransactionTemplate readTransaction;
    private final TransactionTemplate requiresNewTransaction;
    private final JdbcManagedWorkspaceRegistry registry;
    private final WorkspaceStorageGuard guard;
    private String resumeAfter = "";

    public JdbcSessionWorktreeStore(JdbcTemplate jdbc,
            JdbcManagedWorkspaceRegistry registry, WorkspaceStorageGuard guard) {
        this(jdbc, new DataSourceTransactionManager(jdbc.getDataSource()), registry, guard);
    }

    @Autowired
    public JdbcSessionWorktreeStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") @Nullable PlatformTransactionManager manager,
            JdbcManagedWorkspaceRegistry registry, WorkspaceStorageGuard guard) {
        PlatformTransactionManager resolved = manager != null
                ? manager : new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource()));
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(resolved);
        this.readTransaction = new TransactionTemplate(resolved);
        this.readTransaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.requiresNewTransaction = new TransactionTemplate(resolved);
        this.requiresNewTransaction.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        if (jdbc.getDataSource() != null) {
            BLOCK_TRANSACTIONS.put(jdbc.getDataSource(), this.requiresNewTransaction);
        }
        this.registry = registry;
        this.guard = guard;
    }

    public SourceLocation source(String tenant, String actor, WorkspaceSelection selection) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        SourceLocation before = readSource(tenant, actor, selection);
        if (!before.equals(readSource(tenant, actor, selection))) {
            throw SessionWorktreeStore.error("worktree_source_changed");
        }
        return before;
    }

    private SourceLocation readSource(String tenant, String actor, WorkspaceSelection selection) {
        return readTransaction.execute(status -> {
            ResolvedBinding source = registry.resolveForRead(tenant, actor, selection);
            List<Map<String, Object>> storageRows = jdbc.queryForList(
                    "SELECT storage_kind, registration_json, fence_operation_id FROM ma_storage"
                            + " WHERE tenant_id = ? AND storage_id = ?",
                    tenant, source.binding().getStorageId());
            if (storageRows.size() == 1 && "SSH_LOCAL".equals(storageRows.getFirst().get("storage_kind"))) {
                return readSshSource(source, storageRows.getFirst());
            }
            Path root = guard.verifiedRootForRead(source.binding());
            return new SourceLocation(source, root, storageIdentity(source.binding(), LockMode.NONE));
        });
    }

    private SourceLocation readSshSource(ResolvedBinding source, Map<String, Object> storageRow) {
        if (storageRow.get("fence_operation_id") != null) {
            throw SessionWorktreeStore.error("worktree_source_changed");
        }
        String raw = Objects.toString(storageRow.get("registration_json"), "");
        try {
            JsonNode reg = JSON.readTree(raw);
            String nodeId = reg.path("nodeId").asText("");
            JsonNode identity = reg.path("identity");
            String root = identity.path("root").asText("");
            String platform = reg.path("platform").asText("");
            String rootIdentity = identity.path("device").asText("") + ":"
                    + identity.path("inode").asText("") + ":"
                    + identity.path("birthTime").asText("");
            if (nodeId.isBlank() || root.isBlank() || identity.path("device").asText("").isBlank()
                    || identity.path("inode").asText("").isBlank()) {
                throw SessionWorktreeStore.error("worktree_unsupported");
            }
            return new SourceLocation(source, Path.of(root), storageIdentity(source.binding(), LockMode.NONE),
                    nodeId, platform, rootIdentity);
        } catch (IOException error) {
            throw SessionWorktreeStore.error("worktree_unsupported");
        }
    }

    public void authorizeOptions(String tenant, String actor, String workspace) {
        var access = registry.accessOf(tenant, actor, workspace);
        if (!access.canRead()) {
            throw new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
        }
        if (!access.canCreate()) {
            throw new ManagedAgentException(403, "workspace_forbidden", "Workspace cannot be used.");
        }
    }

    public boolean active(Row row) {
        return jdbc.queryForList("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, row.tenantId(), row.sessionId()).equals(List.of("ACTIVE"));
    }

    public Descriptor describe(String tenant, String session) {
        return descriptor(worktreeFiles, jdbc, tenant, session);
    }

    public void admit(String tenant, String actor, String session, Plan plan, ResolvedBinding source) {
        plan.target(source);
        if (!tenant.equals(plan.tenantId())) {
            throw SessionWorktreeStore.error("worktree_source_changed");
        }
        if (plan.isSsh()) {
            verifySshSource(tenant, plan, source);
        } else {
            if (!guard.verifiedRoot(source.binding()).toString().equals(plan.root())) {
                throw SessionWorktreeStore.error("worktree_source_changed");
            }
            worktreeFiles.requireRoot(plan);
        }
        if (plan.storageIdentity() != null && !plan.storageIdentity().equals(storageIdentity(source.binding(), LockMode.UPDATE))) {
            throw SessionWorktreeStore.error("worktree_source_changed");
        }
        String planJson = json(plan);
        if (planJson.getBytes(StandardCharsets.UTF_8).length > MAX_WORKTREE_JSON_BYTES) {
            throw SessionWorktreeStore.error("worktree_layout_unsupported");
        }
        long now = System.currentTimeMillis();
        String physical = JdbcWorkspaceExecutionStore.storageKey(jdbc, plan.source());
        jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                        + " worktree_id, owner_actor_key, state, revision, plan_json, operation_id, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, 'PREPARING', 1, ?, ?, ?, ?)",
                tenant, session, plan.workspaceId(), plan.storageId(), ManagedSchemaKeys.identity(physical), plan.worktreeId(),
                actor, planJson, plan.worktreeId(), now, now);
        createOperation(tenant, session, plan, plan.worktreeId(), "PREPARING", planJson);
    }

    private void createOperation(String tenant, String session, Plan plan, String id, String state, String request) {
        new WorkspaceOperations(jdbc, tenant).create(WorkspaceOperations.Kind.SESSION_WORKTREE, id,
                WorkspaceOperations.values("session_id", session, "storage_id", plan.storageId(), "state", state,
                        "phase", state, "delivery_state", "PENDING", "request_json", request == null ? json(plan) : request));
    }

    public static Descriptor descriptor(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, String tenant, String session) {
        Row row = find(jdbc, tenant, session);
        return verifiedDescriptor(worktreeFiles, jdbc, row);
    }

    private static Descriptor verifiedDescriptor(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, Row row) {
        for (int attempt = 0; attempt < 2 && row != null && "READY".equals(row.state()); attempt++) {
            try {
                String verified = worktreeFiles.verify(row.plan(), row.identityJson());
                if (row.plan().isSsh()
                        && !TransactionSynchronizationManager.isActualTransactionActive()) {
                    // Remote verification runs outside any SQL transaction and
                    // may take time; re-read the row before use so a concurrent
                    // state or revision change is never ignored.
                    Row current = find(jdbc, row.tenantId(), row.sessionId());
                    if (current == null) {
                        return null;
                    }
                    if (!"READY".equals(current.state()) || current.revision() != row.revision()) {
                        row = current;
                        continue;
                    }
                }
                return row.descriptor(worktreeFiles.currentBranch(verified));
            } catch (ManagedAgentException exception) {
                long revision = blockIdentity(jdbc, row, exception.getCode());
                return new Descriptor(row.worktreeId(), row.sessionId(), row.workspaceId(), "blocked", row.plan().branch(),
                        row.plan().baseCommit(), row.plan().cwdRelative(), row.operationId(), revision, exception.getCode());
            }
        }
        if (row == null) {
            return null;
        }
        if (!"READY".equals(row.state())) {
            return row.descriptor();
        }
        // Both attempts lost to concurrent revisions: verify the final row once
        // more and report a blocked descriptor rather than an unverified READY.
        try {
            String verified = worktreeFiles.verify(row.plan(), row.identityJson());
            if (row.plan().isSsh()
                    && !TransactionSynchronizationManager.isActualTransactionActive()) {
                Row current = find(jdbc, row.tenantId(), row.sessionId());
                if (current == null) {
                    return null;
                }
                if (!"READY".equals(current.state())) {
                    return current.descriptor();
                }
                if (current.revision() != row.revision()) {
                    return new Descriptor(row.worktreeId(), row.sessionId(), row.workspaceId(), "blocked",
                            row.plan().branch(), row.plan().baseCommit(), row.plan().cwdRelative(), row.operationId(),
                            current.revision(), "worktree_verification_conflict");
                }
            }
            return row.descriptor(worktreeFiles.currentBranch(verified));
        } catch (ManagedAgentException exception) {
            long revision = blockIdentity(jdbc, row, exception.getCode());
            return new Descriptor(row.worktreeId(), row.sessionId(), row.workspaceId(), "blocked", row.plan().branch(),
                    row.plan().baseCommit(), row.plan().cwdRelative(), row.operationId(), revision,
                    exception.getCode());
        }
    }

    public static boolean isReady(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, String tenant, String session) {
        Descriptor descriptor = descriptor(worktreeFiles, jdbc, tenant, session);
        return descriptor == null || "ready".equals(descriptor.state());
    }

    public static Map<String, Descriptor> descriptors(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, String tenant, List<String> sessions) {
        if (sessions.isEmpty()) {
            return Map.of();
        }
        var args = new ArrayList<Object>();
        args.add(tenant);
        args.addAll(sessions);
        return descriptors(worktreeFiles, jdbc, jdbc.query(SELECT + " WHERE w.tenant_id = ? AND w.session_id IN ("
                        + String.join(",", Collections.nCopies(sessions.size(), "?")) + ")",
                (record, index) -> row(record, index), args.toArray()));
    }

    static Map<String, Descriptor> descriptors(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, List<Row> rows) {
        var result = new LinkedHashMap<String, Descriptor>();
        rows.forEach(row -> result.put(row.sessionId(), verifiedDescriptor(worktreeFiles, jdbc, row)));
        return result;
    }

    public static void requireReady(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, String tenant, String session) {
        requireReady(descriptor(worktreeFiles, jdbc, tenant, session));
    }

    public static void requireReady(Descriptor descriptor) {
        if (descriptor != null && !"ready".equals(descriptor.state())) {
            throw SessionWorktreeStore.error(descriptor.errorCode() == null ? "worktree_" + descriptor.state() : descriptor.errorCode());
        }
    }

    public static void requireCwd(JdbcTemplate jdbc, String tenant, String session, String cwd) {
        Row row = find(jdbc, tenant, session);
        if (row != null && !Path.of(cwd).normalize().startsWith(Path.of(row.plan().worktreeRoot()))) {
            throw SessionWorktreeStore.error("worktree_cwd_outside");
        }
    }

    Row deliveryCheckout(ContextBinding project, String session, String planDigest, LockMode lock) {
        String tenant = project.getTenantId();
        var rows = jdbc.query(SELECT + " JOIN ma_storage st ON st.tenant_id = w.tenant_id AND st.storage_id = w.storage_id"
                        + " AND st.physical_id = w.physical_id AND st.storage_kind = 'LOCAL' AND st.fence_operation_id IS NULL"
                        + " AND st.registration_state = 'REGISTERED' AND o.session_id = w.session_id"
                        + " WHERE w.tenant_id = ? AND w.session_id = ? AND w.state = 'READY' AND o.state = 'READY'"
                        + " AND o.delivery_state = 'DONE'" + JdbcLockClauses.clause(jdbc, lock),
                (result, index) -> DigestUtils.sha256Hex(result.getString("plan_json")).equals(planDigest)
                        ? row(result, index) : null, tenant, session);
        if (rows.size() != 1 || rows.getFirst() == null) {
            return null;
        }
        Row row = rows.getFirst();
        Plan plan = row.plan();
        if (!project.equals(plan.source()) || !row.worktreeId().equals(row.operationId()) || row.generation() < 1
                || plan.isSsh() || row.identityJson() == null || !row.worktreeId().equals(plan.worktreeId())
                || !tenant.equals(plan.tenantId()) || !row.workspaceId().equals(plan.workspaceId())
                || !storageIdentity(plan.source(), lock).equals(plan.storageIdentity())
                || !guard.verifiedRootForRead(plan.source()).toString().equals(plan.root())) {
            return null;
        }
        worktreeFiles.verify(plan, row.identityJson());
        return row;
    }

    public static Row find(JdbcTemplate jdbc, String tenant, String session) {
        List<Row> rows = jdbc.query(SELECT + " WHERE w.tenant_id = ? AND w.session_id = ?",
                JdbcSessionWorktreeStore::row, tenant, session);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    public Row get(String tenant, String actor, String workspace, String id, boolean write) {
        var access = registry.accessOf(tenant, actor, workspace);
        if (!access.canRead() || write && !access.canCreate()) {
            throw notFound();
        }
        List<Row> rows = jdbc.query(SELECT + " WHERE w.tenant_id = ? AND w.workspace_id = ? AND w.worktree_id = ?"
                        + " AND EXISTS (SELECT 1 FROM ma_session s WHERE s.tenant_id = w.tenant_id"
                        + " AND s.session_id = w.session_id AND (s.owner_only = 0 OR COALESCE(s.owner_actor_key, s.creator_actor_key) = ?))",
                JdbcSessionWorktreeStore::row, tenant, workspace, id, actor);
        if (rows.size() != 1) {
            throw notFound();
        }
        if (write && jdbc.queryForList("SELECT 1 FROM ma_session_worktree WHERE tenant_id = ? AND worktree_id = ?"
                        + " AND owner_actor_key = ?", Integer.class, tenant, id, actor).isEmpty()) {
            throw notFound();
        }
        return rows.getFirst();
    }

    public List<Descriptor> list(String tenant, String actor, String workspace) {
        if (!registry.accessOf(tenant, actor, workspace).canRead()) {
            throw notFound();
        }
        List<Row> rows = jdbc.query(SELECT + " WHERE w.tenant_id = ? AND w.workspace_id = ? AND w.state <> 'REMOVED'"
                        + " AND EXISTS (SELECT 1 FROM ma_session s WHERE s.tenant_id = w.tenant_id"
                        + " AND s.session_id = w.session_id AND (s.owner_only = 0 OR COALESCE(s.owner_actor_key, s.creator_actor_key) = ?))"
                        + " ORDER BY w.gmt_create DESC",
                JdbcSessionWorktreeStore::row, tenant, workspace, actor);
        var descriptions = descriptors(worktreeFiles, jdbc, rows);
        return rows.stream().map(row -> descriptions.get(row.sessionId())).toList();
    }

    public List<Row> due() {
        return jdbc.query(SELECT + " WHERE w.state IN ('PREPARING', 'REMOVING') AND o.delivery_state = 'PENDING'"
                + " AND o.available_at <= " + ManagedSchemaTime.SQL_NOW + " AND (o.claim_until IS NULL OR o.claim_until <= " + ManagedSchemaTime.SQL_NOW + ") ORDER BY o.available_at LIMIT 20",
                JdbcSessionWorktreeStore::row);
    }

    public List<String[]> failedInitialSessions() {
        return jdbc.query("SELECT DISTINCT w.tenant_id, w.session_id, w.failure_code FROM ma_session_worktree w"
                + " JOIN ma_turn t ON t.tenant_id = w.tenant_id AND t.session_id = w.session_id"
                + " WHERE w.state IN ('FAILED','BLOCKED') AND t.status = 'ACCEPTED' AND t.is_submission_attempted = FALSE LIMIT 20",
                (result, index) -> new String[] {result.getString("tenant_id"), result.getString("session_id"), result.getString("failure_code")});
    }

    public Row claim(Row row, String owner, long leaseMillis) {
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, row.tenantId());
            if (jdbc.queryForList("SELECT 1 FROM ma_operation WHERE operation_ref = ? AND delivery_state = 'PENDING'"
                            + " AND (claim_until IS NULL OR claim_until <= " + ManagedSchemaTime.SQL_NOW + ") FOR UPDATE", Integer.class,
                    ManagedSchemaKeys.identity(key(row))).isEmpty()) {
                return null;
            }
            String physical = JdbcWorkspaceExecutionStore.storageKey(jdbc, SessionWorktreeStore.storageBinding(row.plan()));
            if (!jdbc.queryForList("SELECT 1 FROM ma_storage_owner WHERE physical_id = ? AND maintenance_id = ?"
                    + " AND holder_id IS NOT NULL FOR UPDATE", Integer.class,
                    ManagedSchemaKeys.identity(physical), row.operationId()).isEmpty()) {
                jdbc.update("UPDATE ma_session_worktree SET state = 'BLOCKED', failure_code = 'maintenance_stop_unverified',"
                        + " revision = revision + 1 WHERE tenant_id = ? AND worktree_id = ?", row.tenantId(), row.worktreeId());
                return null;
            }
            if (jdbc.update("UPDATE ma_operation SET claim_owner = ?, claim_until = " + ManagedSchemaTime.SQL_NOW + " + ?, claim_generation = claim_generation + 1"
                            + " WHERE operation_ref = ? AND delivery_state = 'PENDING' AND (claim_until IS NULL OR claim_until <= " + ManagedSchemaTime.SQL_NOW + ")",
                    owner, leaseMillis, ManagedSchemaKeys.identity(key(row))) != 1) {
                return null;
            }
            return find(jdbc, row.tenantId(), row.sessionId());
        });
    }

    public boolean renew(Row row, String owner, long leaseMillis) {
        return jdbc.update("UPDATE ma_operation SET claim_until = " + ManagedSchemaTime.SQL_NOW + " + ? WHERE operation_ref = ? AND claim_owner = ?"
                        + " AND claim_generation = ? AND claim_until > " + ManagedSchemaTime.SQL_NOW, leaseMillis,
                ManagedSchemaKeys.identity(key(row)), owner, row.generation()) == 1;
    }

    public boolean complete(Row row, String owner, String state, String identity, String error) {
        if (identity != null && identity.getBytes(StandardCharsets.UTF_8).length > MAX_WORKTREE_JSON_BYTES) {
            throw SessionWorktreeStore.error("worktree_identity_conflict");
        }
        return transaction.execute(status -> {
            if (!lockClaim(row, owner)) {
                return false;
            }
            jdbc.update("UPDATE ma_session_worktree SET state = ?, identity_json = COALESCE(?, identity_json),"
                            + " failure_code = ?, revision = revision + 1, gmt_modified = ? WHERE tenant_id = ? AND session_id = ?",
                    state, identity, error, System.currentTimeMillis(), row.tenantId(), row.sessionId());
            jdbc.update("UPDATE ma_operation SET state = ?, phase = ?, delivery_state = 'DONE', failure_code = ?,"
                            + " completed_at = ?, claim_owner = NULL, claim_until = NULL WHERE operation_ref = ?",
                    state, state, error, System.currentTimeMillis(), ManagedSchemaKeys.identity(key(row)));
            return true;
        });
    }

    public void defer(Row row, String owner, String error) {
        defer(row, owner, error, false);
    }

    public void retry(Row row, String owner, String error) {
        defer(row, owner, error, true);
    }

    private void defer(Row row, String owner, String error, boolean failure) {
        transaction.executeWithoutResult(status -> {
            if (lockClaim(row, owner)) {
                long delay = failure ? Math.min(60000, 1000L << Math.min(row.attempts(), 6)) : 1000;
                jdbc.update("UPDATE ma_operation SET available_at = " + ManagedSchemaTime.SQL_NOW + " + ?, attempt_count = attempt_count + ?,"
                                + " claim_owner = NULL, claim_until = NULL WHERE operation_ref = ?",
                        delay, failure ? 1 : 0, ManagedSchemaKeys.identity(key(row)));
                jdbc.update("UPDATE ma_session_worktree SET failure_code = ? WHERE tenant_id = ? AND session_id = ?",
                        error, row.tenantId(), row.sessionId());
            }
        });
    }

    public void resumeStopped() {
        List<Row> candidates = jdbc.query(SELECT + " WHERE w.state = 'BLOCKED' AND w.failure_code = 'maintenance_stop_unverified'"
                + " AND w.worktree_id > ? ORDER BY w.worktree_id LIMIT 20", JdbcSessionWorktreeStore::row, resumeAfter);
        resumeAfter = candidates.isEmpty() ? "" : candidates.getLast().worktreeId();
        for (Row row : candidates) {
            transaction.executeWithoutResult(status -> {
                WorkspaceStorageKindGuard.lockDomain(jdbc, row.tenantId());
                Row current = find(jdbc, row.tenantId(), row.sessionId());
                if (current == null || !"BLOCKED".equals(current.state()) || !current.operationId().equals(row.operationId())
                        || current.generation() != row.generation()) {
                    return;
                }
                var binding = SessionWorktreeStore.storageBinding(row.plan());
                if (maintenanceHeld(row) || !WorkspaceMaintenanceRecovery.stopped(jdbc, binding, row.operationId(), row.generation())) {
                    return;
                }
                String state = row.operationId().equals(row.worktreeId()) ? "PREPARING" : "REMOVING";
                jdbc.update("UPDATE ma_operation SET state = ?, phase = ?, delivery_state = 'PENDING', available_at = 0,"
                        + " claim_owner = NULL, claim_until = NULL, failure_code = NULL WHERE operation_ref = ?",
                        state, state, ManagedSchemaKeys.identity(key(row)));
                jdbc.update("UPDATE ma_session_worktree SET state = ?, failure_code = NULL, revision = revision + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND state = 'BLOCKED'", state, row.tenantId(), row.sessionId());
            });
        }
    }

    public boolean maintenanceHeld(Row row) {
        return !jdbc.queryForList("SELECT 1 FROM ma_storage_owner WHERE physical_id = ? AND maintenance_id = ?"
                        + " AND holder_id IS NOT NULL", Integer.class,
                ManagedSchemaKeys.identity(JdbcWorkspaceExecutionStore.storageKey(jdbc, SessionWorktreeStore.storageBinding(row.plan()))),
                row.operationId()).isEmpty();
    }

    public Row cleanup(String tenant, String actor, String workspace, String id, String idempotencyKey) {
        if (idempotencyKey == null || idempotencyKey.isBlank() || idempotencyKey.length() > 512) {
            throw SessionWorktreeStore.error("invalid_idempotency_key");
        }
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant);
            Row row = get(tenant, actor, workspace, id, true);
            String operation = UUID.nameUUIDFromBytes((tenant + "\0" + actor + "\0" + id + "\0" + idempotencyKey)
                    .getBytes(StandardCharsets.UTF_8)).toString().replace("-", "");
            if (row.operationId().equals(operation) || "REMOVED".equals(row.state())) {
                return row;
            }
            if (!jdbc.queryForList("SELECT 1 FROM ma_operation WHERE operation_kind = 'SESSION_WORKTREE'"
                    + " AND tenant_id = ? AND operation_id = ?", Integer.class, tenant, operation).isEmpty()) {
                return row;
            }
            String blocker = cleanupBlocker(row);
            if (!List.of("READY", "FAILED").contains(row.state()) || blocker != null) {
                throw SessionWorktreeStore.error(blocker == null ? "worktree_not_ready" : blocker);
            }
            createOperation(tenant, row.sessionId(), row.plan(), operation, "REMOVING",
                    json(Map.of("worktreeId", id, "actor", actor, "idempotencyKey", idempotencyKey)));
            jdbc.update("UPDATE ma_session_worktree SET state = 'REMOVING', operation_id = ?, revision = revision + 1,"
                    + " failure_code = NULL WHERE tenant_id = ? AND worktree_id = ?", operation, tenant, id);
            return find(jdbc, tenant, row.sessionId());
        });
    }

    public String cleanupBlocker(Row row) {
        if (!registry.accessOf(row.tenantId(), row.actor(), row.workspaceId()).canCreate()) {
            return "worktree_forbidden";
        }
        var states = jdbc.queryForList("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, row.tenantId(), row.sessionId());
        if (states.size() != 1 || !List.of("CLOSED", "ARCHIVED", "DELETED").contains(states.getFirst())) {
            return "worktree_session_active";
        }
        if (!jdbc.queryForList("SELECT 1 FROM ma_runtime_session WHERE tenant_id = ? AND harness_session_id = ?"
                        + " AND (session_state <> 'RELEASED' OR execution_storage_id IS NOT NULL)", Integer.class,
                row.tenantId(), row.sessionId()).isEmpty()) {
            return "worktree_runtime_busy";
        }
        if (!jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND parent_session_id = ?"
                        + " AND workspace_kind = 'CHILD_GIT' AND child_state IN ('preparing','ready','merging','applying','applied','discarding','blocked')",
                Integer.class, row.tenantId(), row.sessionId()).isEmpty()) {
            return "worktree_children_busy";
        }
        if (!jdbc.queryForList("SELECT 1 FROM ma_operation WHERE tenant_id = ? AND session_id = ?"
                        + " AND operation_kind IN ('WORKSPACE_UPLOAD','CHILD_SESSION_START','CHILD_SESSION_CLOSE')"
                        + " AND completed_at IS NULL AND state NOT IN ('SUCCEEDED','FAILED','CANCELLED')",
                Integer.class, row.tenantId(), row.sessionId()).isEmpty()) {
            return "worktree_operations_busy";
        }
        return null;
    }

    private boolean lockClaim(Row row, String owner) {
        return !jdbc.queryForList("SELECT 1 FROM ma_operation WHERE operation_ref = ? AND claim_owner = ?"
                        + " AND claim_generation = ? AND claim_until > " + ManagedSchemaTime.SQL_NOW + " FOR UPDATE", Integer.class,
                ManagedSchemaKeys.identity(key(row)), owner, row.generation()).isEmpty();
    }

    private static long blockIdentity(JdbcTemplate jdbc, Row row, String code) {
        // The refused caller may roll back its own admission transaction.
        DataSource dataSource = Objects.requireNonNull(jdbc.getDataSource());
        TransactionTemplate update = BLOCK_TRANSACTIONS.computeIfAbsent(dataSource, ds -> {
            TransactionTemplate template = new TransactionTemplate(new DataSourceTransactionManager(ds));
            template.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
            return template;
        });
        return Objects.requireNonNull(update.execute(status -> {
            jdbc.update("UPDATE ma_session_worktree SET state = 'BLOCKED', failure_code = ?, revision = revision + 1"
                            + " WHERE tenant_id = ? AND session_id = ? AND state = 'READY'", code, row.tenantId(), row.sessionId());
            return jdbc.queryForObject("SELECT revision FROM ma_session_worktree WHERE tenant_id = ? AND session_id = ?",
                    Long.class, row.tenantId(), row.sessionId());
        }));
    }

    private void verifySshSource(String tenant, Plan plan, ResolvedBinding source) {
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT storage_kind, registration_json, fence_operation_id FROM ma_storage"
                        + " WHERE tenant_id = ? AND storage_id = ? FOR UPDATE",
                tenant, source.binding().getStorageId());
        if (rows.size() != 1 || !"SSH_LOCAL".equals(rows.getFirst().get("storage_kind"))
                || rows.getFirst().get("fence_operation_id") != null) {
            throw SessionWorktreeStore.error("worktree_source_changed");
        }
        try {
            JsonNode reg = JSON.readTree(Objects.toString(rows.getFirst().get("registration_json"), ""));
            JsonNode identity = reg.path("identity");
            String nodeId = reg.path("nodeId").asText("");
            String root = identity.path("root").asText("");
            String rootIdentity = identity.path("device").asText("") + ":"
                    + identity.path("inode").asText("") + ":"
                    + identity.path("birthTime").asText("");
            if (!nodeId.equals(plan.sshNodeId()) || !root.equals(plan.root())
                    || !rootIdentity.equals(plan.rootIdentity())) {
                throw SessionWorktreeStore.error("worktree_source_changed");
            }
        } catch (IOException error) {
            throw SessionWorktreeStore.error("worktree_source_changed");
        }
        worktreeFiles.requireRoot(plan);
    }

    private String storageIdentity(ContextBinding binding, LockMode lock) {
        String clause = JdbcLockClauses.clause(jdbc, lock);
        var alias = jdbc.queryForList("SELECT physical_id, registration_revision, mount_revision, fence_operation_id"
                        + " FROM ma_storage WHERE tenant_id = ? AND storage_id = ?" + clause,
                binding.getTenantId(), binding.getStorageId());
        if (alias.size() != 1 || alias.getFirst().get("physical_id") == null) {
            throw SessionWorktreeStore.error("worktree_source_changed");
        }
        var owner = jdbc.queryForList("SELECT mount_revision, mount_registration_id, mount_state, mount_operation_id"
                        + " FROM ma_storage_owner WHERE physical_id = ?" + clause,
                alias.getFirst().get("physical_id"));
        return DigestUtils.sha256Hex(json(List.of(alias, owner)));
    }

    private static String key(Row row) {
        return WorkspaceOperations.key(WorkspaceOperations.Kind.SESSION_WORKTREE, row.tenantId(), row.operationId());
    }

    private static Row row(ResultSet result, int index) throws SQLException {
        return readRow(result, "");
    }

    static Row readRow(ResultSet result, String prefix) throws SQLException {
        try {
            return new Row(result.getString(prefix + "tenant_id"), result.getString(prefix + "session_id"), result.getString(prefix + "workspace_id"),
                    result.getString(prefix + "worktree_id"), result.getString(prefix + "state"), JSON.readValue(result.getString(prefix + "plan_json"), Plan.class),
                    result.getString(prefix + "identity_json"), result.getString(prefix + "operation_id"), result.getString(prefix + "claim_owner"),
                    result.getLong(prefix + "claim_generation"), result.getObject(prefix + "claim_until") instanceof Number claim ? claim.longValue() : null, result.getString(prefix + "phase"),
                    result.getInt(prefix + "attempt_count"), result.getLong(prefix + "revision"), result.getString(prefix + "failure_code"), result.getString(prefix + "owner_actor_key"));
        } catch (IOException exception) {
            throw new IllegalStateException("Invalid Session worktree record", exception);
        }
    }

    private static String json(Object value) {
        try {
            return JSON.writeValueAsString(value);
        } catch (IOException exception) {
            throw new IllegalStateException("Invalid Session worktree identity", exception);
        }
    }

    private static ManagedAgentException notFound() {
        return new ManagedAgentException(404, "worktree_not_found", "Session worktree not found.");
    }
}
