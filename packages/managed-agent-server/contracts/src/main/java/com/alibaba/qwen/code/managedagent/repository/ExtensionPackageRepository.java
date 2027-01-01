package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Operation;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Package;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Settings;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SettingsCommand;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceImport;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceOrigin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.StandaloneSkill;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

public interface ExtensionPackageRepository {
    @FunctionalInterface
    public interface Access {
        public void require(boolean write); }
    public List<Package> list(String tenant, String workspace);
    public Optional<Package> findLatestCatalogPackage(String tenant, String workspace, String extensionId);
    public Package get(String tenant, String workspace, Pin pin);
    public default Map<String, Package> getAll(String tenant, String workspace, List<Pin> pins) {
        Map<String, Package> result = new LinkedHashMap<>();
        for (Pin pin : pins) {
            result.put(pin.extensionId(), get(tenant, workspace, pin));
        }
        return result;
    }
    public boolean hasSettings(String tenant, String workspace, Pin pin);
    public record PackagePermissions(
            String publisherActorId,
            String sourceProviderId,
            String permissionDeclarationsJson) { }

    public default Operation preparePublish(String tenant, String actor, String workspace, String extensionId,
            String id, String digest, String operationId, String requestDigest, String encodedManifest, Access access) {
        return preparePublish(tenant, actor, workspace, extensionId, id, digest, operationId, requestDigest, encodedManifest, null, null, false, null, access);
    }
    public default Operation preparePublish(String tenant, String actor, String workspace, String extensionId,
            String id, String digest, String operationId, String requestDigest, String encodedManifest, SourceOrigin source, StandaloneSkill skill, boolean sessionDefault, Access access) {
        return preparePublish(tenant, actor, workspace, extensionId, id, digest, operationId, requestDigest, encodedManifest, source, skill, sessionDefault, null, access);
    }
    public Operation preparePublish(String tenant, String actor, String workspace, String extensionId,
            String id, String digest, String operationId, String requestDigest, String encodedManifest, SourceOrigin source, StandaloneSkill skill, boolean sessionDefault, String permissionDeclarationsJson, Access access);
    public default Optional<PackagePermissions> findPackagePermissions(String tenant, String workspace, Pin pin) {
        return Optional.empty();
    }
    public StandaloneSkill standaloneSkill(String tenant, String workspace, Pin pin);
    public Operation findOperation(String tenant, String actor, String workspace, String operationId, String requestDigest, Access access);
    public Package publication(String tenant, String workspace, Operation operation);
    public void prepareSourceImport(String tenant, String actor, String workspace, String operationId, String requestDigest, SourceImport command, Access access);
    public default Operation prepareSourceImportOrFindSettled(String tenant, String actor, String workspace,
            String operationId, String requestDigest, SourceImport command, Access access) {
        prepareSourceImport(tenant, actor, workspace, operationId, requestDigest, command, access);
        return findOperation(tenant, actor, workspace, operationId, requestDigest, access);
    }
    public SourceImport sourceImport(String tenant, String actor, String workspace, String operationId, Access access);
    public Operation finishPublish(String tenant, String actor, String workspace, String id,
            String digest, String operationId, long length, Operation operation, Access access);
    public Operation operation(String tenant, String actor, String workspace, String operationId, Access access);
    public Settings settings(String tenant, String actor, String workspace, String extensionId, Access access);
    public Operation saveSettings(String tenant, String actor, String workspace, String extensionId,
            String operationId, String requestDigest, SettingsCommand command, byte[] plaintext, Access access);
    public Map<String, String> settingsValues(String tenant, String workspace, String extensionId, long revision);
    public default Map<String, Map<String, String>> settingsValuesBatch(
            String tenant, String workspace, List<Pin> pins) {
        Map<String, Map<String, String>> result = new LinkedHashMap<>();
        for (Pin pin : pins) {
            if (pin.settingsRevision() != null) {
                result.put(pin.extensionId(), settingsValues(tenant, workspace, pin.extensionId(), pin.settingsRevision()));
            }
        }
        return result;
    }
}
