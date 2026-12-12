package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.List;
import java.util.Set;
import java.util.function.Function;

/**
 * Projects {@code domain.committed} events for the {@code skill_activation} domain into
 * {@code ma_session_record} ({@code record_id = 'latest'}) and retains its latest resource
 * in {@code ma_resource_ref}.
 */
class ManagedSkillActivationProjection {
    static final String DOMAIN = "skill_activation";
    static final String RECORD_ID = "latest";
    static final String RESOURCE_KIND = "managed-skill_activation";
    private static final int MAX_ACTIVATIONS = 256;

    private final JdbcTemplate jdbc;

    ManagedSkillActivationProjection(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    void project(String tenantId, String workspaceId, String sessionId, JsonNode payload,
            Function<String, StoredResource> resources, long sequence, long occurredAt) {
        JsonNode ref = payload.get("recordRef");
        StoredResource resource = resources.apply(ref.get("resourceId").textValue());
        JdbcManagedExtensionRecordStore.requireReference(resource, ref);
        JdbcManagedExtensionRecordStore.require(
                RESOURCE_KIND.equals(resource.kind()) && resource.schemaVersion() == 1,
                "Invalid skill activation resource kind");
        JsonNode body = JdbcManagedExtensionRecordStore.readBody(resource);
        try {
            validateBody(body, payload.get("operationId"));
        } catch (InvalidRecordException error) {
            throw JdbcManagedExtensionRecordStore.rejected(error.getMessage());
        }

        record Previous(long revision, String resourceId) { }
        List<Previous> existing = jdbc.query(
                "SELECT revision, record_resource_id FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ? AND record_kind = 'DOMAIN'"
                        + " AND domain = ? AND record_id = ?",
                (row, index) -> new Previous(row.getLong(1), row.getString(2)),
                tenantId, sessionId, DOMAIN, RECORD_ID);
        long revision = body.get("revision").longValue();
        if (existing.isEmpty()) {
            JdbcManagedExtensionRecordStore.require(
                    revision == 1 && body.get("previousRecordRef").isNull(),
                    "Skill activation genesis revision conflicts");
            jdbc.update("INSERT INTO ma_session_record (record_kind, tenant_id, workspace_id,"
                            + " session_id, domain, record_id, revision, record_resource_id, gmt_create, settled_at, first_sequence)"
                            + " VALUES ('DOMAIN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    tenantId, workspaceId, sessionId, DOMAIN, RECORD_ID,
                    revision, resource.resourceId(), occurredAt, occurredAt, sequence);
        } else {
            Previous previous = existing.getFirst();
            JdbcManagedExtensionRecordStore.require(
                    revision == previous.revision() + 1,
                    "Skill activation revision conflicts");
            JsonNode predecessor = body.get("previousRecordRef");
            JdbcManagedExtensionRecordStore.require(
                    predecessor != null && predecessor.isObject()
                            && previous.resourceId().equals(predecessor.path("resourceId").asText()),
                    "Skill activation predecessor conflicts");
            JdbcManagedExtensionRecordStore.requireReference(resources.apply(previous.resourceId()), predecessor);
            jdbc.update("UPDATE ma_session_record SET revision = ?, record_resource_id = ?, settled_at = ?"
                            + " WHERE tenant_id = ? AND session_id = ? AND record_kind = 'DOMAIN'"
                            + " AND domain = ? AND record_id = ? AND revision = ?",
                    revision, resource.resourceId(), occurredAt,
                    tenantId, sessionId, DOMAIN, RECORD_ID, previous.revision());
        }
        String ownerRef = JdbcManagedExtensionRecordStore.sessionRecordOwnerRef(sessionId, DOMAIN, RECORD_ID);
        jdbc.update("DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ? AND owner_kind = 'SESSION_RECORD'"
                        + " AND owner_ref = ?",
                tenantId, sessionId, ManagedSchemaKeys.identity(ownerRef));
        JdbcManagedExtensionRecordStore.referenceProjectionResource(
                jdbc, ownerRef, revision, tenantId, workspaceId, sessionId, resource.resourceId());
    }

    private static void validateBody(JsonNode body, JsonNode operationId) {
        ManagedExtensionRecords.closed(
                body,
                Set.of("kind", "formatVersion", "activations", "operationId", "revision", "previousRecordRef"),
                "Skill activation record");
        JdbcManagedExtensionRecordStore.require(
                "hosted-skill-activations".equals(body.path("kind").textValue())
                        && body.path("formatVersion").isInt()
                        && body.path("formatVersion").intValue() == 1
                        && body.get("operationId").equals(operationId)
                        && body.path("activations").isArray()
                        && body.path("activations").size() <= MAX_ACTIVATIONS,
                "Invalid skill activation record body");
        ManagedExtensionRecords.count(body.get("revision"), 1, 9_007_199_254_740_991L, "Skill activation revision");
    }
}
