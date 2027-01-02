package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

final class WorkspaceCreationRoots {
    static final String IMPORTED_PREFIX = "imported-";
    private final JdbcTemplate jdbc;
    private final Path base;
    private final Object baseKey;
    private final Path stateDirectory;
    private final WorkspaceLocalDirectories localDirectories;
    private static final ObjectMapper JSON = JsonMapper.builder().build();

    WorkspaceCreationRoots(JdbcTemplate jdbc, ManagedAgentSettings properties) {
        this.jdbc = jdbc;
        localDirectories = new WorkspaceLocalDirectories(properties);
        var broker = properties.getRuntimeBroker();
        stateDirectory = StringUtils.isBlank(broker.getStateDirectory()) ? null
                : Path.of(broker.getStateDirectory()).toAbsolutePath().normalize();
        String configured = broker.getWorkspaceCreationRoot();
        if (StringUtils.isBlank(configured)) {
            base = null;
            baseKey = null;
            return;
        }
        try {
            base = Path.of(configured);
            baseKey = directoryKey(base);
            for (var mount : broker.getWorkspaceMounts()) {
                rejectOverlap(base, Path.of(mount.root()).toRealPath());
            }
            if (StringUtils.isNotBlank(broker.getStateDirectory())) {
                Path state = Path.of(broker.getStateDirectory()).toAbsolutePath().normalize();
                rejectOverlap(base, Files.exists(state) ? state.toRealPath()
                        : state.getParent().toRealPath().resolve(state.getFileName()));
            }
            if (StringUtils.isNotBlank(broker.getWorkspaceCwd())) {
                rejectOverlap(base, Path.of(broker.getWorkspaceCwd()).toRealPath());
            }
        } catch (IOException error) {
            throw new IllegalStateException("Workspace creation root must be a canonical directory", error);
        }
    }

    boolean enabled() {
        return base != null;
    }

    Path resolve(String tenant, String storage, boolean pending) {
        Root root = registration(tenant, storage, pending);
        return root == null ? null : root.path();
    }

    Root registration(String tenant, String storage, boolean pending) {
        if (!managedStorage(storage)) {
            return null;
        }
        String key = storage.substring(storage.indexOf('-') + 1);
        var rows = jdbc.query(RECEIPTS + " = ? AND namespace = ? AND tenant_id = ?",
                (row, index) -> ManagedSchemaRows.read(row), key,
                ReceiptNamespace.WORKSPACE_CREATE.name(), tenant);
        return rows.size() == 1 ? registration(tenant, storage, pending, key, rows.getFirst()) : null;
    }

    private static final String RECEIPTS = "SELECT receipt_key, tenant_id, scope_kind, scope_id, idempotency_key, state,"
            + " result_json FROM ma_request_receipt WHERE receipt_key";

    private static boolean managedStorage(String storage) {
        return storage != null && storage.matches("(?:created|imported)-[a-f0-9]{64}");
    }

    Map<String, Path> listRoots(String tenant, List<String> storages) {
        List<String> keys = storages.stream().filter(WorkspaceCreationRoots::managedStorage)
                .map(storage -> storage.substring(storage.indexOf('-') + 1)).distinct().toList();
        if (keys.isEmpty()) {
            return Map.of();
        }
        List<String> arguments = new ArrayList<>(keys);
        arguments.add(ReceiptNamespace.WORKSPACE_CREATE.name());
        arguments.add(tenant);
        var rows = jdbc.query(RECEIPTS + " IN (" + AgentStoreRows.placeholders(keys.size())
                        + ") AND namespace = ? AND tenant_id = ?",
                (row, index) -> ManagedSchemaRows.read(row), arguments.toArray());
        Map<String, Map<String, Object>> receipts = new HashMap<>();
        rows.forEach(row -> receipts.put((String) row.get("receipt_key"), row));
        Map<String, Path> roots = new HashMap<>();
        for (String storage : storages) {
            if (!managedStorage(storage)) {
                continue;
            }
            String key = storage.substring(storage.indexOf('-') + 1);
            var row = receipts.get(key);
            if (row == null) {
                continue;
            }
            try {
                Root root = registration(tenant, storage, false, key, row);
                if (root != null) {
                    roots.put(storage, root.path());
                }
            } catch (RuntimeBrokerException unavailable) {
                // As in localTerminalCapable, an unreadable root only disables its own hint.
            }
        }
        return roots;
    }

    private Root registration(String tenant, String storage, boolean pending, String key, Map<String, Object> row) {
        if (!pending && "PENDING".equals(row.get("state"))) {
            return null;
        }
        if (!tenant.equals(row.get("tenant_id")) || !"ACTOR".equals(row.get("scope_kind"))
                || !("COMPLETED".equals(row.get("state"))
                        || pending && "PENDING".equals(row.get("state")))
                || !(row.get("scope_id") instanceof String scope)
                || !(row.get("idempotency_key") instanceof String idempotency)
                || !key.equals(ManagedSchemaKeys.receiptKey(ReceiptNamespace.WORKSPACE_CREATE,
                        tenant, ReceiptScope.ACTOR, scope, idempotency))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Details details = details((String) row.get("result_json"), key);
        if (!storage.equals(details.storageId())
                || !("workspace-" + key).equals(details.workspaceId())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        try {
            if (details.localRoot() != null) {
                Path root = Path.of(details.localRoot().root());
                localDirectories.requireStorageRoot(root);
                directoryKey(root);
                return new Root(root, details.localRoot());
            }
            if (!enabled()) {
                return null;
            }
            if (!Objects.equals(baseKey, directoryKey(base))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            Path tenantRoot = base.resolve(ManagedSchemaKeys.key(tenant));
            Path root = tenantRoot.resolve(key);
            directoryKey(tenantRoot);
            directoryKey(root);
            return new Root(root, null);
        } catch (IOException | ManagedAgentException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    Path cloneParent(String tenant, boolean prepare) {
        Path parent = tenantDirectory(tenant);
        try {
            if (prepare && createDirectory(parent) && !"Mac OS X".equals(System.getProperty("os.name"))) {
                Files.setLastModifiedTime(parent, FileTime.fromMillis(1));
            }
            directoryKey(parent);
            return parent;
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    private Path tenantDirectory(String tenant) {
        if (!enabled()) {
            throw WorkspaceExecutionStore.unavailable();
        }
        try {
            if (!Objects.equals(baseKey, directoryKey(base))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return base.resolve(ManagedSchemaKeys.key(tenant));
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    Path prepare(String tenant, String receiptKey) {
        if (!receiptKey.matches("[a-f0-9]{64}")) {
            throw WorkspaceExecutionStore.unavailable();
        }
        try {
            Path tenantRoot = tenantDirectory(tenant);
            createDirectory(tenantRoot);
            Path root = tenantRoot.resolve(receiptKey);
            createDirectory(root);
            if (!"Mac OS X".equals(System.getProperty("os.name"))) {
                // OpenJDK's native guard refuses birth time equal to mtime; this is our new owned root.
                Files.setLastModifiedTime(root, FileTime.fromMillis(1));
            }
            return root;
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    static boolean sharedStorage(String storage) {
        return storage != null && storage.matches("imported-[a-f0-9]{64}");
    }

    Path importedMetadataDirectory(String storage, boolean create) {
        if (!sharedStorage(storage) || stateDirectory == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        try {
            directoryKey(stateDirectory);
            Path imports = stateDirectory.resolve("imported-projects");
            Path metadata = imports.resolve(storage);
            if (create) {
                createDirectory(imports);
                createDirectory(metadata);
            } else {
                directoryKey(imports);
                directoryKey(metadata);
            }
            return metadata;
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    static boolean validDisplayName(String name) {
        return StringUtils.isNotBlank(name) && name.codePointCount(0, name.length()) <= 128
                && name.codePoints().noneMatch(Character::isISOControl);
    }

    static Details details(String resultJson, String receiptKey) {
        try {
            Details value = JSON.readValue(resultJson, Details.class);
            UUID.fromString(value.registrationId());
            if (!validDisplayName(value.displayName())
                    || !("workspace-" + receiptKey).equals(value.workspaceId())
                    || value.sourceWorkspaceId() == null && (!(("created-" + receiptKey).equals(value.storageId())
                            || (IMPORTED_PREFIX + receiptKey).equals(value.storageId()) && value.localRoot() != null)
                        || value.sourceGeneration() != null
                        || value.localRoot() == null && value.cwdRelative() != null
                        || value.localRoot() != null && (value.cwdRelative() == null
                            || !value.cwdRelative().equals(WorkspaceRelativePath.normalize(value.cwdRelative()))))
                    || value.sourceWorkspaceId() != null && (StringUtils.isBlank(value.sourceWorkspaceId())
                        || value.sourceGeneration() == null || value.sourceGeneration() < 1
                        || value.localRoot() != null || StringUtils.isBlank(value.storageId()) || value.cwdRelative() == null
                        || !value.cwdRelative().equals(WorkspaceRelativePath.normalize(value.cwdRelative())))) {
                throw new IllegalArgumentException();
            }
            if (value.localRoot() != null) {
                var identity = value.localRoot();
                Path root = Path.of(identity.root());
                if (!root.isAbsolute() || root.getParent() == null || !root.equals(root.normalize())
                        || StringUtils.isAnyBlank(identity.hostId(), identity.device(), identity.inode(), identity.birthTime())) {
                    throw new IllegalArgumentException();
                }
            }
            return value;
        } catch (IOException | RuntimeException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    private static boolean createDirectory(Path path) throws IOException {
        try {
            Files.createDirectory(path, PosixFilePermissions.asFileAttribute(
                    PosixFilePermissions.fromString("rwx------")));
        } catch (FileAlreadyExistsException existing) {
            directoryKey(path);
            return false;
        }
        directoryKey(path);
        return true;
    }

    private static Object directoryKey(Path root) throws IOException {
        var attributes = Files.readAttributes(root, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        if (!root.isAbsolute() || !root.equals(root.toRealPath())
                || !attributes.isDirectory() || attributes.fileKey() == null) {
            throw new IOException("Non-canonical Workspace creation directory");
        }
        return attributes.fileKey();
    }

    private static void rejectOverlap(Path left, Path right) {
        if (left.startsWith(right) || right.startsWith(left)) {
            throw new IllegalStateException("Workspace creation root must not overlap other roots or private state");
        }
    }

    record Root(Path path, StorageIdentityReader.Identity expectedIdentity) {}

    record Details(String workspaceId, String storageId, String displayName, String registrationId,
            String sourceWorkspaceId, Long sourceGeneration, String cwdRelative,
            @JsonInclude(JsonInclude.Include.NON_NULL) StorageIdentityReader.Identity localRoot) {
        Details(String workspaceId, String storageId, String displayName, String registrationId) {
            this(workspaceId, storageId, displayName, registrationId, null, null, null, null);
        }

        Details(String workspaceId, String storageId, String displayName, String registrationId,
                String sourceWorkspaceId, Long sourceGeneration, String cwdRelative) {
            this(workspaceId, storageId, displayName, registrationId, sourceWorkspaceId, sourceGeneration, cwdRelative, null);
        }
    }
}
