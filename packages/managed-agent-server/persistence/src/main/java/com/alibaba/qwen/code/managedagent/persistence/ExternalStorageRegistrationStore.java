package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

@Component
public final class ExternalStorageRegistrationStore implements ExternalStorageRegistry {
    private static final ReceiptNamespace NAMESPACE = ReceiptNamespace.EXTERNAL_STORAGE;
    private static final int LOOKUP_BATCH = 500;
    private static final int CAPABILITY_UPDATE_MAX_ATTEMPTS = 4;
    static final int MAX_REGISTRATION_JSON_BYTES = 65_535;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    // Receipts can include optional alias keys written by newer builds.
    private final ObjectMapper json = new ObjectMapper()
            .disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES);

    public ExternalStorageRegistrationStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.transaction.setTimeout(10);
    }

    public record Receipt(String registrationId, String storageKind,
            ExternalStorageRegistration registration, long registeredAt) {
    }

    public record CapabilityUpdateReceipt(
            String tenantWorkspaceId,
            String providerId,
            boolean foregroundShellSupported,
            @JsonInclude(JsonInclude.Include.NON_NULL) Boolean grepSupported,
            boolean updated) {
        public CapabilityUpdateReceipt(
                String tenantWorkspaceId,
                String providerId,
                boolean foregroundShellSupported,
                boolean updated) {
            this(tenantWorkspaceId, providerId, foregroundShellSupported, null, updated);
        }
    }

    public Receipt registerExternalStorage(String tenant, String idempotencyKey,
            ExternalStorageRegistration registration) {
        if (tenant == null || !tenant.matches("[A-Za-z0-9._:-]{1,128}")
                || idempotencyKey == null || !idempotencyKey.matches("[A-Za-z0-9._:-]{1,128}")
                || registration == null) {
            throw new RuntimeBrokerException(400, "invalid_external_storage_registration",
                    "Invalid external storage registration.", false);
        }
        if (registration.alias().privateOwnerActorId() != null) {
            try {
                ManagedWorkspaceRegistry.actorKey(tenant, registration.alias().privateOwnerActorId());
            } catch (IllegalArgumentException invalidActor) {
                throw new RuntimeBrokerException(400, "invalid_external_storage_registration",
                        "Invalid external storage private owner actor.", false);
            }
        }
        WorkspaceStorageKindGuard.requireFreshTransaction();
        String encoded = encode(registration);
        if (encoded.getBytes(StandardCharsets.UTF_8).length > MAX_REGISTRATION_JSON_BYTES) {
            throw WorkspaceExecutionStore.unavailable();
        }
        String digest = ManagedSchemaKeys.key(encoded);
        String workspace = registration.alias().tenantWorkspaceId();
        String physical = registration.identity().ownerKey();
        String aliasPathHash = ManagedSchemaKeys.key("external-storage-alias-path/1",
                registration.alias().aliasPath());
        var fastReplay = ManagedReceipts.find(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT,
                tenant, idempotencyKey, false);
        if (fastReplay != null) {
            if (!digest.equals(fastReplay.requestDigest())) {
                throw conflict("idempotency_conflict");
            }
            return decode(fastReplay.resultJson(), Receipt.class);
        }
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant, 10);
            var prior = ManagedReceipts.find(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT,
                    tenant, idempotencyKey, false);
            if (prior != null) {
                if (!digest.equals(prior.requestDigest())) {
                    throw conflict("idempotency_conflict");
                }
                return decode(prior.resultJson(), Receipt.class);
            }
            long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
            var alias = registration.alias();
            var identity = registration.identity();
            if (idempotencyKey.matches("pw-storage-[0-9a-f]{32}")
                    && alias.privateOwnerActorId() != null && alias.isolationClass() != null
                    && alias.foregroundShellSupported() == null
                    && alias.grepSupported() == null) {
                var existing = find(tenant, workspace);
                if (existing.isPresent()) {
                    // A legacy request may have committed storage under a lost key.
                    // Shell and grep capabilities are synchronized independently after registration.
                    var current = existing.get();
                    var expected = new RegisteredExternalStorage(identity.providerId(), identity.physicalKey(),
                            identity.registrationRevision(), workspace, alias.aliasPath(), alias.mountRoot(), null,
                            alias.isolationClass(), alias.privateOwnerActorId(), Boolean.TRUE.equals(alias.ownerSelfRecovery()),
                            current.foregroundShellSupported(), current.grepSupported());
                    if (!current.equals(expected)) {
                        throw conflict("alias_conflict");
                    }
                    return recordRegistration(tenant, idempotencyKey, registration, digest, now);
                }
            }
            if (!jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND (storage_id = ? OR workspace_id = ?) LIMIT 1",
                    tenant, workspace, workspace).isEmpty()
                    || !jdbc.queryForList("SELECT 1 FROM ma_runtime_binding WHERE tenant_id = ? AND storage_id = ? LIMIT 1",
                    tenant, workspace).isEmpty()) {
                throw conflict("alias_conflict");
            }
            try {
                jdbc.update("INSERT INTO ma_storage_owner (physical_id, tenant_id, storage_id,"
                        + " storage_kind, mount_root, mount_revision) VALUES (?, ?, ?, 'EXTERNAL', ?, ?)",
                        ManagedSchemaKeys.identity(physical), tenant, workspace,
                        registration.alias().mountRoot(), registration.identity().registrationRevision());
                jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id, alias_path_hash,"
                        + " storage_kind, registration_state, registration_revision, registration_json, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, 'EXTERNAL', 'REGISTERED', ?, ?, ?, ?)",
                        tenant, workspace, ManagedSchemaKeys.identity(physical), aliasPathHash,
                        registration.identity().registrationRevision(), encoded, now, now);
            } catch (DuplicateKeyException duplicate) {
                // Concurrent or duplicate tenant/storage, alias_path_hash, or physical_id
                // registrations hit unique constraints; roll back and translate to 409.
                throw conflict("alias_conflict");
            }
            return recordRegistration(tenant, idempotencyKey, registration, digest, now);
        });
    }

    private Receipt recordRegistration(String tenant, String idempotencyKey, ExternalStorageRegistration registration,
            String digest, long now) {
        String receiptKey = ManagedSchemaKeys.receiptKey(NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey);
        Receipt receipt = new Receipt(receiptKey, "EXTERNAL", registration, now);
        ManagedReceipts.insert(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey,
                digest, "REGISTER_EXTERNAL_STORAGE", null, null, null, "COMPLETED", null, null,
                encode(receipt), now);
        return receipt;
    }

    public CapabilityUpdateReceipt updateExternalStorageCapabilities(
            String tenant,
            String providerId,
            String storageId,
            boolean foregroundShellSupported) {
        return updateExternalStorageCapabilities(
                tenant, providerId, storageId, foregroundShellSupported, null);
    }

    public CapabilityUpdateReceipt updateExternalStorageCapabilities(
            String tenant,
            String providerId,
            String storageId,
            boolean foregroundShellSupported,
            Boolean grepSupported) {
        if (tenant == null || !tenant.matches("[A-Za-z0-9._:-]{1,128}")
                || providerId == null || !providerId.matches("[A-Za-z0-9._-]{1,128}")
                || storageId == null || !storageId.matches("[A-Za-z0-9._-]{1,128}")) {
            throw new RuntimeBrokerException(400, "invalid_external_storage_capability_update",
                    "Invalid external storage capability update.", false);
        }
        WorkspaceStorageKindGuard.requireFreshTransaction();
        // Optimistic single-statement CAS on the exact prior registration_json:
        // takes no tenant placement lock and opens no explicit transaction, while
        // every returned receipt (including updated=false) is linearizable.
        for (int attempt = 0; attempt < CAPABILITY_UPDATE_MAX_ATTEMPTS; attempt++) {
            Map<String, Object> row = loadCapabilityRow(tenant, storageId);
            String encoded = (String) row.get("registration_json");
            RegisteredExternalStorage current = requireConsistentCapabilityRegistration(
                    storageId, row);
            if (!providerId.equals(current.providerId())) {
                throw new RuntimeBrokerException(403, "external_storage_provider_mismatch",
                        "External storage provider does not match.", false);
            }
            boolean shellUnchanged = Boolean.valueOf(foregroundShellSupported)
                    .equals(current.foregroundShellSupported());
            boolean grepUnchanged = grepSupported == null || grepSupported.equals(current.grepSupported());
            Boolean effectiveGrep = grepSupported != null ? grepSupported : current.grepSupported();
            if (shellUnchanged && grepUnchanged) {
                long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
                // Strictly advance gmt_modified so changed-rows is always 1 even under JDBC
                // useAffectedRows=true on sub-millisecond local round trips, where a value-preserving
                // SET reports 0 changed rows and would look like a CAS miss.
                int matched = jdbc.update(
                        "UPDATE ma_storage SET gmt_modified = GREATEST(gmt_modified + 1, ?)"
                                + " WHERE tenant_id = ? AND storage_id = ?"
                                + " AND storage_kind = 'EXTERNAL' AND registration_state = 'REGISTERED'"
                                + " AND registration_json = ?",
                        now, tenant, storageId, encoded);
                if (matched == 1) {
                    return new CapabilityUpdateReceipt(
                            storageId, providerId, foregroundShellSupported, effectiveGrep, false);
                }
            } else {
                // Patch the read document so optional fields written by newer replicas survive.
                JsonNode updated;
                try {
                    updated = json.reader().with(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS).readTree(encoded);
                } catch (JsonProcessingException error) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                ObjectNode aliasNode = (ObjectNode) updated.get("alias");
                aliasNode.put("foregroundShellSupported", foregroundShellSupported);
                if (grepSupported != null) {
                    aliasNode.put("grepSupported", grepSupported);
                }
                String updatedJson = encode(updated);
                if (updatedJson.getBytes(StandardCharsets.UTF_8).length > MAX_REGISTRATION_JSON_BYTES) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
                int updatedRows = jdbc.update(
                        "UPDATE ma_storage SET registration_json = ?, gmt_modified = ?"
                                + " WHERE tenant_id = ? AND storage_id = ?"
                                + " AND storage_kind = 'EXTERNAL' AND registration_state = 'REGISTERED'"
                                + " AND registration_json = ?",
                        updatedJson, now, tenant, storageId, encoded);
                if (updatedRows == 1) {
                    return new CapabilityUpdateReceipt(
                            storageId, providerId, foregroundShellSupported, effectiveGrep, true);
                }
            }
        }
        throw new RuntimeBrokerException(409, "external_storage_conflict",
                "External storage registration changed concurrently.", true);
    }

    private Map<String, Object> loadCapabilityRow(String tenant, String storageId) {
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT s.registration_json, s.registration_revision, s.physical_id, s.storage_kind, o.mount_root"
                        + " FROM ma_storage s LEFT JOIN ma_storage_owner o ON o.physical_id = s.physical_id"
                        + " WHERE s.tenant_id = ? AND s.storage_id = ?"
                        + " AND s.storage_kind = 'EXTERNAL' AND s.registration_state = 'REGISTERED'",
                tenant, storageId);
        if (rows.isEmpty()) {
            throw new RuntimeBrokerException(404, "external_storage_not_found",
                    "External storage registration was not found.", false);
        }
        if (rows.size() != 1) {
            throw registrationMismatch();
        }
        return rows.get(0);
    }

    // Intentional deltas from find()'s inner-join checklist: LEFT JOIN turns a missing owner
    // row into 409 corruption rather than a 404 the gateway would treat as backfill-eligible;
    // ephemeral rows are refused outright (foregroundShellSupported breaks their record
    // invariant); text() normalizes driver-specific byte[]/String columns.
    private static RegisteredExternalStorage requireConsistentCapabilityRegistration(
            String storageId, Map<String, Object> row) {
        RegisteredExternalStorage registration;
        try {
            registration = ExternalStorageRegistry.decodeRegistration((String) row.get("registration_json"));
        } catch (RuntimeException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Object revision = row.get("registration_revision");
        if (registration == null || !(revision instanceof Number number)
                || registration.ephemeral()
                || !registration.storageKind().equals(row.get("storage_kind"))
                || !storageId.equals(registration.tenantWorkspaceId())
                || !registration.ownerKey().equals(text(row.get("physical_id")))
                || registration.registrationRevision() != number.longValue()
                || row.get("mount_root") == null
                || !registration.mountRoot().equals(text(row.get("mount_root")))) {
            throw registrationMismatch();
        }
        return registration;
    }

    public void registerEphemeralWorkspace(String tenant, String idempotencyKey,
            EphemeralWorkspaceRegistration registration) {
        if (tenant == null || !tenant.matches("[A-Za-z0-9._:-]{1,128}") || registration == null
                || idempotencyKey == null || !idempotencyKey.matches("[A-Za-z0-9._:-]{1,128}")) {
            throw new IllegalArgumentException("Invalid ephemeral Workspace registration.");
        }
        WorkspaceStorageKindGuard.requireFreshTransaction();
        var registered = registration.registered(tenant);
        String workspace = registration.workspaceId();
        String ownerKey = registered.ownerKey();
        String encoded = encode(Map.of("kind", "ephemeral", "tenantId", tenant,
                "providerId", registration.providerId(), "workspaceId", workspace,
                "mountRoot", registration.mountRoot(),
                "registrationRevision", registration.registrationRevision()));
        String digest = ManagedSchemaKeys.key("ephemeral-workspace-registration/1", tenant,
                registration.providerId(), workspace, registration.mountRoot(),
                Long.toString(registration.registrationRevision()));
        var fastReplay = ManagedReceipts.find(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT,
                tenant, idempotencyKey, false);
        if (fastReplay != null) {
            if (!digest.equals(fastReplay.requestDigest())) {
                throw conflict("idempotency_conflict");
            }
            return;
        }
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant, 10);
            var prior = ManagedReceipts.find(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT,
                    tenant, idempotencyKey, false);
            if (prior != null) {
                if (!digest.equals(prior.requestDigest())) {
                    throw conflict("idempotency_conflict");
                }
                return;
            }
            if (!jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ?"
                            + " AND (storage_id = ? OR workspace_id = ?) LIMIT 1",
                            tenant, workspace, workspace).isEmpty()
                    || !jdbc.queryForList("SELECT 1 FROM ma_runtime_binding WHERE tenant_id = ? AND storage_id = ? LIMIT 1",
                            tenant, workspace).isEmpty()) {
                throw conflict("alias_conflict");
            }
            long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
            try {
                jdbc.update("INSERT INTO ma_storage_owner (physical_id, tenant_id, storage_id,"
                                + " storage_kind, mount_root, mount_revision)"
                                + " VALUES (?, ?, ?, 'EPHEMERAL', ?, ?)",
                        ManagedSchemaKeys.identity(ownerKey), tenant, workspace, registration.mountRoot(),
                        registration.registrationRevision());
                jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                                + " storage_kind, registration_state, registration_revision,"
                                + " registration_json, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, ?, 'EPHEMERAL', 'REGISTERED', ?, ?, ?, ?)",
                        tenant, workspace, ManagedSchemaKeys.identity(ownerKey),
                        registration.registrationRevision(), encoded, now, now);
            } catch (DuplicateKeyException duplicate) {
                throw conflict("alias_conflict");
            }
            ManagedReceipts.insert(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT, tenant,
                    idempotencyKey, digest, "REGISTER_EPHEMERAL_WORKSPACE", null, null,
                    null, "COMPLETED", null, null, now);
        });
    }

    /**
     * Reads one tenant-bound registration for the external Workspace profile.
     *
     * <p>Read-only by construction: no lock, no write, no idempotency record. The
     * lookup uses the same unique business key the write path inserts
     * (the raw tenant and storage id tuple), joins the owner row
     * on the owner's unique business key, and admits only a {@code REGISTERED} row. It
     * then enforces exactly these fields: the decoded record's alias id equals the
     * requested alias, its identity owner key equals the stored physical id reference, its
     * revision equals the stored {@code registration_revision}, and its mount root
     * equals the owner row's {@code mount_root}. {@code mount_revision} is not
     * compared: the owner row tracks the registered revision while
     * {@code ma_storage.mount_revision} is a separate mount counter with its own
     * default.
     *
     * <p>Anything that cannot be read to completion is retryable
     * ({@code runtime_external_unavailable}) so the Broker keeps the placement
     * adoptable; a row that was read but disagrees with itself is a permanent
     * refusal instead of a pick-one guess.
     */
    @Override
    public Optional<RegisteredExternalStorage> find(String tenant,
            String tenantWorkspaceId) {
        if (tenant == null || tenant.isEmpty() || tenantWorkspaceId == null
                || tenantWorkspaceId.isEmpty()) {
            throw new RuntimeBrokerException(400,
                    "invalid_external_storage_registration",
                    "Invalid external storage registration lookup.", false);
        }
        List<Map<String, Object>> rows;
        try {
            rows = jdbc.queryForList(
                    "SELECT s.registration_json, s.registration_revision,"
                            + " s.physical_id, s.storage_kind, o.mount_root"
                            + " FROM ma_storage s JOIN ma_storage_owner o"
                            + " ON o.physical_id = s.physical_id"
                            + " WHERE s.tenant_id = ? AND s.storage_id = ?"
                            + " AND s.storage_kind IN ('EXTERNAL', 'EPHEMERAL')"
                            + " AND s.registration_state = 'REGISTERED'",
                    tenant, tenantWorkspaceId);
        } catch (RuntimeException failure) {
            // A read that did not complete proves nothing about the registration,
            // so it must not bury a recoverable placement: retry it.
            throw unavailable();
        }
        if (rows.isEmpty()) {
            return Optional.empty();
        }
        return Optional.of(validateRegistration(tenant, tenantWorkspaceId, rows));
    }

    /**
     * Batch form of {@link #find(String, String)} with the same validation and
     * failure semantics so one read can serve every external binding on a page.
     */
    public Map<String, RegisteredExternalStorage> findAll(String tenant,
            Collection<String> tenantWorkspaceIds) {
        if (tenant == null || tenant.isEmpty()) {
            throw new RuntimeBrokerException(400,
                    "invalid_external_storage_registration",
                    "Invalid external storage registration lookup.", false);
        }
        List<String> ids = tenantWorkspaceIds == null ? List.of()
                : tenantWorkspaceIds.stream().distinct().toList();
        for (String id : ids) {
            if (id == null || id.isEmpty()) {
                throw new RuntimeBrokerException(400,
                        "invalid_external_storage_registration",
                        "Invalid external storage registration lookup.", false);
            }
        }
        if (ids.isEmpty()) {
            return Map.of();
        }
        Map<String, RegisteredExternalStorage> result = new HashMap<>();
        for (int from = 0; from < ids.size(); from += LOOKUP_BATCH) {
            List<String> batch = ids.subList(from, Math.min(ids.size(), from + LOOKUP_BATCH));
            List<Object> arguments = new ArrayList<>(batch.size() + 1);
            arguments.add(tenant);
            arguments.addAll(batch);
            List<Map<String, Object>> rows;
            try {
                rows = jdbc.queryForList(
                        "SELECT s.storage_id, s.registration_json, s.registration_revision,"
                                + " s.physical_id, s.storage_kind, o.mount_root"
                                + " FROM ma_storage s JOIN ma_storage_owner o"
                                + " ON o.physical_id = s.physical_id"
                                + " WHERE s.tenant_id = ? AND s.storage_id IN ("
                                + String.join(",", Collections.nCopies(batch.size(), "?"))
                                + ") AND s.storage_kind IN ('EXTERNAL', 'EPHEMERAL')"
                                + " AND s.registration_state = 'REGISTERED'",
                        arguments.toArray());
            } catch (RuntimeException failure) {
                throw unavailable();
            }
            Map<String, List<Map<String, Object>>> grouped = new HashMap<>();
            for (Map<String, Object> row : rows) {
                if (row.get("storage_id") instanceof String storageId) {
                    grouped.computeIfAbsent(storageId, ignored -> new ArrayList<>()).add(row);
                }
            }
            for (String id : batch) {
                List<Map<String, Object>> matches = grouped.get(id);
                if (matches != null && !matches.isEmpty()) {
                    result.put(id, validateRegistration(tenant, id, matches));
                }
            }
        }
        return result;
    }

    private static RegisteredExternalStorage validateRegistration(String tenant,
            String tenantWorkspaceId, List<Map<String, Object>> rows) {
        if (rows.size() != 1) {
            throw registrationMismatch();
        }
        Map<String, Object> row = rows.get(0);
        RegisteredExternalStorage registration;
        try {
            registration = ExternalStorageRegistry.decodeRegistration((String) row.get("registration_json"));
        } catch (RuntimeException failure) {
            // A record this build cannot decode is indistinguishable from an
            // unreadable one; refusing it permanently would pin the placement.
            throw unavailable();
        }
        Object revision = row.get("registration_revision");
        // The primary-key lookup already bound the tenant and alias; these checks
        // catch a row that drifted away from its own persisted record.
        if (registration == null || !(revision instanceof Number number)
                || !registration.storageKind().equals(row.get("storage_kind"))
                || registration.ephemeral() && !tenant.equals(registration.ephemeralTenantId())
                || !tenantWorkspaceId.equals(
                        registration.tenantWorkspaceId())
                || !registration.ownerKey().equals(text(row.get("physical_id")))
                || registration.registrationRevision() != number.longValue()
                || !registration.mountRoot().equals(row.get("mount_root"))) {
            throw registrationMismatch();
        }
        return registration;
    }

    /**
     * Batch form of {@link #find(String, String)} for Workspace discovery.
     * The caller evaluates the full registration against its Workspace row;
     * this read only proves that the durable registration is present,
     * unambiguous, and self-consistent.
     */
    Map<String, RegistrationState> states(String tenant,
            Collection<String> tenantWorkspaceIds) {
        if (tenantWorkspaceIds.isEmpty()) {
            return Map.of();
        }
        List<Object> arguments = new ArrayList<>(tenantWorkspaceIds.size() + 1);
        arguments.add(tenant);
        tenantWorkspaceIds.forEach(id -> arguments.add(id));
        List<StoredRegistration> rows;
        try {
            rows = jdbc.query(
                    "SELECT s.storage_id, s.registration_json, s.registration_revision,"
                            + " s.physical_id, s.storage_kind, o.mount_root"
                            + " FROM ma_storage s JOIN ma_storage_owner o"
                            + " ON o.physical_id = s.physical_id"
                            + " WHERE s.tenant_id = ? AND s.storage_id IN ("
                            + String.join(",", Collections.nCopies(
                                    tenantWorkspaceIds.size(), "?"))
                            + ") AND s.storage_kind IN ('EXTERNAL', 'EPHEMERAL')"
                            + " AND s.registration_state = 'REGISTERED'",
                    (row, index) -> {
                        Object revision = row.getObject("registration_revision");
                        return new StoredRegistration(row.getString("storage_id"),
                                row.getString("registration_json"),
                                revision instanceof Number number ? number : null,
                                ManagedSchemaRows.identity(row, "physical_id"), row.getString("mount_root"),
                                row.getString("storage_kind"));
                    },
                    arguments.toArray());
        } catch (RuntimeException failure) {
            throw unavailable();
        }
        Map<String, RegistrationState> result = new HashMap<>();
        Set<String> invalid = new HashSet<>();
        for (StoredRegistration row : rows) {
            String storage = row.storageId();
            if (storage == null) {
                continue;
            }
            if (invalid.contains(storage)) {
                continue;
            }
            RegisteredExternalStorage registered;
            try {
                registered = ExternalStorageRegistry.decodeRegistration(row.encodedRegistration());
            } catch (RuntimeException failure) {
                // Workspace discovery is a batch. A record this build cannot
                // decode disables only its Workspace; one malformed row must
                // not hide every other readable Workspace on the page.
                invalid.add(storage);
                result.remove(storage);
                continue;
            }
            if (result.containsKey(storage)
                    || registered == null || row.registrationRevision() == null
                    || !registered.storageKind().equals(row.storageKind())
                    || registered.ephemeral() && !tenant.equals(registered.ephemeralTenantId())
                    || !storage.equals(registered.tenantWorkspaceId())
                    || !registered.ownerKey().equals(row.physicalKey())
                    || registered.registrationRevision() != row.registrationRevision().longValue()
                    || !registered.mountRoot().equals(row.mountRoot())) {
                // The Workspace eligibility check already treats a missing
                // state as false. Keep the same outcome for a malformed or
                // ambiguous row without failing the whole page.
                invalid.add(storage);
                result.remove(storage);
                continue;
            }
            result.put(storage, new RegistrationState(true, registered.providerId(),
                    registered.tenantWorkspaceId(), registered.isolationClass(),
                    registered.allowsForegroundShell()));
        }
        return result;
    }

    private record StoredRegistration(String storageId, String encodedRegistration,
            Number registrationRevision, String physicalKey, String mountRoot, String storageKind) {
    }

    record RegistrationState(boolean current, String providerId, String tenantWorkspaceId,
            String isolationClass, boolean allowsForegroundShell) {
    }

    private static String text(Object value) {
        return value instanceof byte[] bytes
                ? new String(bytes, StandardCharsets.UTF_8) : (String) value;
    }

    private static RuntimeBrokerException registrationMismatch() {
        return new RuntimeBrokerException(409,
                "external_storage_registration_mismatch",
                "The external storage registration is inconsistent.", false);
    }

    private static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(503, "runtime_external_unavailable",
                "External Runtime provider is unavailable.", true);
    }

    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    private <T> T decode(String value, Class<T> type) {
        try {
            return json.readValue(value, type);
        } catch (JsonProcessingException | IllegalArgumentException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    private static RuntimeBrokerException conflict(String code) {
        return new RuntimeBrokerException(409, code, "External storage registration conflicts with existing ownership.", false);
    }
}
