package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.TreeSet;

/** The external-package-child launch snapshot: its admitted MCP server names
 * and its extension pins, resolved against the parent's package proof. */
final class ExternalPackageChildAdmission {
    private ExternalPackageChildAdmission() { }

    static Optional<List<String>> mcpServers(AgentSessionQueries sessionQueries, JdbcTemplate jdbc, ObjectMapper objectMapper,
            SessionRecord session, RuntimeBindingRecord binding, List<Map<String, Object>> packages) {
        if (!sessionQueries.hasExternalPackageChildAdmission(session.tenantId(), session.sessionId())) {
            throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The external package admission is missing");
        }
        if (sessionQueries.findChildLineage(session.tenantId(), session.sessionId()) == null) {
            return Optional.empty();
        }
        var proof = WorkspaceAttachmentAuthorizer.packageChildProof(jdbc, session.workspace(), session.sessionId(), binding, false);
        if (proof == null || packages.size() != 1) {
            throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The child needs its original shared binding and package");
        }
        var agent = proof.launch().required("extensionAgent");
        Map<String, Object> pin = objectMapper.convertValue(agent.required("pin"), new com.fasterxml.jackson.core.type.TypeReference<>() { });
        if (!BrokerValues.sameJsonMap(pin, packages.getFirst())) {
            throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The child package conflicts with its launch snapshot");
        }
        var names = new TreeSet<String>();
        var grants = agent.path("mcpGrants");
        if (!grants.isMissingNode() && !grants.isArray()) {
            throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "Invalid saved MCP grants");
        }
        for (var grant : grants) {
            var name = grant.path("serverName");
            if (!name.isTextual() || name.textValue().isBlank()) {
                throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "Invalid saved MCP server");
            }
            names.add(name.textValue());
        }
        return Optional.of(List.copyOf(names));
    }

    static ArrayNode extensionPins(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore configRecords, ObjectMapper objectMapper,
            SessionRecord child, SessionLineage lineage, JsonNode descriptor, JsonNode ref) {
        var pins = objectMapper.createArrayNode();
        if (ManagedReceipts.hasExternalPackageChildAdmission(jdbc, child.tenantId(), child.sessionId())) {
            pins.add(descriptor.required("pin"));
        } else {
            var bundle = configRecords.readRecordResource(child.tenantId(), lineage.parentSessionId(), ref);
            for (var entry : bundle.required("packages")) {
                pins.add(entry.required("pin"));
            }
        }
        return pins;
    }

    static JsonNode childExtensionBootstrapCommand(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore configRecords,
            ObjectMapper objectMapper, SessionRecord child, SessionLineage lineage) {
        if (configRecords == null) {
            throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "Package agent validation is unavailable");
        }
        var run = configRecords.findRecord(child.tenantId(), lineage.parentSessionId(), "child_run", lineage.parentChildRunId()).orElseThrow();
        var envelope = configRecords.readRecordResource(child.tenantId(), lineage.parentSessionId(), run.required("inputRef"));
        var launch = envelope.path("publicLaunch");
        if (launch.path("version").asInt() != 2) {
            throw new ManagedAgentException(409, "unsupported_feature", "Child extension updates are unavailable");
        }
        var descriptor = launch.required("extensionAgent");
        var ref = descriptor.required("bundleRef");
        var pins = extensionPins(jdbc, configRecords, objectMapper, child, lineage, descriptor, ref);
        String operation = ManagedConfigInstall.derivedOperationId("managed-extension-child:", child.sessionId() + ":" + ref.required("digest").asText());
        return objectMapper.createObjectNode().put("operationId", operation)
                .put("actorKey", DigestUtils.sha256Hex("managed-extension-child:" + child.sessionId()))
                .put("expectedRevision", 0).set("extensions", pins);
    }
}
