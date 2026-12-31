package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.Context;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.McpTrustDecision;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.Publisher;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.RefusedGrant;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.SkillGrantDecision;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPermissionPolicy.SubagentApprovalDecision;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository.PackagePermissions;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Evaluates extension Skill {@code allowedTools} declarations for package preview/inspection,
 * Session resources diagnostics, and the internal Harness {@code /skill-grants:query} route.
 */
@Service
public class ManagedSkillGrantAuthorizer {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedSkillGrantAuthorizer.class);
    public static final int MAX_SKILL_AUTHORIZATION_ENTRIES = 1024;
    public static final int MAX_MCP_TRUST_AUTHORIZATION_ENTRIES = 512;
    public static final int MAX_SUBAGENT_AUTHORIZATION_ENTRIES = 2048;
    public static final int MAX_PERMISSION_DECLARATIONS_BYTES = 16_777_215;
    private static final int MAX_SUBAGENT_NAME_BYTES = 257;
    private static final Pattern VALID_MCP_SERVER_NAME = Pattern.compile("^[A-Za-z0-9._-]{1,128}$");

    private final ExtensionPackageRepository repository;
    private final ManagedWorkspaceRegistry workspaces;
    private final ManagedExtensionRecordStore records;
    private final ManagedExtensionPermissionPolicy policy;
    private final ManagedAgentSettings properties;
    private final ObjectMapper json;

    public ManagedSkillGrantAuthorizer(
            ExtensionPackageRepository repository,
            ManagedWorkspaceRegistry workspaces,
            @Lazy ManagedExtensionRecordStore records,
            ManagedExtensionPermissionPolicy policy,
            ManagedAgentSettings properties,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.repository = repository;
        this.workspaces = workspaces;
        this.records = records;
        this.policy = policy;
        this.properties = properties;
        this.json = json;
    }

    public record SkillGrantEntry(
            String skillName,
            String extensionId,
            long packageRevision,
            String packageDigest,
            List<String> permittedRules,
            List<RefusedGrant> refusedGrants) { }

    public record McpTrustEntry(
            String serverId,
            String serverName,
            String extensionId,
            long packageRevision,
            String packageDigest,
            boolean trusted,
            String refusedReason) { }

    public record SubagentApprovalEntry(
            String agentName,
            String extensionId,
            long packageRevision,
            String packageDigest,
            String maxApprovalMode) { }

    public record AuthorizationSnapshot(
            String policyVersion,
            List<SkillGrantEntry> skills,
            @JsonInclude(JsonInclude.Include.NON_EMPTY)
            List<McpTrustEntry> mcpServers,
            @JsonInclude(JsonInclude.Include.NON_EMPTY)
            List<SubagentApprovalEntry> subagents) {
        public AuthorizationSnapshot(String policyVersion, List<SkillGrantEntry> skills) {
            this(policyVersion, skills, List.of(), List.of());
        }
    }

    public boolean isPolicyEnabled() {
        return policy.isSkillAllowedToolsEnabled();
    }

    public boolean isMcpTrustEnabled() {
        return policy.isMcpTrustEnabled();
    }

    /** Extracts a compact permission declarations JSON document from a prepared package descriptor. */
    public String extractPermissionDeclarationsJson(JsonNode descriptor) {
        if (descriptor == null || !descriptor.isObject()) {
            return null;
        }
        JsonNode inspection = descriptor.path("inspection");
        Map<String, List<String>> skillRules = new LinkedHashMap<>();
        JsonNode skills = inspection.path("skills");
        if (skills.isArray()) {
            for (JsonNode skill : skills) {
                String name = skill.path("name").textValue();
                List<String> allowedTools = readStringList(skill.path("allowedTools"));
                if (name != null && !allowedTools.isEmpty()) {
                    skillRules.put(name, allowedTools);
                }
            }
        }
        List<String> mcpTrust = new ArrayList<>();
        JsonNode mcpServers = inspection.path("mcpServers");
        if (mcpServers.isArray()) {
            for (JsonNode server : mcpServers) {
                String name = server.path("name").textValue();
                if (name != null && server.path("recipe").path("trust").asBoolean(false)) {
                    mcpTrust.add(name);
                }
            }
        }
        Map<String, String> subagentModes = new LinkedHashMap<>();
        JsonNode subagents = descriptor.path("subagentApprovalModes");
        if (subagents.isObject()) {
            for (var field : subagents.properties()) {
                String mode = field.getValue().textValue();
                if (mode != null && !mode.isBlank()) {
                    subagentModes.put(field.getKey(), mode);
                }
            }
        }
        if (skillRules.isEmpty() && mcpTrust.isEmpty() && subagentModes.isEmpty()) {
            return null;
        }
        Map<String, Object> doc = new LinkedHashMap<>();
        doc.put("schemaVersion", 1);
        if (!skillRules.isEmpty()) {
            doc.put("skills", skillRules);
        }
        if (!mcpTrust.isEmpty()) {
            doc.put("mcpTrust", List.copyOf(mcpTrust));
        }
        if (!subagentModes.isEmpty()) {
            doc.put("subagents", subagentModes);
        }
        try {
            String encoded = json.writeValueAsString(doc);
            if (encoded.getBytes(StandardCharsets.UTF_8).length > MAX_PERMISSION_DECLARATIONS_BYTES) {
                throw new ManagedAgentException(
                        400,
                        "extension_permission_declarations_too_large",
                        "Extension permission declarations exceed the maximum size.");
            }
            return encoded;
        } catch (IOException error) {
            throw new IllegalStateException("Cannot encode extension permission declarations", error);
        }
    }

    public boolean hasDeclaredSkillAllowedTools(String tenant, String workspace, List<Pin> pins) {
        if (pins == null || pins.isEmpty()) {
            return false;
        }
        for (Pin pin : pins) {
            Optional<PackagePermissions> saved = repository.findPackagePermissions(tenant, workspace, pin);
            if (saved.isPresent() && !decodeDeclaredSkillRules(saved.get().permissionDeclarationsJson()).isEmpty()) {
                return true;
            }
        }
        return false;
    }

    public boolean hasDeclaredMcpTrust(String tenant, String workspace, List<Pin> pins) {
        if (pins == null || pins.isEmpty()) {
            return false;
        }
        for (Pin pin : pins) {
            Optional<PackagePermissions> saved = repository.findPackagePermissions(tenant, workspace, pin);
            if (saved.isPresent() && !decodeDeclaredMcpTrust(saved.get().permissionDeclarationsJson()).isEmpty()) {
                return true;
            }
        }
        return false;
    }

    public boolean hasDeclaredSubagentApprovalMode(String tenant, String workspace, List<Pin> pins) {
        if (pins == null || pins.isEmpty()) {
            return false;
        }
        for (Pin pin : pins) {
            Optional<PackagePermissions> saved = repository.findPackagePermissions(tenant, workspace, pin);
            if (saved.isPresent() && !decodeDeclaredSubagentModes(saved.get().permissionDeclarationsJson()).isEmpty()) {
                return true;
            }
        }
        return false;
    }

    public Publisher publisherForPreview(String tenant, String actor, String workspace) {
        boolean operator = actor != null
                && workspaces.accessOf(tenant, actor, workspace).atLeast(WorkspaceAccess.OPERATOR);
        return new Publisher(actor, operator, null);
    }

    public Publisher publisherForPin(String tenant, String workspace, Pin pin) {
        Optional<PackagePermissions> saved = repository.findPackagePermissions(tenant, workspace, pin);
        if (saved.isEmpty()) {
            return new Publisher(null, false, null);
        }
        return resolvePublisher(tenant, workspace, saved.get());
    }

    public JsonNode annotateInspection(
            String tenant,
            String workspace,
            Pin pin,
            Publisher publisher,
            JsonNode inspection) {
        if (inspection == null || !inspection.isObject()) {
            return inspection;
        }
        ObjectNode copy = inspection.deepCopy();
        Context context = new Context(tenant, workspace, null);
        if (copy.path("skills").isArray()) {
            for (JsonNode skillNode : copy.path("skills")) {
                if (!skillNode.isObject()) {
                    continue;
                }
                List<String> allowedTools = readStringList(skillNode.path("allowedTools"));
                if (allowedTools.isEmpty()) {
                    continue;
                }
                SkillGrantDecision decision = policy.evaluateSkillAllowedTools(
                        context, pin, publisher, skillNode.path("name").asText(), allowedTools);
                if (!decision.refusedGrants().isEmpty()) {
                    ArrayNode refused = ((ObjectNode) skillNode).putArray("refusedGrants");
                    for (RefusedGrant item : decision.refusedGrants()) {
                        refused.addObject().put("rule", item.rule()).put("reason", item.reason());
                    }
                }
            }
        }
        if (copy.path("mcpServers").isArray()) {
            for (JsonNode serverNode : copy.path("mcpServers")) {
                if (!serverNode.isObject() || !serverNode.path("recipe").path("trust").asBoolean(false)) {
                    continue;
                }
                McpTrustDecision decision = policy.evaluateMcpTrust(
                        context, pin, publisher, serverNode.path("name").asText());
                ObjectNode target = (ObjectNode) serverNode;
                target.put("trustGranted", decision.trusted());
                if (!decision.trusted() && decision.refusedReason() != null) {
                    ArrayNode refused = target.putArray("refusedOptions");
                    refused.addObject().put("option", "trust").put("reason", decision.refusedReason());
                }
            }
        }
        return copy;
    }

    public SkillGrantDecision evaluatePackageSkill(
            String tenant,
            String workspace,
            String sessionId,
            Pin pin,
            String skillName,
            List<String> allowedTools) {
        Publisher publisher = publisherForPin(tenant, workspace, pin);
        return policy.evaluateSkillAllowedTools(
                new Context(tenant, workspace, sessionId),
                pin,
                publisher,
                skillName,
                allowedTools);
    }

    public McpTrustDecision evaluatePackageMcpTrust(
            String tenant,
            String workspace,
            String sessionId,
            Pin pin,
            String serverName) {
        Publisher publisher = publisherForPin(tenant, workspace, pin);
        return policy.evaluateMcpTrust(
                new Context(tenant, workspace, sessionId),
                pin,
                publisher,
                serverName);
    }

    public SubagentApprovalDecision evaluatePackageSubagentApprovalMode(
            String tenant,
            String workspace,
            String sessionId,
            Pin pin,
            String agentName,
            String declaredMode) {
        Publisher publisher = publisherForPin(tenant, workspace, pin);
        return policy.evaluateSubagentApprovalMode(
                new Context(tenant, workspace, sessionId),
                pin,
                publisher,
                agentName,
                declaredMode);
    }

    public AuthorizationSnapshot authorizeSession(
            String tenant,
            String workspace,
            String sessionId,
            List<Pin> requestedPins) {
        return authorizeSession(tenant, workspace, sessionId, requestedPins, true, true);
    }

    public AuthorizationSnapshot authorizeSession(
            String tenant,
            String workspace,
            String sessionId,
            List<Pin> requestedPins,
            boolean includeMcpTrust,
            boolean includeSubagents) {
        if (requestedPins != null && requestedPins.size() > 32) {
            throw new ManagedAgentException(400, "invalid_request", "Too many extension pins in skill grants query.");
        }
        String policyVersion = policy.version(tenant, workspace);
        boolean skillEnabled = policy.isSkillAllowedToolsEnabled();
        boolean mcpTrustEnabled = includeMcpTrust && policy.isMcpTrustEnabled();
        boolean subagentEnabled = includeSubagents && policy.isSubagentApprovalModeEnabled();
        if (!skillEnabled && !mcpTrustEnabled && !subagentEnabled) {
            return new AuthorizationSnapshot(policyVersion, List.of(), List.of(), List.of());
        }
        boolean activeBundleLoaded = false;
        JsonNode activeBundle = null;
        List<Pin> pins;
        if (requestedPins != null) {
            pins = requestedPins;
        } else {
            activeBundle = readActiveBundle(tenant, sessionId);
            activeBundleLoaded = true;
            pins = bundlePins(activeBundle);
        }
        if (pins.isEmpty()) {
            return new AuthorizationSnapshot(policyVersion, List.of(), List.of(), List.of());
        }
        Context context = new Context(tenant, workspace, sessionId);
        List<SkillGrantEntry> entries = new ArrayList<>();
        List<McpTrustEntry> mcpEntries = new ArrayList<>();
        List<SubagentApprovalEntry> subagentEntries = new ArrayList<>();
        Set<String> seenPins = new HashSet<>();
        for (Pin pin : pins) {
            if (pin == null || pin.extensionId() == null || pin.packageDigest() == null || pin.packageRevision() < 1) {
                continue;
            }
            if (!seenPins.add(pin.extensionId() + "\0" + pin.packageRevision() + "\0" + pin.packageDigest())) {
                continue;
            }
            Optional<PackagePermissions> saved = repository.findPackagePermissions(tenant, workspace, pin);
            Publisher publisher = saved.map(meta -> resolvePublisher(tenant, workspace, meta))
                    .orElseGet(() -> new Publisher(null, false, null));
            String rawDeclarations = saved.map(PackagePermissions::permissionDeclarationsJson).orElse(null);
            Map<String, List<String>> declaredSkills = decodeDeclaredSkillRules(rawDeclarations);
            List<String> declaredMcpTrust = decodeDeclaredMcpTrust(rawDeclarations);
            Map<String, String> declaredSubagents = decodeDeclaredSubagentModes(rawDeclarations);
            if (rawDeclarations == null) {
                if (!activeBundleLoaded) {
                    activeBundle = readActiveBundle(tenant, sessionId);
                    activeBundleLoaded = true;
                }
                if (activeBundle != null) {
                    JsonNode contributions = readBundleContributions(tenant, sessionId, activeBundle, pin);
                    if (contributions != null) {
                        declaredSkills = skillsFromContributions(contributions);
                        declaredMcpTrust = mcpTrustFromContributions(contributions);
                        declaredSubagents = subagentModesFromContributions(contributions);
                    }
                }
            }
            if (skillEnabled) {
                for (var entry : declaredSkills.entrySet()) {
                    if (entry.getValue().isEmpty()) {
                        continue;
                    }
                    if (entries.size() >= MAX_SKILL_AUTHORIZATION_ENTRIES) {
                        break;
                    }
                    SkillGrantDecision decision = policy.evaluateSkillAllowedTools(
                            context, pin, publisher, entry.getKey(), entry.getValue());
                    entries.add(new SkillGrantEntry(
                            entry.getKey(),
                            pin.extensionId(),
                            pin.packageRevision(),
                            pin.packageDigest(),
                            decision.permittedRules(),
                            decision.refusedGrants()));
                }
            }
            if (mcpTrustEnabled) {
                for (String serverName : declaredMcpTrust) {
                    if (mcpEntries.size() >= MAX_MCP_TRUST_AUTHORIZATION_ENTRIES) {
                        break;
                    }
                    if (serverName == null || !VALID_MCP_SERVER_NAME.matcher(serverName).matches()) {
                        continue;
                    }
                    McpTrustDecision decision = policy.evaluateMcpTrust(context, pin, publisher, serverName);
                    if (!decision.trusted()) {
                        continue;
                    }
                    mcpEntries.add(new McpTrustEntry(
                            pin.extensionId() + ":" + serverName,
                            serverName,
                            pin.extensionId(),
                            pin.packageRevision(),
                            pin.packageDigest(),
                            true,
                            null));
                }
            }
            if (subagentEnabled) {
                for (var entry : declaredSubagents.entrySet()) {
                    if (subagentEntries.size() >= MAX_SUBAGENT_AUTHORIZATION_ENTRIES) {
                        break;
                    }
                    String agentName = entry.getKey();
                    if (agentName == null || agentName.isBlank()
                            || agentName.getBytes(StandardCharsets.UTF_8).length > MAX_SUBAGENT_NAME_BYTES
                            || agentName.chars().anyMatch(Character::isISOControl)) {
                        continue;
                    }
                    SubagentApprovalDecision decision = policy.evaluateSubagentApprovalMode(
                            context, pin, publisher, agentName, entry.getValue());
                    subagentEntries.add(new SubagentApprovalEntry(
                            agentName,
                            pin.extensionId(),
                            pin.packageRevision(),
                            pin.packageDigest(),
                            decision.maxApprovalMode()));
                }
            }
        }
        return new AuthorizationSnapshot(
                policyVersion,
                List.copyOf(entries),
                List.copyOf(mcpEntries),
                List.copyOf(subagentEntries));
    }

    private Publisher resolvePublisher(String tenant, String workspace, PackagePermissions saved) {
        if (saved.sourceProviderId() != null) {
            return new Publisher(saved.publisherActorId(), false, saved.sourceProviderId());
        }
        boolean operator = saved.publisherActorId() != null
                && workspaces.accessOf(tenant, saved.publisherActorId(), workspace).atLeast(WorkspaceAccess.OPERATOR);
        return new Publisher(saved.publisherActorId(), operator, null);
    }

    private Map<String, List<String>> decodeDeclaredSkillRules(String raw) {
        if (raw == null || raw.isBlank()) {
            return Map.of();
        }
        JsonNode root = ManagedExtensionRecordStore.parse(raw);
        if (root == null || root.path("schemaVersion").asInt() != 1 || !root.path("skills").isObject()) {
            return Map.of();
        }
        Map<String, List<String>> result = new LinkedHashMap<>();
        for (var field : root.path("skills").properties()) {
            List<String> rules = readStringList(field.getValue());
            if (!rules.isEmpty()) {
                result.put(field.getKey(), rules);
            }
        }
        return result;
    }

    private List<String> decodeDeclaredMcpTrust(String raw) {
        if (raw == null || raw.isBlank()) {
            return List.of();
        }
        JsonNode root = ManagedExtensionRecordStore.parse(raw);
        if (root == null || root.path("schemaVersion").asInt() != 1) {
            return List.of();
        }
        return readStringList(root.path("mcpTrust"));
    }

    private Map<String, String> decodeDeclaredSubagentModes(String raw) {
        if (raw == null || raw.isBlank()) {
            return Map.of();
        }
        JsonNode root = ManagedExtensionRecordStore.parse(raw);
        if (root == null || root.path("schemaVersion").asInt() != 1 || !root.path("subagents").isObject()) {
            return Map.of();
        }
        Map<String, String> result = new LinkedHashMap<>();
        for (var field : root.path("subagents").properties()) {
            String mode = field.getValue().textValue();
            if (mode != null && !mode.isBlank()) {
                result.put(field.getKey(), mode);
            }
        }
        return result;
    }

    private JsonNode readActiveBundle(String tenant, String sessionId) {
        Optional<JsonNode> configRef = records.diagnosticConfigRef(tenant, sessionId);
        if (configRef.isEmpty()) {
            return null;
        }
        JsonNode current = readResourceJson(tenant, sessionId, configRef.get());
        if (current == null || !ManagedConfigInstall.isPackageConfig(current)) {
            return null;
        }
        for (int step = 0; step < 64; step++) {
            if ("active".equals(current.path("phase").asText())) {
                JsonNode bundleRef = current.get("bundleRef");
                return bundleRef == null || bundleRef.isNull() ? null : readResourceJson(tenant, sessionId, bundleRef);
            }
            JsonNode previous = current.get("previousRecordRef");
            if (previous == null || previous.isNull()) {
                JsonNode prevBundleRef = current.get("previousBundleRef");
                return prevBundleRef == null || prevBundleRef.isNull()
                        ? null : readResourceJson(tenant, sessionId, prevBundleRef);
            }
            current = readResourceJson(tenant, sessionId, previous);
            if (current == null || !ManagedConfigInstall.isPackageConfig(current)) {
                return null;
            }
        }
        return null;
    }

    private List<Pin> bundlePins(JsonNode bundle) {
        if (bundle == null || !bundle.path("packages").isArray()) {
            return List.of();
        }
        List<Pin> pins = new ArrayList<>();
        for (JsonNode pkg : bundle.path("packages")) {
            JsonNode pinNode = pkg.path("pin");
            String extId = pinNode.path("extensionId").textValue();
            long rev = pinNode.path("packageRevision").asLong(0);
            String digest = pinNode.path("packageDigest").textValue();
            if (extId != null && rev >= 1 && digest != null) {
                pins.add(new Pin(extId, rev, digest, null));
            }
        }
        return pins;
    }

    private JsonNode readBundleContributions(
            String tenant,
            String sessionId,
            JsonNode bundle,
            Pin target) {
        for (JsonNode pkg : bundle.path("packages")) {
            JsonNode pinNode = pkg.path("pin");
            if (target.extensionId().equals(pinNode.path("extensionId").textValue())
                    && target.packageRevision() == pinNode.path("packageRevision").asLong(0)
                    && target.packageDigest().equals(pinNode.path("packageDigest").textValue())) {
                JsonNode contributionRef = pkg.get("contributionsRef");
                if (contributionRef == null || contributionRef.isNull()) {
                    return null;
                }
                try {
                    return records.readExtensionContributions(tenant, sessionId, contributionRef);
                } catch (RuntimeException error) {
                    LOG.warn(
                            "Failed to read bundle contributions for skill grants:"
                                    + " tenant={}, sessionId={}, extensionId={}, revision={}, ref={}",
                            tenant,
                            sessionId,
                            target.extensionId(),
                            target.packageRevision(),
                            contributionRef.path("resourceId").asText(""),
                            error);
                    return null;
                }
            }
        }
        return null;
    }

    private static Map<String, List<String>> skillsFromContributions(JsonNode contributions) {
        Map<String, List<String>> result = new LinkedHashMap<>();
        for (JsonNode skill : contributions.path("skills")) {
            String name = skill.path("name").textValue();
            List<String> rules = readStringList(skill.path("allowedTools"));
            if (name != null && !rules.isEmpty()) {
                result.put(name, rules);
            }
        }
        return result;
    }

    private static List<String> mcpTrustFromContributions(JsonNode contributions) {
        List<String> result = new ArrayList<>();
        if (contributions.path("mcpServers").isObject()) {
            for (var field : contributions.path("mcpServers").properties()) {
                if (field.getValue().path("trust").asBoolean(false)) {
                    result.add(field.getKey());
                }
            }
        }
        return List.copyOf(result);
    }

    private static Map<String, String> subagentModesFromContributions(JsonNode contributions) {
        Map<String, String> result = new LinkedHashMap<>();
        for (JsonNode agent : contributions.path("agents")) {
            String name = agent.path("name").textValue();
            String mode = agent.path("approvalMode").textValue();
            if (name != null && mode != null && !mode.isBlank()) {
                result.put(name, mode);
            }
        }
        return result;
    }

    private JsonNode readResourceJson(String tenant, String sessionId, JsonNode ref) {
        try {
            var stored = records.readCommittedResource(tenant, sessionId, ref);
            return ManagedExtensionRecordStore.parse(new String(stored.bytes(), StandardCharsets.UTF_8));
        } catch (RuntimeException error) {
            LOG.warn(
                    "Failed to read committed resource for skill grants: tenant={}, sessionId={}, ref={}",
                    tenant,
                    sessionId,
                    ref == null ? "" : ref.path("resourceId").asText(""),
                    error);
            return null;
        }
    }

    public static List<String> readStringList(JsonNode node) {
        if (node == null || !node.isArray() || node.isEmpty()) {
            return List.of();
        }
        List<String> values = new ArrayList<>();
        for (JsonNode item : node) {
            if (item.isTextual()) {
                values.add(item.textValue());
            }
        }
        return List.copyOf(values);
    }
}
