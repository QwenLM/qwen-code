package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Manifest;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Operation;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Package;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Settings;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SettingsCommand;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceImport;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceOrigin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.StandaloneSkill;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.TreeMap;

@Repository
public class JdbcExtensionPackageRepository implements ExtensionPackageRepository {
    static final int MAX_PERMISSION_DECLARATIONS_BYTES = 16_777_215;
    private static final TypeReference<Map<String, String>> SETTINGS = new TypeReference<>() { };
    private static final TypeReference<List<String>> KEYS = new TypeReference<>() { };
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final TransactionTemplate readTransaction;
    private final ObjectMapper json;
    private final SecretProtector secrets;
    public JdbcExtensionPackageRepository(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json, ObjectProvider<SecretProtector> secrets) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.readTransaction = new TransactionTemplate(manager);
        this.readTransaction.setReadOnly(true);
        this.readTransaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.json = json;
        this.secrets = secrets.getIfAvailable();
    }
    public Operation preparePublish(String tenant, String actor, String workspace, String extensionId,
            String id, String digest, String operationId, String requestDigest, String encodedManifest, SourceOrigin source, StandaloneSkill skill, boolean sessionDefault, String permissionDeclarationsJson, Access access) {
        if (permissionDeclarationsJson != null
                && permissionDeclarationsJson.getBytes(StandardCharsets.UTF_8).length
                        > MAX_PERMISSION_DECLARATIONS_BYTES) {
            throw new ManagedAgentException(
                    400,
                    "extension_permission_declarations_too_large",
                    "Extension permission declarations exceed the maximum size.");
        }
        return transaction.execute(status -> {
            lockWorkspace(tenant, actor, workspace, access);
            Operation existing = existingOperation(tenant, actor, workspace, operationId, requestDigest, access);
            if (existing != null) {
                Package saved = publication(tenant, workspace, existing);
                if (!digest.equals(existing.packageDigest()) || !decode(encodedManifest, Manifest.class).equals(saved.manifest())
                        || !Objects.equals(source, saved.source())) {
                    throw new ManagedAgentException(409, "extension_source_changed", "The prepared extension no longer matches the original publication.");
                }
                return existing;
            }
            record Binding(SourceOrigin source, Manifest manifest, long revision, String digest, String state, boolean listed, String metadata) { }
            var manifest = decode(encodedManifest, Manifest.class);
            var bindings = jdbc.query("SELECT source_json, manifest_json, package_revision, package_digest, state, is_catalog_listed, standalone_skill_json"
                            + " FROM ma_extension_package WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ? ORDER BY package_revision",
                    (row, index) -> new Binding(decodeSource(row.getString(1)), decode(row.getString(2), Manifest.class),
                            row.getLong(3), row.getString(4), row.getString(5), row.getBoolean(6), row.getString(7)),
                    tenant, workspace, id);
            for (var binding : bindings) {
                SourceOrigin previous = binding.source();
                if ((previous == null) != (source == null)
                        || previous != null && (!sameResource(previous, source)
                        || previous.reference().revision().equals(source.reference().revision())
                        && !previous.sourceDigest().equals(source.sourceDigest()))) {
                    throw new ManagedAgentException(409, "extension_source_conflict", "Extension source bindings and revision contents are immutable.");
                }
                if (!binding.manifest().name().equals(manifest.name())) {
                    throw new ManagedAgentException(409, "extension_namespace_conflict", "An update must retain the package namespace.");
                }
            }
            if (sessionDefault) {
                for (var binding : bindings) {
                    boolean published = "PUBLISHED".equals(binding.state());
                    if ((published || !binding.listed()) && source.equals(binding.source())
                            && manifest.equals(binding.manifest()) && digest.equals(binding.digest())
                            && Objects.equals(skill, binding.metadata() == null ? null : decode(binding.metadata(), StandaloneSkill.class))) {
                        String state = published ? "settled" : "pending";
                        insertOperation(tenant, actor, workspace, operationId, id, "publish", binding.revision(), digest, requestDigest, state);
                        return new Operation(operationId, id, "publish", state, binding.revision(), digest);
                    }
                }
            }
            if (extensionId != null) {
                requireExtension(tenant, workspace, id);
            } else if (bindings.isEmpty() && jdbc.queryForObject("SELECT COUNT(DISTINCT extension_id) FROM ma_extension_package WHERE tenant_id = ? AND workspace_id = ?",
                    Long.class, tenant, workspace) >= 256) {
                throw new ManagedAgentException(409, "extension_catalog_too_large",
                        "The Workspace extension catalog is limited to 256 extensions.");
            }
            long revision = nextPackageRevision(tenant, workspace, id);
            jdbc.update("INSERT INTO ma_extension_package (tenant_id, workspace_id, extension_id,"
                            + " package_revision, package_digest, manifest_json, source_json, standalone_skill_json,"
                            + " publisher_actor_id, permission_declarations_json, is_catalog_listed, byte_length, state, gmt_create)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'PREPARING', " + ManagedSchemaTime.SQL_NOW + ")",
                    tenant, workspace, id, revision,
                    digest, encodedManifest, source == null ? null : encode(source), skill == null ? null : encode(skill),
                    actor, permissionDeclarationsJson, !sessionDefault);
            insertOperation(tenant, actor, workspace, operationId, id, "publish", revision, digest, requestDigest, "pending");
            return new Operation(operationId, id, "publish", "pending", revision, digest);
        });
    }

    public Operation findOperation(String tenant, String actor, String workspace, String operationId, String requestDigest, Access access) {
        access.require(false);
        return existingOperation(tenant, actor, workspace, operationId, requestDigest, access);
    }

    @Override
    public void prepareSourceImport(String tenant, String actor, String workspace, String operationId,
            String requestDigest, SourceImport command, Access access) {
        prepareSourceImportOrFindSettled(tenant, actor, workspace, operationId, requestDigest, command, access);
    }

    @Override
    public Operation prepareSourceImportOrFindSettled(String tenant, String actor, String workspace,
            String operationId, String requestDigest, SourceImport command, Access access) {
        return transaction.execute(status -> {
            lockWorkspace(tenant, actor, workspace, access);
            Operation existingOp = existingOperation(tenant, actor, workspace, operationId, requestDigest, write -> {});
            if (existingOp != null && "settled".equals(existingOp.state())) {
                return existingOp;
            }
            var existing = jdbc.queryForList("SELECT request_digest FROM ma_extension_source_import"
                            + " WHERE tenant_id = ? AND workspace_id = ? AND operation_id = ?",
                    String.class, tenant, workspace, operationId);
            if (!existing.isEmpty()) {
                if (!requestDigest.equals(existing.getFirst())) {
                    throw new ManagedAgentException(409, "idempotency_conflict", "The source import key was used for another request.");
                }
                return existingOp;
            }
            jdbc.update("INSERT INTO ma_extension_source_import (tenant_id, workspace_id, actor_id, operation_id,"
                            + " request_digest, request_json, gmt_create) VALUES (?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                    tenant, workspace, actor, operationId, requestDigest, encode(command));
            return existingOp;
        });
    }

    public SourceImport sourceImport(String tenant, String actor, String workspace, String operationId, Access access) {
        access.require(false);
        var rows = jdbc.queryForList("SELECT request_json FROM ma_extension_source_import"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND operation_id = ? AND actor_id = ?",
                String.class, tenant, workspace, operationId, actor);
        if (rows.size() != 1) {
            throw missing();
        }
        return decode(rows.getFirst(), SourceImport.class);
    }

    public Package publication(String tenant, String workspace, Operation operation) {
        var rows = jdbc.query("SELECT manifest_json, byte_length, source_json FROM ma_extension_package"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ? AND package_revision = ? AND package_digest = ?",
                (row, index) -> new Package(new Pin(operation.extensionId(), operation.revision(), operation.packageDigest(), null),
                        decode(row.getString(1), Manifest.class), row.getLong(2), decodeSource(row.getString(3))),
                tenant, workspace, operation.extensionId(), operation.revision(), operation.packageDigest());
        if (rows.size() != 1) {
            throw missing();
        }
        return rows.getFirst();
    }

    private static boolean sameResource(SourceOrigin left, SourceOrigin right) {
        return left.reference().providerId().equals(right.reference().providerId())
                && left.reference().kind().equals(right.reference().kind())
                && left.reference().resourceId().equals(right.reference().resourceId());
    }

    private SourceOrigin decodeSource(String value) {
        if (value == null) {
            return null;
        }
        SourceOrigin source = decode(value, SourceOrigin.class);
        if (source == null || source.reference() == null || source.sourceDigest() == null
                || !source.sourceDigest().matches("[a-f0-9]{64}") || source.requestDigest() == null
                || !source.requestDigest().matches("[a-f0-9]{64}")) {
            throw new ManagedAgentException(409, "extension_source_corrupt", "Saved extension source cannot be verified.");
        }
        return source;
    }

    public Operation finishPublish(String tenant, String actor, String workspace, String id,
            String digest, String operationId, long length, Operation operation, Access access) {
        return transaction.execute(status -> {
            lockWorkspace(tenant, actor, workspace, access);
            jdbc.update("UPDATE ma_extension_package SET state = 'PUBLISHED', byte_length = ?"
                            + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ? AND package_revision = ?",
                    length, tenant, workspace, id, operation.revision());
            jdbc.update("UPDATE ma_extension_operation SET state = 'settled'"
                            + " WHERE tenant_id = ? AND workspace_id = ? AND operation_id = ?",
                    tenant, workspace, operationId);
            return new Operation(operationId, id, "publish", "settled", operation.revision(), digest);
        });
    }

    public Operation saveSettings(String tenant, String actor, String workspace, String extensionId,
            String operationId, String requestDigest, SettingsCommand command, byte[] plaintext, Access access) {
        return transaction.execute(status -> {
            lockWorkspace(tenant, actor, workspace, access);
            requireExtension(tenant, workspace, extensionId);
            Operation existing = existingOperation(tenant, actor, workspace, operationId, requestDigest, access);
            if (existing != null) {
                if (!settingsValues(tenant, workspace, extensionId, existing.revision()).equals(command.values())) {
                    throw new ManagedAgentException(409, "idempotency_conflict",
                            "The extension operation key was used for another request.");
                }
                return existing;
            }
            long current = settings(tenant, actor, workspace, extensionId, access).settingsRevision();
            if (command.expectedRevision() != current) {
                throw new ManagedAgentException(409, "extension_settings_revision_conflict",
                        "Extension settings changed. Refresh before applying settings.");
            }
            if (secrets == null) {
                throw new ManagedAgentException(409, "extension_settings_unavailable",
                        "Encrypted extension settings are unavailable.");
            }
            long revision = current + 1;
            ProtectedSecret protectedValues = secrets.protect(settingsContext(tenant, workspace, extensionId, revision), plaintext);
            jdbc.update("INSERT INTO ma_extension_settings (tenant_id, workspace_id, extension_id,"
                            + " settings_revision, encryption_key_id, encrypted_values, configured_keys_json, gmt_create)"
                            + " VALUES (?, ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                    tenant, workspace,
                    extensionId, revision, protectedValues.getKeyId(), protectedValues.getCiphertext(),
                    encode(new ArrayList<>(new TreeMap<>(command.values()).keySet())));
            insertOperation(tenant, actor, workspace, operationId, extensionId, "settings", revision, null,
                    requestDigest, "settled");
            return new Operation(operationId, extensionId, "settings", "settled", revision, null);
        });
    }

    public Operation operation(String tenant, String actor, String workspace, String operationId, Access access) {
        access.require(false);
        var rows = jdbc.query("SELECT extension_id, operation_kind, state, revision, package_digest"
                        + " FROM ma_extension_operation WHERE tenant_id = ? AND workspace_id = ? AND operation_id = ? AND actor_id = ?",
                (row, index) -> new Operation(operationId, row.getString(1), row.getString(2), row.getString(3),
                        row.getLong(4), row.getString(5)), tenant, workspace, operationId, actor);
        if (rows.size() != 1) {
            throw missing();
        }
        return rows.getFirst();
    }

    public Settings settings(String tenant, String actor, String workspace, String extensionId, Access access) {
        access.require(false);
        requireExtension(tenant, workspace, extensionId);
        var rows = jdbc.query("SELECT settings_revision, configured_keys_json FROM ma_extension_settings"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ? ORDER BY settings_revision DESC LIMIT 1",
                (row, index) -> new Settings(row.getLong(1), readKeys(row.getString(2))), tenant, workspace, extensionId);
        return rows.isEmpty() ? new Settings(0, List.of()) : rows.getFirst();
    }

    public Map<String, String> settingsValues(String tenant, String workspace, String extensionId, long revision) {
        var rows = jdbc.query("SELECT encryption_key_id, encrypted_values FROM ma_extension_settings"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ? AND settings_revision = ?",
                (row, index) -> new ProtectedSecret(row.getString(1), row.getString(2)), tenant, workspace, extensionId, revision);
        if (rows.size() != 1) {
            throw missing();
        }
        if (secrets == null) {
            throw new ManagedAgentException(409, "extension_settings_unavailable",
                    "Encrypted extension settings are unavailable.");
        }
        byte[] plaintext = secrets.unprotect(settingsContext(tenant, workspace, extensionId, revision), rows.getFirst());
        try {
            return Map.copyOf(json.readValue(plaintext, SETTINGS));
        } catch (IOException invalid) {
            throw new IllegalStateException("Invalid saved extension settings", invalid);
        }
    }

    @Override
    public Map<String, Map<String, String>> settingsValuesBatch(
            String tenant, String workspace, List<Pin> pins) {
        List<Pin> withSettings = pins.stream().filter(pin -> pin.settingsRevision() != null).toList();
        if (withSettings.isEmpty()) {
            return Map.of();
        }
        if (withSettings.size() == 1) {
            Pin only = withSettings.getFirst();
            return Map.of(only.extensionId(),
                    settingsValues(tenant, workspace, only.extensionId(), only.settingsRevision()));
        }
        String predicates = String.join(" OR ", Collections.nCopies(
                withSettings.size(), "(extension_id = ? AND settings_revision = ?)"));
        List<Object> args = new ArrayList<>(withSettings.size() * 2 + 2);
        args.add(tenant);
        args.add(workspace);
        for (Pin pin : withSettings) {
            args.add(pin.extensionId());
            args.add(pin.settingsRevision());
        }
        Map<String, ProtectedSecret> byKey = new HashMap<>();
        jdbc.query("SELECT extension_id, settings_revision, encryption_key_id, encrypted_values"
                        + " FROM ma_extension_settings WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND (" + predicates + ")",
                row -> {
                    byKey.put(row.getString(1) + "\0" + row.getLong(2),
                            new ProtectedSecret(row.getString(3), row.getString(4)));
                },
                args.toArray());
        Map<String, Map<String, String>> result = new LinkedHashMap<>();
        for (Pin pin : withSettings) {
            ProtectedSecret secret = byKey.get(pin.extensionId() + "\0" + pin.settingsRevision());
            if (secret == null) {
                throw missing();
            }
            if (secrets == null) {
                throw new ManagedAgentException(409, "extension_settings_unavailable",
                        "Encrypted extension settings are unavailable.");
            }
            byte[] plaintext = secrets.unprotect(
                    settingsContext(tenant, workspace, pin.extensionId(), pin.settingsRevision()), secret);
            try {
                result.put(pin.extensionId(), Map.copyOf(json.readValue(plaintext, SETTINGS)));
            } catch (IOException invalid) {
                throw new IllegalStateException("Invalid saved extension settings", invalid);
            }
        }
        return result;
    }

    private void lockWorkspace(String tenant, String actor, String workspace, Access access) {
        var states = jdbc.queryForList("SELECT state FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ? FOR UPDATE",
                String.class, tenant, workspace);
        access.require(true);
        if (states.size() != 1 || !"ACTIVE".equals(states.getFirst())) {
            throw new ManagedAgentException(409, "workspace_unavailable", "Workspace is not active.");
        }
    }

    private void requireExtension(String tenant, String workspace, String extensionId) {
        requireId(extensionId);
        Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_package WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND extension_id = ? AND state = 'PUBLISHED'", Integer.class, tenant, workspace, extensionId);
        if (count == null || count == 0) {
            throw missing();
        }
    }

    private long nextPackageRevision(String tenant, String workspace, String extensionId) {
        Long maximum = jdbc.queryForObject("SELECT COALESCE(MAX(package_revision), 0) FROM ma_extension_package"
                + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ?", Long.class, tenant, workspace, extensionId);
        return (maximum == null ? 0 : maximum) + 1;
    }

    private Operation existingOperation(String tenant, String actor, String workspace, String operationId, String digest, Access access) {
        record ExistingRow(String actorId, String requestDigest, Operation operation) { }
        var rows = jdbc.query("SELECT actor_id, request_digest, extension_id, operation_kind, state, revision, package_digest"
                        + " FROM ma_extension_operation WHERE tenant_id = ? AND workspace_id = ? AND operation_id = ?",
                (row, index) -> new ExistingRow(row.getString(1), row.getString(2),
                        new Operation(operationId, row.getString(3), row.getString(4), row.getString(5),
                                row.getLong(6), row.getString(7))),
                tenant, workspace, operationId);
        if (rows.isEmpty()) {
            return null;
        }
        ExistingRow existing = rows.getFirst();
        if (!digest.equals(existing.requestDigest())) {
            throw new ManagedAgentException(409, "idempotency_conflict",
                    "The extension operation key was used for another request.");
        }
        access.require(false);
        if (!actor.equals(existing.actorId())) {
            throw missing();
        }
        return existing.operation();
    }

    private void insertOperation(String tenant, String actor, String workspace, String operationId, String extensionId,
            String kind, long revision, String packageDigest, String requestDigest, String state) {
        jdbc.update("INSERT INTO ma_extension_operation (tenant_id, workspace_id, actor_id,"
                        + " operation_id, extension_id, operation_kind, revision, package_digest, request_digest, state, gmt_create)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                tenant, workspace, actor, operationId, extensionId, kind, revision, packageDigest, requestDigest, state);
    }

    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (IOException error) {
            throw new IllegalStateException("Cannot encode extension record", error);
        }
    }

    private <T> T decode(String value, Class<T> type) {
        try {
            return json.readValue(value, type);
        } catch (IOException error) {
            throw new IllegalStateException("Invalid saved extension record", error);
        }
    }

    private List<String> readKeys(String value) {
        try {
            return json.readValue(value, KEYS);
        } catch (IOException error) {
            throw new IllegalStateException("Invalid saved extension settings keys", error);
        }
    }

    private static String settingsKey(String tenant, String workspace, String id, long revision) {
        return ManagedSchemaKeys.key("extension-settings", tenant, workspace, id, Long.toString(revision));
    }

    private static String settingsContext(String tenant, String workspace, String id, long revision) {
        return "managed-extension-settings:" + settingsKey(tenant, workspace, id, revision);
    }

    private static void requireId(String id) {
        if (id == null || !id.matches("ext_[a-f0-9-]{36}")) {
            throw invalid();
        }
    }

    private static void requireDigest(String digest) {
        if (digest == null || !digest.matches("[a-f0-9]{64}")) {
            throw invalid();
        }
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Invalid extension package request.");
    }

    private static ManagedAgentException missing() {
        return new ManagedAgentException(404, "extension_package_not_found", "Extension package was not found.");
    }

    public Package get(String tenant, String workspace, Pin pin) {
        requireId(pin.extensionId());
        requireDigest(pin.packageDigest());
        if (pin.packageRevision() < 1 || pin.packageRevision() > 9_007_199_254_740_991L
                || pin.settingsRevision() != null && (pin.settingsRevision() < 1 || pin.settingsRevision() > 9_007_199_254_740_991L)) {
            throw invalid();
        }
        var rows = jdbc.query("SELECT manifest_json, byte_length, source_json FROM ma_extension_package"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ? AND package_revision = ? AND package_digest = ? AND state = 'PUBLISHED'",
                (row, index) -> new Package(pin, decode(row.getString(1), Manifest.class), row.getLong(2), decodeSource(row.getString(3))),
                tenant, workspace, pin.extensionId(), pin.packageRevision(), pin.packageDigest());
        if (rows.size() != 1) {
            throw missing();
        }
        return rows.getFirst();
    }

    @Override
    public Map<String, Package> getAll(String tenant, String workspace, List<Pin> pins) {
        if (pins.isEmpty()) {
            return Map.of();
        }
        if (pins.size() == 1) {
            Pin only = pins.getFirst();
            return Map.of(only.extensionId(), get(tenant, workspace, only));
        }
        for (Pin pin : pins) {
            requireId(pin.extensionId());
            requireDigest(pin.packageDigest());
            if (pin.packageRevision() < 1 || pin.packageRevision() > 9_007_199_254_740_991L
                    || pin.settingsRevision() != null
                            && (pin.settingsRevision() < 1 || pin.settingsRevision() > 9_007_199_254_740_991L)) {
                throw invalid();
            }
        }
        String predicates = String.join(" OR ", Collections.nCopies(
                pins.size(), "(extension_id = ? AND package_revision = ? AND package_digest = ?)"));
        List<Object> args = new ArrayList<>(pins.size() * 3 + 2);
        args.add(tenant);
        args.add(workspace);
        for (Pin pin : pins) {
            args.add(pin.extensionId());
            args.add(pin.packageRevision());
            args.add(pin.packageDigest());
        }
        record Row(String manifestJson, long byteLength, String sourceJson) { }
        Map<String, Row> byKey = new HashMap<>();
        jdbc.query("SELECT extension_id, package_revision, package_digest, manifest_json, byte_length, source_json"
                        + " FROM ma_extension_package WHERE tenant_id = ? AND workspace_id = ?"
                        + " AND state = 'PUBLISHED' AND (" + predicates + ")",
                row -> {
                    byKey.put(row.getString(1) + "\0" + row.getLong(2) + "\0" + row.getString(3),
                            new Row(row.getString(4), row.getLong(5), row.getString(6)));
                },
                args.toArray());
        Map<String, Package> result = new LinkedHashMap<>();
        for (Pin pin : pins) {
            Row found = byKey.get(pin.extensionId() + "\0" + pin.packageRevision() + "\0" + pin.packageDigest());
            if (found == null) {
                throw missing();
            }
            result.put(pin.extensionId(), new Package(pin, decode(found.manifestJson(), Manifest.class),
                    found.byteLength(), decodeSource(found.sourceJson())));
        }
        return result;
    }

    public StandaloneSkill standaloneSkill(String tenant, String workspace, Pin pin) {
        var rows = jdbc.query("SELECT standalone_skill_json FROM ma_extension_package"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ? AND package_revision = ?"
                        + " AND package_digest = ? AND state = 'PUBLISHED' AND standalone_skill_json IS NOT NULL",
                (row, index) -> decode(row.getString(1), StandaloneSkill.class),
                tenant, workspace, pin.extensionId(), pin.packageRevision(), pin.packageDigest());
        return rows.isEmpty() ? null : rows.getFirst();
    }

    @Override
    public Optional<PackagePermissions> findPackagePermissions(String tenant, String workspace, Pin pin) {
        if (pin == null || pin.extensionId() == null || pin.packageDigest() == null
                || pin.packageRevision() < 1 || pin.packageRevision() > 9_007_199_254_740_991L) {
            return Optional.empty();
        }
        var rows = jdbc.query("SELECT publisher_actor_id, source_json, permission_declarations_json FROM ma_extension_package"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ? AND package_revision = ?"
                        + " AND package_digest = ? AND state = 'PUBLISHED'",
                (row, index) -> {
                    SourceOrigin source = decodeSource(row.getString(2));
                    String providerId = source == null || source.reference() == null ? null : source.reference().providerId();
                    return new PackagePermissions(row.getString(1), providerId, row.getString(3));
                },
                tenant, workspace, pin.extensionId(), pin.packageRevision(), pin.packageDigest());
        return rows.size() == 1 ? Optional.of(rows.getFirst()) : Optional.empty();
    }

    public Optional<Package> findLatestCatalogPackage(String tenant, String workspace, String extensionId) {
        return readTransaction.execute(status -> {
            var ids = jdbc.queryForList("SELECT DISTINCT extension_id FROM ma_extension_package WHERE tenant_id = ?"
                            + " AND workspace_id = ? AND state = 'PUBLISHED' AND is_catalog_listed = TRUE LIMIT 257",
                    String.class, tenant, workspace);
            if (ids.size() > 256) {
                throw new ManagedAgentException(409, "extension_catalog_too_large",
                        "The Workspace extension catalog exceeds 256 extensions.");
            }
            return jdbc.query("SELECT package_revision, package_digest, manifest_json, byte_length, source_json"
                            + " FROM ma_extension_package WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ?"
                            + " AND state = 'PUBLISHED' AND is_catalog_listed = TRUE ORDER BY package_revision DESC LIMIT 1",
                    (row, index) -> new Package(new Pin(extensionId, row.getLong(1), row.getString(2), null),
                            decode(row.getString(3), Manifest.class), row.getLong(4), decodeSource(row.getString(5))),
                    tenant, workspace, extensionId).stream().findFirst();
        });
    }

    public List<Package> list(String tenant, String workspace) {
        var packages = jdbc.query("SELECT p.extension_id, p.package_revision, p.package_digest, p.manifest_json, p.byte_length, p.source_json"
                        + " FROM ma_extension_package p WHERE p.tenant_id = ? AND p.workspace_id = ? AND p.state = 'PUBLISHED' AND p.is_catalog_listed = TRUE"
                        + " AND p.package_revision = (SELECT MAX(v.package_revision) FROM ma_extension_package v"
                        + " WHERE v.tenant_id = p.tenant_id AND v.workspace_id = p.workspace_id AND v.extension_id = p.extension_id AND v.state = 'PUBLISHED' AND v.is_catalog_listed = TRUE)"
                        + " ORDER BY extension_id, package_revision DESC LIMIT 257",
                (row, index) -> new Package(new Pin(row.getString(1), row.getLong(2), row.getString(3), null),
                        decode(row.getString(4), Manifest.class), row.getLong(5), decodeSource(row.getString(6))), tenant, workspace);
        if (packages.size() > 256) {
            throw new ManagedAgentException(409, "extension_catalog_too_large",
                    "The Workspace extension catalog exceeds 256 extensions.");
        }
        return packages;
    }

    public boolean hasSettings(String tenant, String workspace, Pin pin) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_extension_settings"
                        + " WHERE tenant_id = ? AND workspace_id = ? AND extension_id = ? AND settings_revision = ?",
                Long.class, tenant, workspace, pin.extensionId(), pin.settingsRevision()) == 1;
    }
}
