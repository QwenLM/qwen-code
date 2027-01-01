package com.alibaba.qwen.code.managedagent.contracts.extensions;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Package;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;

import java.io.IOException;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public interface ExtensionPackages {
    public interface Selection {
        default List<ManagedExtensionPackages.StandaloneSkill> standaloneSkills() { return List.of(); }
        default boolean hasAgents() { return false; }
    }
    default boolean hasSkillCatalog() { return false; }
    /** Whether a default Skill import can succeed for this actor and Workspace. */
    default boolean defaultImportsSupported(String tenant, String actor, String workspace) { return false; }
    default List<Pin> defaultSkillPins(String tenant, String actor, String workspace, String requestId) { return List.of(); }
    default boolean requiresSkillAllowedToolsCapability(String tenant, String workspace, List<Pin> pins) { return false; }
    default boolean requiresMcpTrustCapability(String tenant, String workspace, List<Pin> pins) { return false; }
    default boolean requiresSubagentApprovalModeCapability(String tenant, String workspace, List<Pin> pins) { return false; }
    default String resolveSubagentMaxApprovalMode(
            String tenant, String workspace, String sessionId, Pin pin, String agentName, String declaredMode) {
        return "default";
    }
    /** Whether the deployment adds its own packages to every new Session. */
    default boolean hasPlatformPackages() { return false; }
    /** Installs the deployment's packages in the Workspace. The caller needs no right to manage extensions. */
    default List<Pin> platformPins(String tenant, String workspace, String requestId) { return List.of(); }
    /** {@code platform} names the members of {@code pins} that the deployment chose; the actor answers for the others. */
    public Selection authorizeSelection(String tenant, String actor, String workspace, List<Pin> pins, List<Pin> platform);
    public void requireSelection(String tenant, String actor, String workspace, List<Pin> pins);
    public void requireSelection(String tenant, String actor, String workspace, List<Pin> pins, Selection selection);
    public ResolvedPackage resolvePin(String tenant, String workspace, Pin pin) throws IOException;
    default PinMetadata resolvePinMetadata(String tenant, String workspace, Pin pin) throws IOException {
        try (var resolved = resolvePin(tenant, workspace, pin)) {
            return new PinMetadata(resolved.descriptor(), resolved.settings());
        }
    }
    default Map<String, PinMetadata> resolvePinMetadataBatch(
            String tenant, String workspace, List<Pin> pins) throws IOException {
        Map<String, PinMetadata> result = new LinkedHashMap<>();
        for (Pin pin : pins) {
            PinMetadata meta = resolvePinMetadata(tenant, workspace, pin);
            if (meta != null) {
                result.put(pin.extensionId(), meta);
            }
        }
        return result;
    }

    record PinMetadata(Package descriptor, Map<String, String> settings) {
        @Override
        public String toString() {
            return "PinMetadata[descriptor=" + descriptor + ", settings=redacted]";
        }
    }

    public record ResolvedPackage(Package descriptor, ExtensionArchives.Archive archiveLease, Map<String, String> settings)
            implements AutoCloseable {
        public Path archive() { return archiveLease.path(); }
        @Override public void close() { archiveLease.close(); }
        @Override
        public String toString() {
            return "ResolvedPackage[descriptor=" + descriptor + ", settings=redacted]";
        }
    }
}
