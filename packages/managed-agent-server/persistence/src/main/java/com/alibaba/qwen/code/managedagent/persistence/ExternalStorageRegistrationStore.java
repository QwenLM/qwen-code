package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.fasterxml.jackson.core.JsonProcessingException;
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
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    // Strict parsing (duplicate/unknown/trailing rejection) lives at the controller
    // boundary; this mapper only encodes/decodes payloads this store produced itself.
    private final ObjectMapper json = new ObjectMapper();

    public ExternalStorageRegistrationStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.transaction.setTimeout(10);
    }

    public record Receipt(String registrationId, String storageKind,
            ExternalStorageRegistration registration, long registeredAt) {
    }

    public Receipt registerExternalStorage(String tenant, String idempotencyKey,
            ExternalStorageRegistration registration) {
        if (tenant == null || !tenant.matches("[A-Za-z0-9._:-]{1,128}")
                || idempotencyKey == null || !idempotencyKey.matches("[A-Za-z0-9._:-]{1,128}")
                || registration == null) {
            throw new RuntimeBrokerException(400, "invalid_external_storage_registration",
                    "Invalid external storage registration.", false);
        }
        WorkspaceStorageKindGuard.requireFreshTransaction();
        String encoded = encode(registration);
        String digest = ManagedSchemaKeys.key(encoded);
        String workspace = registration.alias().tenantWorkspaceId();
        String physical = registration.identity().ownerKey();
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant, 10);
            // Operator registration is infrequent. Serialize its cross-tenant alias check with a
            // deliberate GLOBAL lock row (not a tenant) in tenant-keyed ma_tenant_guard.
            WorkspaceStorageKindGuard.lockDomain(jdbc, "external-storage-registration/1", 10);
            var prior = ManagedReceipts.find(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT,
                    tenant, idempotencyKey, true);
            if (prior != null) {
                if (!digest.equals(prior.requestDigest())) {
                    throw conflict("idempotency_conflict");
                }
                return decode(prior.resultJson(), Receipt.class);
            }
            if (!jdbc.queryForList("SELECT 1 FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                    tenant, workspace).isEmpty()
                    || !jdbc.queryForList("SELECT workspace_id FROM ma_workspace WHERE tenant_id = ? AND (storage_id = ? OR workspace_id = ?)",
                    tenant, workspace, workspace).isEmpty()
                    || !jdbc.queryForList("SELECT binding_id FROM ma_runtime_binding WHERE tenant_id = ? AND storage_id = ?",
                    tenant, workspace).isEmpty()
                    || !jdbc.queryForList("SELECT physical_id FROM ma_storage_owner WHERE physical_id = ?",
                    ManagedSchemaKeys.identity(physical)).isEmpty()) {
                throw conflict("alias_conflict");
            }
            for (String saved : jdbc.queryForList("SELECT registration_json FROM ma_storage WHERE storage_kind = 'EXTERNAL'", String.class)) {
                var other = decode(saved, ExternalStorageRegistration.class);
                if (registration.alias().aliasPath().equals(other.alias().aliasPath())) {
                    throw conflict("alias_conflict");
                }
            }
            try {
                jdbc.update("INSERT INTO ma_storage_owner (physical_id, tenant_id, storage_id,"
                        + " storage_kind, mount_root, mount_revision) VALUES (?, ?, ?, 'EXTERNAL', ?, ?)",
                        ManagedSchemaKeys.identity(physical), tenant, workspace,
                        registration.alias().mountRoot(), registration.identity().registrationRevision());
                jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                        + " storage_kind, registration_state, registration_revision, registration_json, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, 'EXTERNAL', 'REGISTERED', ?, ?, " + ManagedSchemaTime.SQL_NOW
                        + ", " + ManagedSchemaTime.SQL_NOW + ")",
                        tenant, workspace, ManagedSchemaKeys.identity(physical),
                        registration.identity().registrationRevision(), encoded);
            } catch (DuplicateKeyException duplicate) {
                // The global lock serializes registration, so the pre-checks above
                // win first; translate any residual duplicate-key race (or a lock
                // bypass) into the contract 409 instead of leaking a 500.
                throw conflict("alias_conflict");
            }
            long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
            String receiptKey = ManagedSchemaKeys.receiptKey(NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey);
            Receipt receipt = new Receipt(receiptKey, "EXTERNAL", registration, now);
            ManagedReceipts.insert(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey,
                    digest, "REGISTER_EXTERNAL_STORAGE", null, null, null, "COMPLETED", null, null, now);
            jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE receipt_key = ?", encode(receipt), receiptKey);
            return receipt;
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
        // Storage lookups are de-hashed: (tenant_id, storage_id) is the unique
        // business key of ma_storage, and ownerKey is a canonical ref string
        // written to physical_id as bytes, as on the EXTERNAL path.
        String ownerKey = registered.ownerKey();
        String encoded = encode(Map.of("kind", "ephemeral", "tenantId", tenant,
                "providerId", registration.providerId(), "workspaceId", workspace,
                "mountRoot", registration.mountRoot(),
                "registrationRevision", registration.registrationRevision()));
        String digest = ManagedSchemaKeys.key("ephemeral-workspace-registration/1", tenant,
                registration.providerId(), workspace, registration.mountRoot(),
                Long.toString(registration.registrationRevision()));
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant, 10);
            var prior = ManagedReceipts.find(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT,
                    tenant, idempotencyKey, true);
            if (prior != null) {
                if (!digest.equals(prior.requestDigest())) {
                    throw conflict("idempotency_conflict");
                }
                return;
            }
            if (!jdbc.queryForList("SELECT 1 FROM ma_storage WHERE tenant_id = ? AND storage_id = ?",
                            tenant, workspace).isEmpty()
                    || !jdbc.queryForList("SELECT workspace_id FROM ma_workspace WHERE tenant_id = ?"
                            + " AND (storage_id = ? OR workspace_id = ?)",
                            tenant, workspace, workspace).isEmpty()
                    || !jdbc.queryForList("SELECT binding_id FROM ma_runtime_binding WHERE tenant_id = ? AND storage_id = ?",
                            tenant, workspace).isEmpty()
                    || !jdbc.queryForList("SELECT physical_id FROM ma_storage_owner WHERE physical_id = ?",
                            ManagedSchemaKeys.identity(ownerKey)).isEmpty()) {
                throw conflict("alias_conflict");
            }
            jdbc.update("INSERT INTO ma_storage_owner (physical_id, tenant_id, storage_id,"
                            + " storage_kind, mount_root, mount_revision)"
                            + " VALUES (?, ?, ?, 'EPHEMERAL', ?, ?)",
                    ManagedSchemaKeys.identity(ownerKey), tenant, workspace, registration.mountRoot(),
                    registration.registrationRevision());
            jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                            + " storage_kind, registration_state, registration_revision, registration_json,"
                            + " gmt_create, gmt_modified)"
                            + " VALUES (?, ?, ?, 'EPHEMERAL', 'REGISTERED', ?, ?, "
                            + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                    tenant, workspace, ManagedSchemaKeys.identity(ownerKey),
                    registration.registrationRevision(), encoded);
            long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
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
        return Optional.of(registration);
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
                                row.getString("physical_id"), row.getString("mount_root"),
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
                    registered.tenantWorkspaceId()));
        }
        return result;
    }

    private record StoredRegistration(String storageId, String encodedRegistration,
            Number registrationRevision, String physicalKey, String mountRoot, String storageKind) {
    }

    record RegistrationState(boolean current, String providerId, String tenantWorkspaceId) {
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
