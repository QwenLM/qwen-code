package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoveryGateway;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/** 首次启动失败且原实例已终止时的受控退役；保留 ACTIVE 会话，不迁移已使用过的运行时成员。 */
@Component
@ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
        name = "external-terminal-retirement-enabled", havingValue = "true")
public final class ExternalWorkspaceRetirementService {
    private static final WorkspaceOperations.Kind KIND = WorkspaceOperations.Kind.WORKSPACE_RETIREMENT;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final JdbcRuntimeBindingRepository bindings;
    private final ExternalStorageRegistrationStore storage;
    private final ManagedWorkspaceRegistry registry;
    private final ExternalWorkspaceRecoveryGateway broker;
    private final ObjectMapper json;

    public record Request(String tenantId, String ownerUserId, String workspaceId, long workspaceGeneration,
            String bindingId, long runtimeGeneration, long expectedVersion, String retirementId) {
        public Request {
            for (String value : List.of(tenantId, ownerUserId, workspaceId, bindingId, retirementId)) {
                BrokerValues.requireId(value, "retirement identity");
            }
            if (workspaceGeneration <= 0 || runtimeGeneration <= 0 || expectedVersion < 0) {
                throw new IllegalArgumentException("Invalid retirement generation");
            }
        }
    }
    public record Identity(String tenantId, String workspaceId, long workspaceGeneration, String bindingId,
            long runtimeGeneration, String providerId, String provisionRequestId, String handleIdentity) { }
    public record TerminationProof(Identity identity, String sandboxId, String state, Instant observedAt,
            String auditId, String evidenceSha256) { }
    public record UnallocatedProof(Identity identity, String state, Instant observedAt,
            String auditId, String evidenceSha256) { }
    @FunctionalInterface
    public interface CancellationVerifier {
        /**
         * 可信宿主须在原请求的分配互斥锁下先持久提交 REJECTED 墓碑再返回；必须在调用平台分配前检查该墓碑。
         * 首次成功、MAS 侧失败后的重试须重新观察同一墓碑与同一 auditId 并返回新的 observedAt（2 分钟内有效），
         * 而不是"已结清"终态；MAS 仅在版本、slot、存储等围栏全部通过时才释放原绑定。
         */
        UnallocatedProof cancel(Identity identity);
    }
    public record CancellationReceipt(String retirementId, Identity identity, String state,
            long fencedVersion, String proofDigest, String auditId) { }
    @FunctionalInterface
    public interface TerminationVerifier {
        /** 可信宿主须从原分配回执核对身份并重新 GET 同一实例；禁止采纳用户自报状态或创建/删除实例。 */
        TerminationProof verify(Identity identity);
    }
    public record Receipt(String retirementId, Identity identity, String state, long fencedVersion,
            String proofDigest, String sandboxId, String auditId, Instant observedAt, String evidenceSha256,
            boolean resumed) { }
    private record Plan(int version, Request request, Identity identity) { }

    public CancellationReceipt cancelUnallocated(Request request, CancellationVerifier verifier) {
        requireOwner(request);
        var prior = operations(request).find(KIND, request.retirementId(), false);
        if (prior != null) {
            return cancellationReceipt(request, prior);
        }
        RuntimeBindingRecord original = original(request);
        requireUnallocated(original);
        Identity identity = identity(request, original);
        // The host serializes cancellation with platform allocation and commits the tombstone before returning proof.
        UnallocatedProof proof = Objects.requireNonNull(verifier, "Trusted cancellation verifier").cancel(identity);
        verifyCancellation(identity, proof);
        return transaction.execute(status -> {
            lock(request);
            var operations = operations(request);
            var saved = operations.find(KIND, request.retirementId(), true);
            if (saved != null) {
                return cancellationReceipt(request, saved);
            }
            requireWorkspace(request, "ACTIVE");
            RuntimeBindingRecord current = jdbc.execute((ConnectionCallback<RuntimeBindingRecord>) connection ->
                    bindings.findByIdForUpdate(connection, original.getBindingId()));
            require(current != null && current.getVersion() == request.expectedVersion());
            requireOriginal(request, current);
            requireUnallocated(current);
            require(identity.equals(identity(request, current)));
            verifyCancellation(identity, proof);
            RuntimeBindingRecord released;
            try {
                released = jdbc.execute((ConnectionCallback<RuntimeBindingRecord>) connection ->
                        bindings.cancelUnallocatedExternal(connection, current));
            } catch (IllegalStateException unavailable) {
                throw blocked();
            }
            operations.create(KIND, request.retirementId(), WorkspaceOperations.values(
                    "state", "RELEASED", "binding_id", current.getBindingId(),
                    "runtime_generation", current.getGeneration(), "storage_id", current.getRequest().getStorageId(),
                    "request_json", encode(new Plan(2, request, identity)), "proof_json", encode(proof),
                    "proof_digest", cancellationDigest(request, proof), "fenced_version", released.getVersion(), "resumed", true));
            return cancellationReceipt(request, operations.find(KIND, request.retirementId(), false));
        });
    }

    private static void requireUnallocated(RuntimeBindingRecord binding) {
        require((binding.getState() == RuntimeBindingRecord.State.PROVISIONING
                || binding.getState() == RuntimeBindingRecord.State.RECOVERY_BLOCKED)
                && binding.getLease() == null && binding.getAttestationGeneration() == 0
                && !binding.hasLiveOperationAt(Instant.now()));
    }

    private static void verifyCancellation(Identity identity, UnallocatedProof proof) {
        Instant now = Instant.now();
        require(proof != null && identity.equals(proof.identity())
                && "NEVER_ALLOCATED_AND_CANCELLED".equals(proof.state())
                && proof.observedAt() != null && !proof.observedAt().isAfter(now.plusSeconds(5))
                && Duration.between(proof.observedAt(), now).compareTo(Duration.ofMinutes(2)) <= 0
                && proof.auditId() != null && proof.auditId().matches("cancel-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
                && proof.evidenceSha256() != null && proof.evidenceSha256().matches("[0-9a-f]{64}"));
    }

    private CancellationReceipt cancellationReceipt(Request request, Map<String, Object> saved) {
        Plan plan = decode((String) saved.get("request_json"), Plan.class);
        UnallocatedProof proof = cancellationProof(request, saved, plan);
        return new CancellationReceipt(request.retirementId(), proof.identity(), "RELEASED",
                ((Number) saved.get("fenced_version")).longValue(), (String) saved.get("proof_digest"), proof.auditId());
    }

    private UnallocatedProof cancellationProof(Request request, Map<String, Object> saved, Plan plan) {
        UnallocatedProof proof = decode((String) saved.get("proof_json"), UnallocatedProof.class);
        require(plan != null && plan.identity() != null && proof != null
                && plan.version() == 2 && request.equals(plan.request()) && "RELEASED".equals(saved.get("state"))
                && plan.identity().equals(proof.identity()) && "NEVER_ALLOCATED_AND_CANCELLED".equals(proof.state())
                && proof.auditId() != null && proof.observedAt() != null && proof.evidenceSha256() != null
                && cancellationDigest(request, proof).equals(saved.get("proof_digest")));
        return proof;
    }

    private static String cancellationDigest(Request request, UnallocatedProof proof) {
        Identity id = proof.identity();
        return WorkspaceOperations.hash("external-unallocated-cancellation/1", request.retirementId(), request.ownerUserId(),
                id.tenantId(), id.workspaceId(), Long.toString(id.workspaceGeneration()), id.bindingId(),
                Long.toString(id.runtimeGeneration()), id.providerId(), id.provisionRequestId(), id.handleIdentity(),
                proof.state(), proof.observedAt().toString(), proof.auditId(), proof.evidenceSha256());
    }

    public ExternalWorkspaceRetirementService(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            RuntimeBindingRepository bindings, ExternalStorageRegistrationStore storage,
            ManagedWorkspaceRegistry registry,
            ExternalWorkspaceRecoveryGateway broker,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        if (!(bindings instanceof JdbcRuntimeBindingRepository original) || !original.usesDataSource(jdbc.getDataSource())) {
            throw new IllegalArgumentException("Original native JDBC repositories are required");
        }
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.transaction.setTimeout(10);
        this.bindings = original;
        this.storage = storage;
        this.registry = registry;
        this.broker = broker;
        this.json = json;
    }

    public Receipt inspect(Request request) {
        requireOwner(request);
        var saved = operations(request).find(KIND, request.retirementId(), false);
        return saved == null ? null : receipt(request, saved);
    }

    public Receipt retire(Request request, TerminationVerifier verifier) {
        requireOwner(request);
        var prior = operations(request).find(KIND, request.retirementId(), false);
        if (prior != null) {
            return terminalReceipt(request, prior);
        }
        RuntimeBindingRecord original = original(request);
        Identity identity = identity(request, original);
        TerminationProof proof = Objects.requireNonNull(verifier, "Trusted termination verifier").verify(identity);
        verifyProof(identity, proof);
        return transaction.execute(status -> {
            lock(request);
            var operations = operations(request);
            var saved = operations.find(KIND, request.retirementId(), true);
            if (saved != null) {
                return terminalReceipt(request, saved);
            }
            requireWorkspace(request, "ACTIVE");
            RuntimeBindingRecord current;
            try {
                current = jdbc.execute((ConnectionCallback<RuntimeBindingRecord>) connection ->
                        bindings.lockActiveForRetirement(connection, original));
            } catch (IllegalStateException unavailable) {
                // A concurrent re-provision between the pre-transaction read
                // and the lock refuses retirement like any other missing
                // evidence, not as an unmapped 500.
                throw blocked();
            }
            require(current.getVersion() == request.expectedVersion());
            var registered = requireOriginal(request, current);
            require(identity.equals(identity(request, current)));
            verifyProof(identity, proof);
            // placement、Workspace、Session/head 和 binding 的原生锁覆盖整个检查与提交，不留新准入空窗。
            requireIdle(request, registered, ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST.equals(
                    current.getRequest().getScope().getCapabilityDigest()));
            // The live provision/recovery lease on the binding itself is the
            // one refusal requireIdle does not cover; it must answer 409 like
            // the others, not surface as the repository's IllegalStateException.
            require(!current.hasLiveOperationAt(databaseNow()));
            require(jdbc.update("UPDATE ma_workspace SET state = 'DRAINING' WHERE tenant_id = ? AND workspace_id = ?"
                    + " AND workspace_generation = ? AND state = 'ACTIVE'", request.tenantId(), request.workspaceId(),
                    request.workspaceGeneration()) == 1);
            RuntimeBindingRecord released;
            try {
                released = jdbc.execute((ConnectionCallback<RuntimeBindingRecord>) connection ->
                        bindings.retireUnacquiredExternal(connection, current));
            } catch (IllegalStateException unavailable) {
                throw blocked();
            }
            String digest = proofDigest(request, proof);
            operations.create(KIND, request.retirementId(), WorkspaceOperations.values(
                    "state", "RELEASED", "binding_id", current.getBindingId(),
                    "runtime_generation", current.getGeneration(), "storage_id", current.getRequest().getStorageId(),
                    "request_json", encode(new Plan(1, request, identity)), "proof_json", encode(proof),
                    "proof_digest", digest, "fenced_version", released.getVersion(), "resumed", false));
            return terminalReceipt(request, operations.find(KIND, request.retirementId(), false));
        });
    }

    /** 宿主原 receipt 的 RETIRED CAS 成功后才调用；不重放旧 turn，也不创建下一代 Worker。 */
    public Receipt resume(Request request, String proofDigest) {
        return transaction.execute(status -> {
            lock(request);
            var operations = operations(request);
            var saved = operations.find(KIND, request.retirementId(), true);
            require(saved != null);
            Receipt receipt = receipt(request, saved);
            require(receipt.proofDigest().equals(proofDigest));
            if (receipt.resumed()) {
                return receipt;
            }
            requireWorkspace(request, "DRAINING");
            RuntimeBindingRecord original = bindings.findById(request.bindingId());
            require(original != null && original.getState() == RuntimeBindingRecord.State.RELEASED
                    && original.getGeneration() == request.runtimeGeneration()
                    && original.getVersion() == receipt.fencedVersion());
            // A successor generation admitted after the retirement commit does
            // not block resume: the original binding is pinned to the fenced
            // version above, and this decision is about the workspace state
            // only, not about which generation currently serves it.
            require(jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE' WHERE tenant_id = ? AND workspace_id = ?"
                    + " AND workspace_generation = ? AND state = 'DRAINING'", request.tenantId(), request.workspaceId(),
                    request.workspaceGeneration()) == 1);
            operations.update(KIND, request.retirementId(), WorkspaceOperations.values("resumed", true));
            return receipt(request, operations.find(KIND, request.retirementId(), false));
        });
    }

    private void lock(Request request) {
        WorkspaceMigrationAdmission.lockTenant(jdbc, request.tenantId(), 10);
        ToolPublicationRetentionStore.lockTenant(jdbc, request.tenantId(), 10);
        require(jdbc.queryForList("SELECT role FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ?"
                + " AND actor_id = ?" + JdbcLockClauses.share(jdbc), String.class, request.tenantId(),
                request.workspaceId(), request.ownerUserId())
                .equals(List.of("OWNER")));
    }

    private void requireOwner(Request request) {
        require(registry.accessOf(request.tenantId(), request.ownerUserId(), request.workspaceId())
                == com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess.OWNER);
    }

    private void requireWorkspace(Request request, String state) {
        require(jdbc.queryForList("SELECT state FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ?"
                + " AND workspace_generation = ? AND storage_id = ? FOR UPDATE", String.class,
                request.tenantId(), request.workspaceId(), request.workspaceGeneration(), request.workspaceId())
                .equals(List.of(state)));
    }

    private RuntimeBindingRecord original(Request request) {
        RuntimeBindingRecord binding = bindings.findById(request.bindingId());
        requireOriginal(request, binding);
        require(binding.getVersion() == request.expectedVersion());
        return binding;
    }

    private ExternalStorageRegistry.RegisteredExternalStorage requireOriginal(
            Request request, RuntimeBindingRecord binding) {
        require(binding != null
                && WorkspaceExecutionProfile.isExternalWorkspaceRetirementRequest(
                        binding.getRequest()));
        var scope = binding.getRequest().getScope();
        require("workspace".equals(scope.getIsolationClass()) && request.tenantId().equals(scope.getTenantId())
                && request.workspaceId().equals(scope.getWorkspaceId())
                && Long.toString(request.workspaceGeneration()).equals(scope.getWorkspaceGeneration())
                && request.runtimeGeneration() == binding.getGeneration() && !binding.isDrainRequested()
                && (binding.getState() == RuntimeBindingRecord.State.PROVISIONING
                        || binding.getState() == RuntimeBindingRecord.State.RECOVERY_BLOCKED
                        || binding.getState() == RuntimeBindingRecord.State.READY
                        || binding.getState() == RuntimeBindingRecord.State.LOST));
        broker.validateExternalTerminalOriginal(binding);
        var registered = storage.find(request.tenantId(), request.workspaceId()).orElseThrow(ExternalWorkspaceRetirementService::blocked);
        require(registered.ephemeral() && request.tenantId().equals(registered.ephemeralTenantId()));
        return registered;
    }

    private Identity identity(Request request, RuntimeBindingRecord binding) {
        return new Identity(request.tenantId(), request.workspaceId(), request.workspaceGeneration(),
                request.bindingId(), request.runtimeGeneration(), (String) binding.getResourceHandle().getValue().get("providerId"),
                binding.getProvisionSeed().getProvisionRequestId(), (String) binding.getResourceHandle().getValue().get("identity"));
    }

    private void requireIdle(Request request, ExternalStorageRegistry.RegisteredExternalStorage registered,
            boolean historicalExtensionWorker) {
        String shareLock = JdbcLockClauses.share(jdbc);
        requireNoOtherBinding(request, request.bindingId());
        var members = jdbc.query("SELECT session_id, session_kind, status, tool_profile, workspace_generation,"
                + " workspace_storage_id FROM ma_session WHERE tenant_id = ? AND workspace_id = ? ORDER BY session_id"
                + shareLock,
                (row, index) -> com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.read(row),
                request.tenantId(), request.workspaceId());
        for (var member : members) {
            String profile = (String) member.get("tool_profile");
            require("PUBLIC".equals(member.get("session_kind"))
                    && List.of("ACTIVE", "CLOSED", "ARCHIVED", "DELETED").contains(member.get("status"))
                    && (List.of("none", WorkspaceToolProfiles.FILES, WorkspaceToolProfiles.EXTERNAL_FILES,
                            WorkspaceToolProfiles.EXTERNAL_SHELL).contains(profile)
                        || historicalExtensionWorker && WorkspaceToolProfiles.isPublicShell(profile))
                    && member.get("workspace_generation") instanceof Number generation
                    && generation.longValue() == request.workspaceGeneration()
                    && request.workspaceId().equals(member.get("workspace_storage_id")));
            String session = (String) member.get("session_id");
            var heads = WorkspaceOperations.rows(jdbc, "SELECT phase, operation_id, recovery_status, state FROM ma_session_head"
                    + " WHERE tenant_id = ? AND session_id = ?" + shareLock, request.tenantId(), session);
            for (var head : heads) {
                // Settled heads keep their drain/lifecycle phase: close writes
                // DRAINING and lifecycle writes LIFECYCLE_ONLY, and neither is
                // ever reset to OPEN. A head naming an operation is unfinished
                // only while that operation is nonterminal, which the
                // operation fence below proves for the whole Session.
                require(List.of("OPEN", "DRAINING", "LIFECYCLE_ONLY").contains(head.get("phase"))
                        && (head.get("recovery_status") == null || "READY".equals(head.get("recovery_status")))
                        && (head.get("state") == null || List.of("ACTIVE", "SEALED", "DELETED").contains(head.get("state"))));
            }
            try {
                JdbcWorkspaceLifecycleStore.requireIdleJournalForRetirement(jdbc, json, request.tenantId(), session);
            } catch (ManagedAgentException busy) {
                // An unsettled journal or an active Turn is idle evidence the
                // documented retirement refusal must answer, not a pass-through
                // of the journal store's own code.
                throw blocked();
            }
            empty("SELECT turn_id FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                    + " AND status NOT IN ('COMPLETED','FAILED','CANCELLED') LIMIT 1" + shareLock, request.tenantId(), session);
            // A decided approval is a recorded decision: any continuation it
            // names can only run behind a nonterminal Turn or operation, and
            // both fences below already refuse those. Only an undecided
            // (requested) approval is unfinished work.
            empty("SELECT record_id FROM ma_session_record WHERE tenant_id = ? AND session_id = ? AND record_kind = 'ACTION'"
                    + " AND (state IS NULL OR state NOT IN ('decided','expired','cancelled')) LIMIT 1" + shareLock, request.tenantId(), session);
            // FAILED/CANCELLED operations deliberately retain BLOCKED delivery so
            // the relay never redispatches them. That delivery marker does not make
            // a terminal operation an unfinished effect; only nonterminal states
            // fence retirement of the lost Worker. The terminal set covers every
            // permanent outcome a session-scoped operation can reach: SUPERSEDED
            // (a rename supersedes its parked predecessors), READY
            // (TOOL_RESULT_PROJECTION / SESSION_WORKTREE success), SUCCEEDED
            // (CAPTURE_GC / SESSION_RESOURCE_GC), RETURNED (OBJECT_PUT), SUPPRESSED
            // (projection suppressed by session deletion) and REMOVED (worktree
            // cleanup). Unknown states stay fencing: a new nonterminal state must
            // block retirement, never silently pass it. Terminality is a property
            // of the operation kind, so the child relay's settled outcome tokens —
            // lowercase done/orphaned/unknown written by
            // JdbcChildResultRelayStore.classify — are exempted only for its own
            // kinds; its live states (creating, binding, watching, delivering,
            // close_debt) keep fencing.
            // CHANNEL_INGRESS also uses its own terminal outcome, admitted.
            empty("SELECT operation_id FROM ma_operation WHERE tenant_id = ? AND session_id = ?"
                    + " AND state NOT IN ('COMPLETED','FAILED','CANCELLED','SUPERSEDED',"
                    + "'READY','SUCCEEDED','RETURNED','SUPPRESSED','REMOVED')"
                    + " AND NOT (operation_kind IN ('CHILD_SESSION_START','CHILD_SESSION_CLOSE')"
                    + " AND state IN ('done','orphaned','unknown'))"
                    + " AND NOT (operation_kind = 'CHANNEL_INGRESS' AND state = 'admitted') LIMIT 1" + shareLock,
                    request.tenantId(), session);
        }
        // 孤立 head 不能当作没有成员；常规 Hosted 写入在同一 placement guard 后串行提交。
        empty("SELECT h.session_id FROM ma_session_head h LEFT JOIN ma_session s ON s.tenant_id = h.tenant_id"
                + " AND s.session_id = h.session_id AND s.workspace_id = h.workspace_id WHERE h.tenant_id = ?"
                + " AND h.workspace_id = ? AND s.session_id IS NULL LIMIT 1" + shareLock, request.tenantId(), request.workspaceId());
        empty("SELECT r.binding_id FROM ma_runtime_session r JOIN ma_runtime_binding b ON b.binding_id = r.binding_id"
                + " WHERE b.tenant_id = ? AND b.workspace_id = ? AND r.session_state NOT IN ('RELEASED', 'FAILED')"
                + " LIMIT 1" + shareLock, request.tenantId(), request.workspaceId());
        empty("SELECT r.binding_id FROM ma_tool_execution r JOIN ma_runtime_binding b ON b.binding_id = r.binding_id"
                + " WHERE b.tenant_id = ? AND b.workspace_id = ? AND r.execution_state NOT IN ('SETTLED', 'ABANDONED')"
                + " LIMIT 1" + shareLock, request.tenantId(), request.workspaceId());
        var owners = WorkspaceOperations.rows(jdbc, "SELECT holder_id, binding_id, runtime_generation, runtime_session_id,"
                + " maintenance_id, maintenance_generation FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.identity(registered.ownerKey()));
        require(owners.size() == 1);
        var owner = owners.getFirst();
        boolean emptyOwner = owner.get("holder_id") == null && owner.get("binding_id") == null
                && owner.get("runtime_generation") == null && owner.get("runtime_session_id") == null;
        boolean exactOwner = owner.get("holder_id") != null
                && request.bindingId().equals(owner.get("binding_id"))
                && owner.get("runtime_generation") instanceof Number generation
                && generation.longValue() == request.runtimeGeneration();
        require(owner.get("maintenance_id") == null && owner.get("maintenance_generation") == null
                && (emptyOwner || exactOwner));
    }

    private void requireNoOtherBinding(Request request, String allowed) {
        var active = jdbc.queryForList("SELECT binding_id FROM ma_runtime_binding WHERE tenant_id = ? AND workspace_id = ?"
                + " AND binding_state <> 'RELEASED'" + JdbcLockClauses.share(jdbc),
                String.class, request.tenantId(), request.workspaceId());
        require(active.stream().allMatch(id -> id.equals(allowed)));
    }
    // The full JDBC row mapping is unnecessary here; the operation columns are
    // exactly what the fenced binding row carries.
    private Instant databaseNow() {
        return jdbc.queryForObject(
                "SELECT UNIX_TIMESTAMP(), EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6))",
                (row, index) -> Instant.ofEpochSecond(row.getLong(1),
                        row.getLong(2) * 1000).truncatedTo(ChronoUnit.MICROS));
    }
    private void empty(String sql, Object... parameters) { require(WorkspaceOperations.rows(jdbc, sql, parameters).isEmpty()); }
    private WorkspaceOperations operations(Request request) { return new WorkspaceOperations(jdbc, request.tenantId()); }
    private void verifyProof(Identity identity, TerminationProof proof) {
        require(proof != null && identity.equals(proof.identity()) && "Terminated".equals(proof.state())
                && proof.observedAt() != null && !proof.observedAt().isAfter(Instant.now().plusSeconds(5))
                && Duration.between(proof.observedAt(), Instant.now()).compareTo(Duration.ofMinutes(2)) <= 0
                && proof.sandboxId() != null && proof.sandboxId().matches("[A-Za-z0-9._-]{1,128}")
                && proof.auditId() != null && proof.auditId().matches("[A-Za-z0-9._-]{1,128}")
                && proof.evidenceSha256() != null && proof.evidenceSha256().matches("[0-9a-f]{64}"));
    }
    private Receipt receipt(Request request, Map<String, Object> saved) {
        Plan plan = decode((String) saved.get("request_json"), Plan.class);
        require(plan != null);
        if (plan.version() == 2) {
            UnallocatedProof proof = cancellationProof(request, saved, plan);
            // A cancellation receipt must never resume a later, unrelated drain.
            return new Receipt(request.retirementId(), proof.identity(), "RELEASED",
                    ((Number) saved.get("fenced_version")).longValue(), (String) saved.get("proof_digest"),
                    null, proof.auditId(), proof.observedAt(), proof.evidenceSha256(), true);
        }
        return terminalReceipt(request, saved, plan);
    }

    private Receipt terminalReceipt(Request request, Map<String, Object> saved) {
        return terminalReceipt(request, saved, decode((String) saved.get("request_json"), Plan.class));
    }

    private Receipt terminalReceipt(Request request, Map<String, Object> saved, Plan plan) {
        require(plan != null && plan.version() == 1 && request.equals(plan.request())
                && "RELEASED".equals(saved.get("state")) && plan.identity() != null);
        TerminationProof proof = decode((String) saved.get("proof_json"), TerminationProof.class);
        require(proof != null && plan.identity().equals(proof.identity()) && "Terminated".equals(proof.state())
                && proofDigest(request, proof).equals(saved.get("proof_digest")));
        return new Receipt(request.retirementId(), plan.identity(), "RELEASED", ((Number) saved.get("fenced_version")).longValue(),
                (String) saved.get("proof_digest"), proof.sandboxId(), proof.auditId(), proof.observedAt(), proof.evidenceSha256(),
                Boolean.TRUE.equals(saved.get("resumed")));
    }
    private static String proofDigest(Request request, TerminationProof proof) {
        Identity id = proof.identity();
        return WorkspaceOperations.hash("external-unacquired-retirement/1", request.retirementId(), request.ownerUserId(),
                id.tenantId(), id.workspaceId(), Long.toString(id.workspaceGeneration()), id.bindingId(),
                Long.toString(id.runtimeGeneration()), id.providerId(), id.provisionRequestId(), id.handleIdentity(),
                proof.sandboxId(), proof.state(), proof.observedAt().toString(), proof.auditId(), proof.evidenceSha256());
    }
    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (java.io.IOException error) {
            throw new IllegalStateException("Retirement evidence cannot be encoded", error);
        }
    }
    private <T> T decode(String value, Class<T> type) {
        try {
            return json.readValue(value, type);
        } catch (java.io.IOException | IllegalArgumentException error) {
            throw blocked();
        }
    }
    private static void require(boolean value) {
        if (!value) {
            throw blocked();
        }
    }
    private static RuntimeBrokerException blocked() {
        return new RuntimeBrokerException(409, "external_workspace_retirement_blocked",
                "Original Workspace termination or complete idle evidence is unavailable", false);
    }
}
