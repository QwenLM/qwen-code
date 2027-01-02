package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnModelSelection;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore.HeldText;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

record ExternalTextDispatch(String tenant, String actor, String session, String key, String messageId,
        String turnId, String promptId, String modelId, long revision, String requestDigest, Map<String, String> reference) {
    ExternalTextDispatch {
        reference = ExternalTextReferences.checkedReference(reference);
    }

    @Override
    public String toString() {
        return "ExternalTextDispatch[redacted]";
    }

    static HeldText restore(JdbcTemplate jdbc, ObjectMapper json, String tenant, String actor, String session,
            String id, long context, String digest, Map<String, String> reference) {
        var rows = jdbc.query("SELECT sequence_number, input_json FROM ma_user_message"
                        + " WHERE tenant_id = ? AND session_id = ? AND actor_id = ? AND message_id = ? AND state = 'external_held'"
                        + " AND revision = 1 AND turn_id IS NULL AND prompt_id IS NULL AND consumed_sequence IS NULL AND context_revision = ? FOR UPDATE",
                (row, index) -> new HeldText(id, row.getLong(1), ExternalTextReferences.restore(tenant, actor, session,
                        digest, reference, parse(json, row.getString(2)))), tenant, session, actor, id, context);
        if (rows.size() != 1) {
            throw blocked();
        }
        return rows.getFirst();
    }

    private static JsonNode parse(ObjectMapper json, String value) {
        try {
            JsonNode node = json.readerFor(JsonNode.class).with(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY,
                    DeserializationFeature.FAIL_ON_TRAILING_TOKENS).readValue(value);
            if (node == null || node.isNull()) {
                throw blocked();
            }
            return node;
        } catch (JsonProcessingException invalid) {
            throw blocked();
        }
    }

    Map<String, Object> bind(JdbcTemplate jdbc, RequestDigests digests, ObjectMapper json, long context,
            String status, String profile, String grant) {
        if (key == null || key.isBlank() || messageId == null || modelId == null || requestDigest == null || actor == null
                || !"ACTIVE".equals(status) || !WorkspaceToolProfiles.isExternal(profile) || !actor.equals(grant)
                || !messageId.matches("ext:[a-f0-9-]{36}") || revision < 1 || modelId.isBlank()
                || !requestDigest.equals(digests.digest(List.of("external-text/1", tenant, actor, session, key, reference)))) {
            throw blocked();
        }
        var receipts = jdbc.queryForList("SELECT result_json FROM ma_user_message_command WHERE tenant_id = ?"
                + " AND session_id = ? AND actor_id = ? AND idempotency_key = ? AND request_digest = ? FOR UPDATE",
                String.class, tenant, session, actor, key, requestDigest);
        if (receipts.size() != 1 || !messageId.equals(parse(json, receipts.getFirst()).textValue())) {
            throw blocked();
        }
        var held = restore(jdbc, json, tenant, actor, session, messageId, context, requestDigest, reference);
        var pointer = List.of(Map.of("type", "external-text-ref/1", "messageId", messageId, "requestDigest", requestDigest));
        String modelColumns = Arrays.stream(ManagedModelCatalogStore.SELECTION_COLUMNS.split(","))
                .map(String::trim).map(column -> "t." + column).collect(Collectors.joining(", "));
        record Candidate(String tenantId, String sessionId, String inputJson, String turnId, String promptId,
                String sessionModelId, TurnModelSelection selection) { }
        var turns = jdbc.query("SELECT t.tenant_id AS t_tenant_id, t.session_id AS t_session_id, t.input_json,"
                + " t.turn_id AS t_turn_id, t.prompt_id AS t_prompt_id, s.model_id AS s_model_id, " + modelColumns
                + " FROM ma_turn t JOIN ma_session s"
                + " ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id JOIN ma_user_message_queue q"
                + " ON q.tenant_id = s.tenant_id AND q.session_id = s.session_id WHERE t.tenant_id = ? AND t.session_id = ?"
                + " AND t.turn_id = ? AND t.prompt_id = ? AND t.payload_digest = ? AND t.model_id = ? AND t.model_revision = ?"
                + " AND t.status = 'ACCEPTED' AND t.is_submission_attempted = FALSE"
                + " AND s.model_id = t.model_id AND s.model_revision = t.model_revision AND q.is_paused = FALSE"
                + " AND NOT EXISTS (SELECT 1 FROM ma_user_message m WHERE m.tenant_id = t.tenant_id AND m.session_id = t.session_id"
                + " AND m.state IN ('queued','claimed','recovery_blocked'))"
                + " AND NOT EXISTS (SELECT 1 FROM ma_turn other WHERE other.tenant_id = t.tenant_id AND other.session_id = t.session_id"
                + " AND other.turn_id <> t.turn_id AND other.status IN ('ACCEPTED','RUNNING','CANCELLING','RECOVERY_BLOCKED')) FOR UPDATE",
                (row, index) -> new Candidate(row.getString("t_tenant_id"), row.getString("t_session_id"), row.getString("input_json"),
                        row.getString("t_turn_id"), row.getString("t_prompt_id"), row.getString("s_model_id"),
                        ManagedModelCatalogStore.readSelection(row)),
                tenant, session, turnId, promptId, digests.digest(pointer), modelId, revision);
        if (turns.size() != 1) {
            throw blocked();
        }
        Candidate candidate = turns.getFirst();
        TurnModelSelection selection = candidate.selection();
        if (!candidate.tenantId().equals(tenant) || !candidate.sessionId().equals(session)
                || !candidate.turnId().equals(turnId) || !candidate.promptId().equals(promptId)
                || !candidate.sessionModelId().equals(modelId) || selection == null
                || !selection.modelId().equals(modelId) || !selection.hostCatalog()
                || !parse(json, candidate.inputJson()).equals(json.valueToTree(pointer))) {
            throw blocked();
        }
        var modelSelection = ManagedSessionModelConfigs.selectionPayload(selection);
        // Park before handing out bytes: neither a lost commit reply nor an expired lease permits redelivery.
        if (jdbc.update("UPDATE ma_turn SET status = 'RECOVERY_BLOCKED', is_submission_attempted = TRUE,"
                + " version = version + 1, gmt_modified = " + ManagedSchemaTime.SQL_NOW
                + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ? AND status = 'ACCEPTED' AND is_submission_attempted = FALSE"
                + " AND dispatch_owner IS NULL AND dispatch_lease_until IS NULL AND harness_event_epoch IS NULL AND error_code IS NULL",
                tenant, session, turnId) != 1
                || jdbc.update("UPDATE ma_user_message SET state = 'external_bound', turn_id = ?, prompt_id = ?"
                + " WHERE tenant_id = ? AND session_id = ? AND message_id = ? AND state = 'external_held'",
                turnId, promptId, tenant, session, messageId) != 1) {
            throw blocked();
        }
        return Map.of("target", toWire(modelSelection), "snapshot", held.snapshot().toWire(requestDigest));
    }

    private Map<String, Object> toWire(Map<String, Object> modelSelection) {
        return Map.ofEntries(Map.entry("tenant", tenant), Map.entry("actor", actor),
                Map.entry("sessionId", session), Map.entry("turnId", turnId), Map.entry("promptId", promptId),
                Map.entry("messageId", messageId), Map.entry("modelId", modelId), Map.entry("revision", revision),
                Map.entry("modelSelection", modelSelection), Map.entry("requestDigest", requestDigest),
                Map.entry("path", reference.get("path")), Map.entry("scopeRevision", reference.get("scopeRevision")),
                Map.entry("sha256", reference.get("sha256")));
    }

    private static ManagedAgentException blocked() {
        return new ManagedAgentException(409, "user_message_recovery_blocked", "External text dispatch blocked.");
    }
}
