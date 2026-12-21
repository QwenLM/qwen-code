package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/** The external-package-child launch snapshot: its admitted MCP server names
 * and its extension pins, resolved against the parent's package proof. */
final class ExternalPackageChildAdmission {
    private ExternalPackageChildAdmission() { }

    static Optional<List<String>> mcpServers(AgentSessionQueries sessionQueries, JdbcTemplate jdbc, ObjectMapper objectMapper,
            SessionRecord session, RuntimeBindingRecord binding, List<Map<String, Object>> packages) {
        var lineage = sessionQueries.findChildLineage(session.tenantId(), session.sessionId());
        if (lineage == null) {
            if (!sessionQueries.hasExternalPackageChildAdmission(session.tenantId(), session.sessionId())) {
                throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The external package admission is missing");
            }
            return Optional.empty();
        }
        Set<String> admitted = ManagedReceipts.externalPackageChildAdmissions(
                jdbc, session.tenantId(), session.sessionId(), lineage.parentSessionId());
        if (!admitted.contains(session.sessionId())) {
            throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The external package admission is missing");
        }
        if (!admitted.contains(lineage.parentSessionId())) {
            throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The parent external package admission is missing");
        }
        var proof = WorkspaceAttachmentAuthorizer.packageChildProof(jdbc, session.workspace(), session.sessionId(), binding, false);
        if (proof == null || packages.size() != 1) {
            throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The child needs its original shared binding and package");
        }
        Map<String, Object> pin = objectMapper.convertValue(proof.pin(), new TypeReference<>() { });
        if (!BrokerValues.sameJsonMap(pin, packages.getFirst())) {
            throw new ManagedAgentException(409, "child_launch_snapshot_invalid", "The child package conflicts with its launch snapshot");
        }
        return Optional.of(proof.mcpServers());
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
        var run = configRecords.findRecord(child.tenantId(), lineage.parentSessionId(), "child_run", lineage.parentChildRunId())
                .orElseThrow(() -> new ManagedAgentException(409, "child_launch_snapshot_invalid", "Child launch record is missing"));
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
