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
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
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
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    // Strict parsing (duplicate/unknown/trailing rejection) of operator requests
    // lives at the controller boundary. This mapper encodes/decodes payloads the
    // store produced itself, and tolerates unknown optional alias keys written by
    // newer builds — mirroring ExternalStorageRegistry.decodeRegistration — so a
    // capability update never wedges binds on a row this build can still read.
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
            boolean updated) {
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
            if (!jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND (storage_id = ? OR workspace_id = ?) LIMIT 1",
                    tenant, workspace, workspace).isEmpty()
                    || !jdbc.queryForList("SELECT 1 FROM ma_runtime_binding WHERE tenant_id = ? AND storage_id = ? LIMIT 1",
                    tenant, workspace).isEmpty()) {
                throw conflict("alias_conflict");
            }
            long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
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
            String receiptKey = ManagedSchemaKeys.receiptKey(NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey);
            Receipt receipt = new Receipt(receiptKey, "EXTERNAL", registration, now);
            ManagedReceipts.insert(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey,
                    digest, "REGISTER_EXTERNAL_STORAGE", null, null, null, "COMPLETED", null, null,
                    encode(receipt), now);
            return receipt;
        });
    }

    public CapabilityUpdateReceipt updateExternalStorageCapabilities(
            String tenant,
            String providerId,
            String storageId,
            boolean foregroundShellSupported) {
        if (tenant == null || !tenant.matches("[A-Za-z0-9._:-]{1,128}")
                || providerId == null || !providerId.matches("[A-Za-z0-9._-]{1,128}")
                || storageId == null || !storageId.matches("[A-Za-z0-9._-]{1,128}")) {
            throw new RuntimeBrokerException(400, "invalid_external_storage_capability_update",
                    "Invalid external storage capability update.", false);
        }
        WorkspaceStorageKindGuard.requireFreshTransaction();
        // Answer a no-op without taking the tenant-wide placement lock, like
        // registerExternalStorage's fast replay; the locked path re-validates.
        List<String> preReadRows = jdbc.query(
                "SELECT registration_json FROM ma_storage WHERE tenant_id = ? AND storage_id = ?"
                        + " AND storage_kind = 'EXTERNAL' AND registration_state = 'REGISTERED'",
                (rs, rowNum) -> rs.getString("registration_json"),
                tenant, storageId);
        if (preReadRows.isEmpty() || preReadRows.get(0) == null) {
            throw new RuntimeBrokerException(404, "external_storage_not_found",
                    "External storage registration was not found.", false);
        }
        ExternalStorageRegistration preRead = decode(preReadRows.get(0), ExternalStorageRegistration.class);
        if (!providerId.equals(preRead.identity().providerId())) {
            throw new RuntimeBrokerException(403, "external_storage_provider_mismatch",
                    "External storage provider does not match.", false);
        }
        if (Boolean.valueOf(foregroundShellSupported).equals(preRead.alias().foregroundShellSupported())) {
            return new CapabilityUpdateReceipt(storageId, providerId, foregroundShellSupported, false);
        }
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant, 10);
            List<String> rows = jdbc.query(
                    "SELECT registration_json FROM ma_storage WHERE tenant_id = ? AND storage_id = ?"
                            + " AND storage_kind = 'EXTERNAL' AND registration_state = 'REGISTERED'",
                    (rs, rowNum) -> rs.getString("registration_json"),
                    tenant, storageId);
            if (rows.isEmpty() || rows.get(0) == null) {
                throw new RuntimeBrokerException(404, "external_storage_not_found",
                        "External storage registration was not found.", false);
            }
            ExternalStorageRegistration current = decode(rows.get(0), ExternalStorageRegistration.class);
            if (!providerId.equals(current.identity().providerId())) {
                throw new RuntimeBrokerException(403, "external_storage_provider_mismatch",
                        "External storage provider does not match.", false);
            }
            if (Boolean.valueOf(foregroundShellSupported).equals(current.alias().foregroundShellSupported())) {
                return new CapabilityUpdateReceipt(storageId, providerId, foregroundShellSupported, false);
            }
            var alias = current.alias();
            var updated = new ExternalStorageRegistration(
                    current.identity(),
                    new ExternalStorageRegistration.StorageAlias(
                            alias.tenantWorkspaceId(),
                            alias.aliasPath(),
                            alias.mountRoot(),
                            alias.isolationClass(),
                            alias.privateOwnerActorId(),
                            alias.ownerSelfRecovery(),
                            foregroundShellSupported));
            long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
            int affected = jdbc.update(
                    "UPDATE ma_storage SET registration_json = ?, gmt_modified = ?"
                            + " WHERE tenant_id = ? AND storage_id = ? AND storage_kind = 'EXTERNAL'"
                            + " AND registration_state = 'REGISTERED'",
                    encode(updated), now, tenant, storageId);
            if (affected != 1) {
                throw new RuntimeBrokerException(409, "external_storage_conflict",
                        "External storage registration changed concurrently.", true);
            }
            return new CapabilityUpdateReceipt(storageId, providerId, foregroundShellSupported, true);
        });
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
