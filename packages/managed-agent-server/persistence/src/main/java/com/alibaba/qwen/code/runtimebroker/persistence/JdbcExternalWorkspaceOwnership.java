package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceAttachmentAuthorizer;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeAdmission;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.JdbcLockClauses;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry.RegisteredExternalStorage;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.jdbc.core.JdbcTemplate;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;

/** EXTERNAL physical ownership under the caller's transaction; never contacts a worker. */
public final class JdbcExternalWorkspaceOwnership {
    private JdbcExternalWorkspaceOwnership() {
    }

    public record Owner(RegisteredExternalStorage registration, String holder,
            String bindingId, Long generation, String sessionId, boolean fenced) {
        public Owner(RegisteredExternalStorage registration, String holder,
                String bindingId, Long generation, String sessionId) {
            this(registration, holder, bindingId, generation, sessionId, false);
        }

        boolean empty() {
            return holder == null && bindingId == null && generation == null && sessionId == null;
        }

        boolean matches(RuntimeBindingRecord binding, RuntimeSessionRecord session) {
            return holderKey(binding, session).equals(holder) && binding.getBindingId().equals(bindingId)
                    && Long.valueOf(binding.getGeneration()).equals(generation)
                    && (HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                            ? sessionId == null
                            : session.getRuntimeSessionId().equals(sessionId));
        }
    }

    public static Owner lockOwner(Connection connection, RuntimeBindingRecord binding) throws SQLException {
        if (connection.getAutoCommit() || !isExternalWorkspaceRequest(binding.getRequest())) {
            throw unavailable();
        }
        var request = binding.getRequest();
        String tenant = request.getScope().getTenantId();
        String storage = request.getStorageId();
        JdbcRuntimeBindingRepository.lockPlacementDomain(connection, tenant);
        RegisteredExternalStorage registration;
        boolean fenced;
        try (var statement = connection.prepareStatement(
                "SELECT " + ManagedSchemaProjection.STORAGE.columns()
                        + " FROM ma_storage WHERE tenant_id = ? AND storage_id = ?"
                + JdbcLockClauses.share(connection))) {
            JdbcRepositorySupport.setIdentity(statement, 1, tenant);
            JdbcRepositorySupport.setIdentity(statement, 2, storage);
            try (var row = statement.executeQuery()) {
                if (!row.next() || !tenant.equals(row.getString("tenant_id")) || !storage.equals(row.getString("storage_id"))
                        || !Set.of("EXTERNAL", "EPHEMERAL")
                                .contains(row.getString("storage_kind"))
                        || !"REGISTERED".equals(row.getString("registration_state"))) {
                    throw unavailable();
                }
                fenced = row.getString("fence_operation_id") != null;
                String encoded = row.getString("registration_json");
                try {
                    registration = ExternalStorageRegistry.decodeRegistration(encoded);
                } catch (RuntimeException invalid) {
                    throw unavailable();
                }
                if (!registration.storageKind().equals(
                                row.getString("storage_kind"))
                        || registration.ephemeral()
                                && !tenant.equals(
                                        registration.ephemeralTenantId())
                        || !storage.equals(registration.tenantWorkspaceId())
                        || !registration.ownerKey().equals(ManagedSchemaRows.identity(row, "physical_id"))
                        || registration.registrationRevision() != row.getLong("registration_revision")) {
                    throw unavailable();
                }
            }
        }
        requireBoot(binding, registration);
        try (var statement = connection.prepareStatement(
                "SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns()
                        + " FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(statement, 1, registration.ownerKey());
            try (var row = statement.executeQuery()) {
                if (!row.next() || !registration.ownerKey().equals(ManagedSchemaRows.identity(row, "physical_id"))
                        || !registration.storageKind().equals(
                                row.getString("storage_kind"))
                        || !tenant.equals(row.getString("tenant_id")) || !storage.equals(row.getString("storage_id"))
                        || !registration.mountRoot().equals(row.getString("mount_root"))
                        || registration.registrationRevision() != row.getLong("mount_revision")
                        || !"UNVERIFIED".equals(row.getString("mount_state"))
                        || row.getObject("maintenance_id") != null || row.getObject("maintenance_generation") != null) {
                    throw unavailable();
                }
                Long generation = row.getObject("runtime_generation") == null ? null : row.getLong("runtime_generation");
                Owner owner = new Owner(registration, ManagedSchemaRows.identity(row, "holder_id"), row.getString("binding_id"),
                        generation, row.getString("runtime_session_id"), fenced);
                if (!owner.empty() && (owner.holder() == null || owner.bindingId() == null
                        || owner.generation() == null
                        || owner.sessionId() == null
                                && !HarnessOwnership.sharesRuntimeSessions(
                                        binding.getRequest()))) {
                    throw unavailable();
                }
                return owner;
            }
        }
    }

    private static void requireBoot(RuntimeBindingRecord binding, RegisteredExternalStorage registration) {
        var seed = binding.getProvisionSeed();
        var handle = binding.getResourceHandle();
        int expectedHandleVersion = WorkspaceExecutionProfile.isExternalShellRequest(binding.getRequest())
                ? WorkspaceExecutionProfile.EXTERNAL_SHELL_HANDLE_VERSION : 1;
        if (seed == null || binding.getLease() == null || !seed.matches(binding.getLease()) || handle == null
                || handle.getVersion() != expectedHandleVersion || !RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(handle.getKind())
                || binding.getAttestationGeneration() <= 0
                || !registration.mountRoot().equals(binding.getRequest().getScope().getCanonicalCwd())) {
            throw unavailable();
        }
        Map<String, Object> extensions = null;
        if (ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
                .equals(binding.getRequest().getScope().getCapabilityDigest())) {
            if (!(handle.getValue().get("managedExtensions") instanceof Map<?, ?> config)
                    || !(config.get("cacheDirectory") instanceof String directory)) {
                throw unavailable();
            }
            extensions = ManagedExtensionExecutionProfile.configuration(
                    binding.getRequest().getScope().getCapabilityDigest(), directory, null);
            if (!extensions.equals(config)) {
                throw unavailable();
            }
        }
        var boot = new TreeMap<String, Object>(ManagedContextProtocol.boot(binding.getRequest(), seed, extensions).toWire());
        boot.remove("token");
        // Match the provisioner's canonical ordering for the nested execution contract.
        if (extensions != null) {
            boot.put("managedExtensions", new TreeMap<>(extensions));
        }
        boot.put("storage", new TreeMap<>(registration.bootStorage(seed)));
        Map<String, Object> identityFields = new TreeMap<>();
        identityFields.put("version", 1);
        identityFields.put("providerId", registration.providerId());
        identityFields.put(
                "isolationKey", binding.getRequest().getIsolationKey());
        identityFields.put("boot", boot);
        String identity = DigestUtils.sha256Hex(
                JsonCodec.encode(identityFields));
        Map<String, Object> expected = new TreeMap<>(Map.of("providerId", registration.providerId(),
                "provisionRequestId", seed.getProvisionRequestId(), "identity", identity,
                "provider", Map.of("requestId", seed.getProvisionRequestId())));
        if (extensions != null) {
            expected.put("managedExtensions", extensions);
        }
        if (!handle.getValue().equals(expected)) {
            throw unavailable();
        }
    }

    /**
     * A caller that can retry must not be told its record is unrecoverably stale
     * merely because another owner took the claim meanwhile: the same release
     * against the current claim can settle. Only the claim is compared here;
     * every other identity check stays with {@link #requireCurrent}.
     */
    public static void requireUnchangedClaimOrRetry(Connection connection, JdbcRuntimeBindingRepository repository,
            RuntimeBindingRecord original) throws SQLException {
        var current = repository.findByIdForUpdate(connection, original.getBindingId());
        if (current != null && (!Objects.equals(current.getOperationOwner(), original.getOperationOwner())
                || current.getOperationGeneration() != original.getOperationGeneration())
                && original.getState() == RuntimeBindingRecord.State.DRAINING
                && original.isDrainRequested()) {
            throw new RuntimeBrokerException(503, "runtime_close_claim_pending",
                    "Original stopped Session release was fenced", true);
        }
    }

    public static RuntimeBindingRecord requireCurrent(Connection connection, JdbcRuntimeBindingRepository repository,
            RuntimeBindingRecord original, boolean acquiring) throws SQLException {
        var current = repository.findByIdForUpdate(connection, original.getBindingId());
        if (current == null || !current.sameIdentity(original)
                || !Objects.equals(current.getProvisionSeed(), original.getProvisionSeed())
                || !Objects.equals(current.getResourceHandle(), original.getResourceHandle())
                || !current.hasSameLease(original.getLease())
                || current.getState() != original.getState() || current.isDrainRequested() != original.isDrainRequested()
                // Only a drain acts under the claim. Before one, another Broker may take the claim and attest
                // the same Worker again between the caller's read and this lock (#22358).
                || current.isDrainRequested() && !sameLiveClaim(connection, current, original)
                || acquiring && (current.getState() != RuntimeBindingRecord.State.READY || current.isDrainRequested())
                || !acquiring && current.getState() != RuntimeBindingRecord.State.READY
                        && current.getState() != RuntimeBindingRecord.State.DRAINING
                        && (current.getState() != RuntimeBindingRecord.State.LOST
                                || !current.isDrainRequested() || current.getOperationOwner() == null)) {
            throw unavailable();
        }
        return current;
    }

    private static boolean sameLiveClaim(Connection connection, RuntimeBindingRecord current,
            RuntimeBindingRecord original) throws SQLException {
        return current.getAttestationGeneration() == original.getAttestationGeneration()
                && Objects.equals(current.getOperationOwner(), original.getOperationOwner())
                && current.getOperationGeneration() == original.getOperationGeneration()
                && (current.getOperationOwner() == null
                        || current.hasLiveOperationAt(JdbcRepositorySupport.databaseNowPrecise(connection)));
    }

    public static ContextBinding savedContext(Connection connection,
            RuntimeBindingRecord binding, String harness, boolean acquiring)
            throws SQLException {
        return savedContext(connection, binding, harness, acquiring, false);
    }

    public static ContextBinding savedContext(Connection connection,
            RuntimeBindingRecord binding, String harness, boolean acquiring,
            boolean allowDeletedSharedRetirement)
            throws SQLException {
        var scope = binding.getRequest().getScope();
        if (harness == null) {
            throw unavailable();
        }
        if (acquiring) {
            requireExecutionGrant(connection, binding, harness);
        }
        // Only active storage-fenced retirement of a shared external binding may
        // acknowledge or clear retired history for an already-deleted Session.
        boolean deletedAllowed = allowDeletedSharedRetirement
                && isSharedStorageRetirement(connection, binding, acquiring);
        ContextBinding saved;
        boolean deleted;
        try (var statement = connection.prepareStatement(
                "SELECT " + ManagedSchemaProjection.SESSION.columns()
                        + " FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                + JdbcLockClauses.share(connection))) {
            JdbcRepositorySupport.setIdentity(statement, 1, scope.getTenantId());
            JdbcRepositorySupport.setIdentity(statement, 2, harness);
            try (var row = statement.executeQuery()) {
                if (!row.next()) {
                    throw unavailable();
                }
                Object deletedAt = row.getObject("deleted_at");
                if (!scope.getTenantId().equals(row.getString("tenant_id"))
                        || !harness.equals(row.getString("session_id"))
                        || !admitsDeletedState(row.getString("status"), deletedAt, row.getObject("retired_at"),
                                row.getObject("harness_boot_id"), row.getObject("harness_event_epoch"), deletedAllowed)
                        || !WorkspaceToolProfiles.hasAgentIdentity(row.getString("agent_id"), row.getString("agent_definition_digest"))
                        || !(WorkspaceToolProfiles.isExternal(row.getString("tool_profile"))
                                || WorkspaceToolProfiles.isPublicShell(row.getString("tool_profile"))
                                        && ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST.equals(scope.getCapabilityDigest()))
                        || !WorkspaceExecutionProfile.CONFIG_REF.equals(row.getString("workspace_config_ref"))
                        || !WorkspaceExecutionProfile.POLICY_REF.equals(row.getString("workspace_policy_ref"))
                        || !WorkspaceExecutionProfile.CONTEXT_CONFIG_REF.equals(row.getString("context_config_ref"))
                        || !scope.getWorkspaceId().equals(row.getString("workspace_id"))
                        || !scope.getWorkspaceGeneration().equals(Long.toString(row.getLong("workspace_generation")))
                        || !binding.getRequest().getStorageId().equals(row.getString("workspace_storage_id"))
                        || acquiring && !"ACTIVE".equals(row.getString("status"))) {
                    throw unavailable();
                }
                deleted = deletedAt != null;
                saved = new ContextBinding(scope.getTenantId(), scope.getWorkspaceId(), row.getLong("workspace_generation"),
                        row.getString("workspace_storage_id"), row.getString("cwd_relative"),
                        row.getString("context_config_ref"), row.getLong("context_revision"));
                String parentSessionId = row.getString("parent_session_id");
                if (parentSessionId != null && (!isExternalWorkspaceRequest(binding.getRequest())
                        || !HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                        || !ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
                                .equals(scope.getCapabilityDigest())
                        || !parentSessionId.equals(row.getString("root_session_id"))
                        || row.getObject("child_depth") == null || row.getInt("child_depth") != 1
                        || row.getString("parent_child_run_id") == null
                        || row.getInt("public_child_agents_version") != 1
                        || !WorkspaceToolProfiles.SHELL.equals(row.getString("tool_profile"))
                        || "qwen-code".equals(row.getString("agent_id"))
                        || !WorkspaceAttachmentAuthorizer.verifyPackageChildOwner(
                                connection, saved, parentSessionId,
                                row.getString("external_package_child_proof_json"),
                                binding, !acquiring))) {
                    throw unavailable();
                }
            }
        }
        if (deleted) {
            requireDeletedHarnessReclaimed(connection, scope, harness);
        }
        return saved;
    }

    /**
     * Shared external retirement runs only through {@code retireStorageBinding} with no
     * per-Session {@code RuntimeLifecycleAuthority} ({@code drainBinding} rejects shared
     * bindings carrying one). Keeping {@code lifecycleAuthority == null} here and on the
     * session scope in {@code JdbcWorkspaceExecutionStore} fails closed if a per-Session
     * authority is ever injected on a shared scope ({@code RuntimeScope.equals} ignores it).
     */
    private static boolean isSharedStorageRetirement(Connection connection,
            RuntimeBindingRecord binding, boolean acquiring) throws SQLException {
        return !acquiring
                && HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                && binding.isDrainRequested()
                && (binding.getState() == RuntimeBindingRecord.State.DRAINING
                        || binding.getState() == RuntimeBindingRecord.State.LOST)
                && binding.getOperationOwner() != null
                && binding.getRequest().getScope().getLifecycleAuthority() == null
                && storageFenced(connection, binding.getRequest());
    }

    private static boolean admitsDeletedState(String status, Object deletedAt, Object retiredAt,
            Object harnessBootId, Object harnessEventEpoch, boolean deletedAllowed) {
        if (deletedAt == null) {
            return !"DELETED".equals(status) && retiredAt == null;
        }
        return deletedAllowed && "DELETED".equals(status) && retiredAt != null
                && harnessBootId == null && harnessEventEpoch == null;
    }

    /**
     * Proves a deleted Session's {@code ma_session_head} row is drained and reclaimed so no
     * Harness writer or turn can still run under it. Ordinary Harness admission without a
     * lifecycle authority treats missing or {@code OPEN} rows as open, so this check locks
     * the head after {@code ma_session} and fails closed before admitting a deleted member.
     */
    private static void requireDeletedHarnessReclaimed(Connection connection,
            RuntimeScope scope, String harness) throws SQLException {
        try (var statement = connection.prepareStatement(
                "SELECT tenant_id, session_id, harness_session_id, workspace_id, head_kind, phase,"
                        + " state, writer_id, writer_lease_until, lease_token_hash"
                        + " FROM ma_session_head WHERE tenant_id = ? AND harness_session_id = ?"
                        + JdbcLockClauses.share(connection))) {
            JdbcRepositorySupport.setIdentity(statement, 1, scope.getTenantId());
            JdbcRepositorySupport.setIdentity(statement, 2, harness);
            try (var row = statement.executeQuery()) {
                if (!row.next()
                        || !scope.getTenantId().equals(row.getString("tenant_id"))
                        || !harness.equals(row.getString("session_id"))
                        || !harness.equals(row.getString("harness_session_id"))
                        || !"DRAINING".equals(row.getString("phase"))
                        || row.getObject("writer_id") != null
                        || row.getObject("writer_lease_until") != null
                        || row.getObject("lease_token_hash") != null) {
                    throw unavailable();
                }
                String headKind = row.getString("head_kind");
                String state = row.getString("state");
                if ("HARNESS".equals(headKind)) {
                    if (state != null) {
                        throw unavailable();
                    }
                } else if ("MANAGED_SESSION".equals(headKind)) {
                    if (!"DELETED".equals(state)
                            || !scope.getWorkspaceId().equals(row.getString("workspace_id"))) {
                        throw unavailable();
                    }
                } else {
                    throw unavailable();
                }
            }
        }
    }

    private static void requireExecutionGrant(Connection connection,
            RuntimeBindingRecord binding, String harnessSessionId)
            throws SQLException {
        var scope = binding.getRequest().getScope();
        try (var statement = connection.prepareStatement("SELECT w.workspace_generation, w.storage_id FROM ma_workspace w"
                + " JOIN ma_session s ON s.tenant_id = w.tenant_id AND s.workspace_id = w.workspace_id"
                + " JOIN ma_workspace_access a ON a.tenant_id = w.tenant_id AND a.workspace_id = w.workspace_id"
                + " AND a.actor_id = COALESCE(s.owner_actor_key,"
                + " s.creator_actor_key) WHERE w.tenant_id = ? AND w.workspace_id = ?"
                + " AND s.session_id = ? AND w.state = 'ACTIVE' AND a.role IN ('OPERATOR', 'OWNER')"
                + JdbcLockClauses.share(connection))) {
            JdbcRepositorySupport.setIdentity(statement, 1, scope.getTenantId());
            JdbcRepositorySupport.setIdentity(statement, 2, scope.getWorkspaceId());
            JdbcRepositorySupport.setIdentity(
                    statement, 3, harnessSessionId);
            try (var row = statement.executeQuery()) {
                if (!row.next() || !scope.getWorkspaceGeneration().equals(Long.toString(row.getLong("workspace_generation")))
                        || !binding.getRequest().getStorageId().equals(row.getString("storage_id")) || row.next()) {
                    throw unavailable();
                }
            }
        }
    }

    private static boolean member(Connection connection, RuntimeBindingRecord binding,
            RuntimeSessionRecord session, String physical, boolean acquiring) throws SQLException {
        try (var statement = connection.prepareStatement(
                "SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns()
                        + " FROM ma_runtime_session WHERE binding_id = ?"
                + " AND runtime_generation = ? AND runtime_session_id = ? FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(statement, 1, binding.getBindingId());
            statement.setLong(2, binding.getGeneration());
            JdbcRepositorySupport.setIdentity(statement, 3, session.getRuntimeSessionId());
            try (var row = statement.executeQuery()) {
                var scope = binding.getRequest().getScope();
                if (!row.next() || !binding.getBindingId().equals(session.getBindingId())
                        || binding.getGeneration() != session.getRuntimeGeneration()
                        || !scope.equals(session.getSession().getScope())
                        || !HarnessOwnership.sharesRuntimeSessions(
                                        binding.getRequest())
                                && !session.getSession().getHarnessSessionId()
                                        .equals(binding.getRequest()
                                                .getIsolationKey())
                        || !session.getSession().getHarnessSessionId().equals(row.getString("harness_session_id"))
                        || !session.getSession().getTurnKind().equals(row.getString("turn_kind"))
                        || !scope.getTenantId().equals(row.getString("tenant_id"))
                        || !scope.getWorkspaceId().equals(row.getString("workspace_id"))
                        || !scope.getWorkspaceGeneration().equals(row.getString("workspace_generation"))
                        || !scope.getCanonicalCwd().equals(row.getString("canonical_cwd"))
                        || !scope.getCapabilityDigest().equals(row.getString("capability_digest"))
                        || !scope.getIsolationClass().equals(row.getString("isolation_class"))
                        || acquiring && (!session.isAcquirable() || !Set.of("ACQUIRING", "READY").contains(row.getString("session_state"))
                                || session.getState() == RuntimeSessionRecord.State.READY && !"READY".equals(row.getString("session_state")))
                        || !acquiring && !Set.of("ACQUIRING", "READY", "RELEASING", "RELEASED").contains(row.getString("session_state"))
                        || row.getBoolean("is_rewind_pending")
                        || ManagedSchemaRows.identity(row, "execution_storage_id") != null
                                && !physical.equals(ManagedSchemaRows.identity(row, "execution_storage_id"))) {
                    throw unavailable();
                }
                return physical.equals(ManagedSchemaRows.identity(row, "execution_storage_id"));
            }
        }
    }

    public static boolean held(Connection connection, Owner owner, RuntimeBindingRecord binding,
            RuntimeSessionRecord session, boolean acquiring) throws SQLException {
        boolean member = member(connection, binding, session, owner.registration().ownerKey(), acquiring);
        if (!owner.empty() && !owner.matches(binding, session)) {
            throw busy();
        }
        requireSoleMember(connection, owner, binding, session.getRuntimeSessionId());
        return owner.matches(binding, session) && member;
    }

    public static void assertOriginalMember(Connection connection, Owner owner, RuntimeBindingRecord binding,
            RuntimeSessionRecord session) throws SQLException {
        // Non-draining calls keep the exact-holder invariant; while a session-isolated
        // binding is actively DRAINING, an earlier released turn on the same holding
        // binding and generation may still have its persisted tool results acknowledged.
        if (binding.isDrainRequested()
                && binding.getState() == RuntimeBindingRecord.State.DRAINING
                && !HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                && !owner.empty()
                && binding.getBindingId().equals(owner.bindingId())
                && Long.valueOf(binding.getGeneration()).equals(owner.generation())
                && !owner.matches(binding, session)) {
            if (!hasHolder(connection, owner, binding)) {
                throw unavailable();
            }
            requireDrainMembers(connection, owner, binding);
            if (member(connection, binding, session, owner.registration().ownerKey(), false)) {
                throw busy();
            }
            return;
        }
        held(connection, owner, binding, session, false);
        if (!hasHolder(connection, owner, binding)) {
            throw unavailable();
        }
    }

    private static void requireSoleMember(Connection connection, Owner owner, RuntimeBindingRecord binding,
            String runtimeSessionId) throws SQLException {
        // A shared binding may hold multiple members; a non-shared binding allows only one.
        try (var statement = connection.prepareStatement("SELECT binding_id, runtime_generation, runtime_session_id"
                + " FROM ma_runtime_session WHERE execution_storage_id = ? FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(statement, 1, owner.registration().ownerKey());
            try (var row = statement.executeQuery()) {
                while (row.next()) {
                    if (!binding.getBindingId().equals(row.getString("binding_id"))
                            || binding.getGeneration() != row.getLong("runtime_generation")
                            || !HarnessOwnership.sharesRuntimeSessions(
                                            binding.getRequest())
                                    && !Objects.equals(runtimeSessionId, row.getString("runtime_session_id"))) {
                        throw busy();
                    }
                }
            }
        }
    }

    public static void claim(Connection connection, Owner owner, RuntimeBindingRecord binding,
            RuntimeSessionRecord session) throws SQLException {
        // Never acquire or retake storage membership once a binding has been marked
        // for drain or left READY, including under a live lifecycle recovery authority.
        if (binding.getState() != RuntimeBindingRecord.State.READY || binding.isDrainRequested()) {
            throw unavailable();
        }
        boolean retakeIdleSameBinding = !owner.empty()
                && !HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                && binding.getBindingId().equals(owner.bindingId())
                && Long.valueOf(binding.getGeneration()).equals(owner.generation())
                && !owner.matches(binding, session);
        if (retakeIdleSameBinding) {
            if (!hasHolder(connection, owner, binding)) {
                throw unavailable();
            }
            // member() only locks and validates the session row (SELECT ... FOR UPDATE, no write),
            // matching held()'s lock order before scanning active members.
            member(connection, binding, session, owner.registration().ownerKey(), true);
            if (hasMembers(connection, owner)) {
                throw busy();
            }
        } else {
            held(connection, owner, binding, session, true);
        }
        if (owner.empty() || retakeIdleSameBinding) {
            try (var statement = connection.prepareStatement("UPDATE ma_storage_owner SET holder_id = ?, binding_id = ?,"
                    + " runtime_generation = ?, runtime_session_id = ? WHERE physical_id = ?")) {
                JdbcRepositorySupport.setIdentity(statement, 1, holderKey(binding, session));
                JdbcRepositorySupport.setIdentity(statement, 2, binding.getBindingId());
                statement.setLong(3, binding.getGeneration());
                JdbcRepositorySupport.setIdentity(statement, 4, HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                        ? null : session.getRuntimeSessionId());
                JdbcRepositorySupport.setIdentity(statement, 5, owner.registration().ownerKey());
                if (statement.executeUpdate() != 1) {
                    throw unavailable();
                }
            }
        }
        try (var statement = connection.prepareStatement("UPDATE ma_runtime_session SET execution_storage_id = ?"
                + " WHERE binding_id = ? AND runtime_generation = ? AND runtime_session_id = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, owner.registration().ownerKey());
            JdbcRepositorySupport.setIdentity(statement, 2, binding.getBindingId());
            statement.setLong(3, binding.getGeneration());
            JdbcRepositorySupport.setIdentity(statement, 4, session.getRuntimeSessionId());
            statement.executeUpdate();
        }
    }

    public static void releaseMember(Connection connection, Owner owner, RuntimeBindingRecord binding,
            RuntimeSessionRecord session) throws SQLException {
        if (session.getState() == RuntimeSessionRecord.State.RELEASING
                && !owner.empty() && !binding.getBindingId().equals(owner.bindingId())
                && !member(connection, binding, session, owner.registration().ownerKey(), false)) {
            var saved = JdbcRuntimeSessionRepository.selectSession(connection, binding.getRequest().getScope(),
                    session.getRuntimeSessionId(), true);
            if (saved != null && saved.sameIdentity(session) && saved.getState() == RuntimeSessionRecord.State.RELEASING) {
                // A denied acquisition has no member to release. The other binding keeps its owner.
                return;
            }
        }
        held(connection, owner, binding, session, false);
        try (var statement = connection.prepareStatement("UPDATE ma_runtime_session SET execution_storage_id = NULL,"
                + " is_rewind_pending = FALSE WHERE execution_storage_id = ? AND binding_id = ?"
                + " AND runtime_generation = ? AND runtime_session_id = ? AND harness_session_id = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, owner.registration().ownerKey());
            JdbcRepositorySupport.setIdentity(statement, 2, binding.getBindingId());
            statement.setLong(3, binding.getGeneration());
            JdbcRepositorySupport.setIdentity(statement, 4, session.getRuntimeSessionId());
            JdbcRepositorySupport.setIdentity(statement, 5, session.getSession().getHarnessSessionId());
            statement.executeUpdate();
        }
    }

    public static void releaseStopped(Connection connection, Owner owner, RuntimeBindingRecord current,
            RuntimeBindingRecord claim, RuntimeSessionRecord session) throws SQLException {
        requireStopped(connection, current, claim, session);
        var saved = JdbcRuntimeSessionRepository.selectSession(connection, current.getRequest().getScope(), session.getRuntimeSessionId(), true);
        if (saved == null || !saved.sameIdentity(session)
                || saved.getState() != RuntimeSessionRecord.State.RELEASING && saved.getState() != RuntimeSessionRecord.State.RELEASED) {
            throw unavailable();
        }
        if (IdleBindingCheck.stoppedExternalSessionBinding(current) && !owner.empty()
                && !current.getBindingId().equals(owner.bindingId())
                && saved.getState() == RuntimeSessionRecord.State.RELEASED
                && !member(connection, current, saved, owner.registration().ownerKey(), false)) {
            return;
        }
        requireDrainMembers(connection, owner, current);
        if (!owner.empty() && !owner.matches(current, session)) {
            member(connection, current, session, owner.registration().ownerKey(), false);
            return;
        }
        releaseMember(connection, owner, current, session);
        boolean shared = HarnessOwnership.sharesRuntimeSessions(current.getRequest());
        // A shared holder outlives each member: only the last release clears it,
        // and its row carries no Session id. A sole owner has exactly one member
        // (requireDrainMembers), so for it this is the same unconditional clear.
        if (!owner.empty() && (!shared || !hasMembers(connection, owner))) {
            try (var statement = connection.prepareStatement("UPDATE ma_storage_owner SET holder_id = NULL, binding_id = NULL,"
                    + " runtime_generation = NULL, runtime_session_id = NULL WHERE physical_id = ? AND holder_id = ?"
                    + " AND binding_id = ? AND runtime_generation = ? AND runtime_session_id "
                    + (shared ? "IS NULL" : "= ?"))) {
                JdbcRepositorySupport.setIdentity(statement, 1, owner.registration().ownerKey());
                JdbcRepositorySupport.setIdentity(statement, 2, holderKey(current, session));
                JdbcRepositorySupport.setIdentity(statement, 3, current.getBindingId());
                statement.setLong(4, current.getGeneration());
                if (!shared) {
                    JdbcRepositorySupport.setIdentity(statement, 5, session.getRuntimeSessionId());
                }
                if (statement.executeUpdate() != 1) {
                    throw unavailable();
                }
            }
        }
        requireStopped(connection, current, claim, session);
    }

    /** Stopped-release prelude: owner lock, saved-context proof, harness admission, in that order. */
    public static Owner lockStoppedRelease(Connection connection, RuntimeBindingRecord claim,
            String harnessSessionId) throws SQLException {
        return lockStoppedRelease(connection, claim, claim.getRequest().getScope(), harnessSessionId);
    }

    /** Stopped-release prelude verifying both claim and Session scopes carry no lifecycle authority for deleted members. */
    public static Owner lockStoppedRelease(Connection connection, RuntimeBindingRecord claim,
            RuntimeScope sessionScope, String harnessSessionId) throws SQLException {
        Owner owner = lockOwner(connection, claim);
        savedContext(connection, claim, harnessSessionId, false,
                sessionScope != null && sessionScope.getLifecycleAuthority() == null);
        requireExternalHarnessAdmission(connection, claim.getRequest(), claim.getRequest().getScope(), harnessSessionId, true);
        return owner;
    }

    /** Stopped-release member dispatch: the EXTERNAL receipt-backed release or the local member clear. */
    public static void releaseStoppedMember(Connection connection, boolean external, Owner externalOwner,
            RuntimeBindingRecord binding, RuntimeBindingRecord claim, RuntimeSessionRecord expected, String physical) throws SQLException {
        if (external) {
            releaseStopped(connection, externalOwner, binding, claim, expected);
        } else if (physical != null) {
            RuntimeBindingSessionRelease.clearStoppedMember(connection, physical, expected);
        }
    }

    public static void requireExternalHarnessAdmission(Connection connection, RuntimeProvisionRequest request,
            RuntimeScope scope, String harnessSessionId, boolean cleanup) throws SQLException {
        if (!WorkspaceExecutionProfile.isExternalWorkspaceRequest(request)
                || !request.getScope().equals(scope)) {
            throw JdbcRepositorySupport.unverifiedWorkspaceHolder();
        }
        boolean shared = HarnessOwnership.sharesRuntimeSessions(request);
        RuntimeAdmissionFences.requireHarnessAdmission(connection, scope, harnessSessionId,
                scope.getLifecycleAuthority(), cleanup
                        ? RuntimeAdmissionFences.fence(shared, RuntimeAdmissionFences.HarnessFence.CLEANUP, RuntimeAdmissionFences.HarnessFence.RETIREMENT)
                        : RuntimeAdmissionFences.fence(shared));
    }

    /**
     * The single read of "is this storage routed through the external provider?";
     * admission and authorization must not drift apart on this answer.
     */
    public static boolean externalStorage(JdbcTemplate jdbc,
            ContextBinding binding) {
        if (binding == null) {
            return false;
        }
        return jdbc.queryForList("SELECT storage_kind FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                        String.class, binding.getTenantId(), binding.getStorageId())
                .stream()
                .anyMatch(kind -> Set.of("EXTERNAL", "EPHEMERAL").contains(kind));
    }

    private static void requireStopped(Connection connection, RuntimeBindingRecord current,
            RuntimeBindingRecord claim, RuntimeSessionRecord session) throws SQLException {
        if (session.getState() != RuntimeSessionRecord.State.RELEASING && session.getState() != RuntimeSessionRecord.State.RELEASED) {
            throw unavailable();
        }
        RuntimeAdmission.requireStoppedRelease(current, claim,
                session.withState(RuntimeSessionRecord.State.RELEASING, session.getLastActiveAt()),
                JdbcRepositorySupport.databaseNowPrecise(connection));
        if (JdbcToolExecutionRepository.hasActiveByBinding(connection, current.getBindingId(), current.getGeneration())) {
            throw unavailable();
        }
    }

    public static boolean hasHolder(Connection connection, Owner owner, RuntimeBindingRecord binding) throws SQLException {
        if (owner.empty()) {
            return false;
        }
        if (!binding.getBindingId().equals(owner.bindingId()) || !Long.valueOf(binding.getGeneration()).equals(owner.generation())) {
            throw busy();
        }
        String expected = HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                ? sharedHolderKey(binding)
                : sessionHolderKey(binding.getBindingId(), binding.getGeneration(), owner.sessionId());
        if (!expected.equals(owner.holder())) {
            throw unavailable();
        }
        return true;
    }

    public static void requireStopMembers(Connection connection, Owner owner, RuntimeBindingRecord binding) throws SQLException {
        if (!owner.empty() && !binding.getBindingId().equals(owner.bindingId()) && owner.sessionId() != null
                && sessionHolderKey(owner.bindingId(), owner.generation(), owner.sessionId()).equals(owner.holder())
                && IdleBindingCheck.cancelledShellWaiter(connection, owner, binding)) {
            return;
        }
        requireDrainMembers(connection, owner, binding);
    }

    public static void requireDrainMembers(Connection connection, Owner owner, RuntimeBindingRecord binding) throws SQLException {
        boolean shared = HarnessOwnership.sharesRuntimeSessions(binding.getRequest());
        // A shared holder row carries no Session id, so hasHolder's shared-key
        // proof is the whole holder check; only a sole owner has a holder Session
        // to re-read. The scan is the shared twin of requireSoleMember: every
        // member must belong to this binding generation, and a shared storage
        // legitimately has several. Retirement is gated upstream (drainBinding
        // and completeStoppedSessionRelease both require the storage fence), so
        // refusing every shared binding here also refused the retirement itself.
        if (hasHolder(connection, owner, binding) && !shared) {
            var session = JdbcRuntimeSessionRepository.selectSession(connection, binding.getRequest().getScope(), owner.sessionId(), true);
            if (session == null) {
                throw unavailable();
            }
            held(connection, owner, binding, session, false);
            return;
        }
        try (var statement = connection.prepareStatement("SELECT binding_id, runtime_generation, runtime_session_id"
                + " FROM ma_runtime_session WHERE execution_storage_id = ? FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(statement, 1, owner.registration().ownerKey());
            try (var row = statement.executeQuery()) {
                while (row.next()) {
                    if (owner.empty() || !binding.getBindingId().equals(row.getString("binding_id"))
                            || binding.getGeneration() != row.getLong("runtime_generation")
                            || !shared && !owner.sessionId().equals(row.getString("runtime_session_id"))) {
                        throw unavailable();
                    }
                }
            }
        }
    }

    /** Whether the logical storage row carries a retirement/drain fence. */
    public static boolean storageFenced(Connection connection, RuntimeProvisionRequest request) throws SQLException {
        try (var statement = connection.prepareStatement("SELECT fence_operation_id FROM ma_storage"
                + " WHERE tenant_id = ? AND storage_id = ?" + JdbcLockClauses.share(connection))) {
            JdbcRepositorySupport.setIdentity(statement, 1, request.getScope().getTenantId());
            JdbcRepositorySupport.setIdentity(statement, 2, request.getStorageId());
            try (var row = statement.executeQuery()) {
                return row.next() && row.getString("fence_operation_id") != null;
            }
        }
    }

    /** Whether any Session still holds membership of this physical storage. */
    private static boolean hasMembers(Connection connection, Owner owner) throws SQLException {
        try (var statement = connection.prepareStatement("SELECT binding_id FROM ma_runtime_session"
                + " WHERE execution_storage_id = ?" + JdbcLockClauses.share(connection))) {
            JdbcRepositorySupport.setIdentity(statement, 1, owner.registration().ownerKey());
            try (var row = statement.executeQuery()) {
                return row.next();
            }
        }
    }

    private static String holderKey(RuntimeBindingRecord binding, RuntimeSessionRecord session) {
        return HarnessOwnership.sharesRuntimeSessions(binding.getRequest()) ? sharedHolderKey(binding)
                : sessionHolderKey(binding.getBindingId(), binding.getGeneration(), session.getRuntimeSessionId());
    }

    private static String sessionHolderKey(String bindingId, long generation, String sessionId) {
        return ManagedIdentityRefs.ref(ManagedIdentityRefs.HOLDER_REF_BYTES,
                "external-workspace-holder/1", bindingId, Long.toString(generation), sessionId);
    }

    private static String sharedHolderKey(RuntimeBindingRecord binding) {
        return ManagedIdentityRefs.ref(ManagedIdentityRefs.HOLDER_REF_BYTES,
                "external-workspace-shared/1",
                binding.getBindingId(),
                Long.toString(binding.getGeneration()));
    }

    private static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(409, "workspace_close_identity_unverified", "Original EXTERNAL ownership is unavailable.", false);
    }

    private static RuntimeBrokerException busy() {
        return new RuntimeBrokerException(409, "workspace_busy", "External storage retains its original Runtime owner.", true);
    }

    private static boolean isExternalWorkspaceRequest(RuntimeProvisionRequest request) {
        return request != null
                && RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(request.getProvisionerKind())
                && request.getScope() != null
                && request.getScope().getWorkspaceId().equals(request.getStorageId());
    }
}
