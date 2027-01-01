package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Row;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;

/**
 * The operations that move a delegation's record in the delegating Session's
 * journal, as the Hosted Harness's child operation route takes them. The relay
 * and the close cascade send the same ones through different calls.
 */
final class DelegationOperations {
    private DelegationOperations() {
    }

    static Map<String, Object> of(String kind, String childRunId) {
        Map<String, Object> operation = new LinkedHashMap<>();
        operation.put("operationId", UUID.randomUUID().toString());
        operation.put("kind", kind);
        operation.put("childRunId", childRunId);
        return operation;
    }

    /** Names the target in a record that does not name it yet. */
    static void attach(JsonNode record, Row row, Consumer<Map<String, Object>> send) {
        String execution = record.path("run").path("execution").asText();
        if ("intent".equals(execution)) {
            send.accept(of("dispatch_started", row.childRunId()));
        }
        if ("intent".equals(execution) || "dispatch_started".equals(execution)) {
            Map<String, Object> attach = of("attach", row.childRunId());
            attach.put("targetSessionId", row.targetSessionId());
            attach.put("targetTurnId", row.targetTurnId());
            send.accept(attach);
        }
    }

    /** Ends a stopped delegation; {@code started} says whether it had a target. */
    static Map<String, Object> cancelled(Row row) {
        Map<String, Object> cancelled = of("close_scope", row.childRunId());
        cancelled.put("started", row.hasTarget());
        return cancelled;
    }
}
