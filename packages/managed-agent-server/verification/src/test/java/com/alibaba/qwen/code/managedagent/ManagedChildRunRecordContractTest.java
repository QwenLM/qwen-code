package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedDelegationRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ManagedChildRunRecordContractTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void pinsTheKeysAndStopReasonVocabulary() throws IOException {
        JsonNode fixtures = fixtures();
        assertEquals(List.of("commandRef", "exitCode", "exitSignal", "kind",
                "outputRef", "ownerScopeId", "run", "shellId",
                "startReceiptRef", "stopReason", "stopRequested"),
                jsonList(fixtures.required("keys")));
        assertEquals(List.of("commandRef", "kind", "ownerScopeId", "shellId"),
                jsonList(fixtures.required("fixedKeys")));
        JsonNode reasons = fixtures.required("stopReasons");
        for (String state : List.of("settled", "failed", "cancelled")) {
            assertEquals(ManagedExtensionRecords.CHILD_STOP_REASONS.get(state),
                    jsonList(reasons.required(state)), state);
        }
        assertEquals(List.of("childRunId", "childSessionId", "completion",
                "depth", "inputRef", "kind", "ownerScopeId",
                "predecessorChildRunId", "resultRef", "resultVersion",
                "rootSessionId", "run", "stopReason", "stopRequested",
                "terminalReceiptRef", "workingDirectory", "workspaceMode"),
                jsonList(fixtures.required("childAgentKeys")));
        assertEquals(List.of("childRunId", "completion", "depth", "inputRef",
                "kind", "ownerScopeId", "predecessorChildRunId",
                "rootSessionId", "workingDirectory", "workspaceMode"),
                jsonList(fixtures.required("childAgentFixedKeys")));
        JsonNode agentReasons = fixtures.required("childAgentStopReasons");
        for (String state : List.of("settled", "failed", "cancelled")) {
            assertEquals(ManagedExtensionRecords.CHILD_AGENT_STOP_REASONS
                    .get(state), jsonList(agentReasons.required(state)), state);
        }
        assertEquals(List.of("childRunId", "completion", "inputRef", "kind",
                "ownerScopeId", "resultRef", "resultVersion", "run",
                "stopReason", "stopRequested", "targetSessionId",
                "targetTurnId", "targetWorkspaceId", "terminalReceiptRef"),
                jsonList(fixtures.required("sessionDelegationKeys")));
        assertEquals(List.of("childRunId", "completion", "inputRef", "kind",
                "ownerScopeId", "targetWorkspaceId"),
                jsonList(fixtures.required("sessionDelegationFixedKeys")));
        JsonNode delegationReasons = fixtures.required(
                "sessionDelegationStopReasons");
        for (String state : List.of("settled", "failed", "cancelled")) {
            assertEquals(ManagedDelegationRecords.STOP_REASONS.get(state),
                    jsonList(delegationReasons.required(state)), state);
        }
    }

    private static List<String> jsonList(JsonNode node) {
        List<String> values = new java.util.ArrayList<>();
        node.forEach(each -> values.add(each.textValue()));
        return values;
    }

    @Test
    void validatesTheSharedRecordsAndStarts() throws IOException {
        JsonNode fixtures = fixtures();
        for (JsonNode fixture : fixtures.get("cases")) {
            String domain = fixture.get("domain").textValue();
            String template = fixture.hasNonNull("template")
                    ? fixture.get("template").textValue() : domain;
            String id = fixture.get("id").textValue();
            var body = ManagedExtensionProjection.RECORD_BODIES.get(domain);
            JsonNode base = java.util.Objects.requireNonNull(
                    fixtures.get("templates").get(template),
                    () -> "case " + id + " names an unknown template");
            JsonNode record = merge(base, fixture.get("patch"));
            // The kind the merged record carries decides the task kind, so
            // each valid case pins its own mapping: a Shell projects
            // background_shell, a child Session kind its own name.
            if (fixture.get("valid").booleanValue()) {
                String kind = record.get("kind").textValue();
                assertEquals("shell".equals(kind) ? "background_shell" : kind,
                        body.taskKindOf().apply(record), id);
            }
            if (fixture.get("valid").booleanValue()) {
                body.require().accept(record);
            } else {
                InvalidRecordException refused = assertThrows(InvalidRecordException.class,
                        () -> body.require().accept(record), id);
                // Every invalid case names the clause that must refuse it,
                // so a masked guard can never slip a fixture green.
                assertTrue(refused.getMessage().contains(fixture.get("error").textValue()),
                        id + ": " + refused.getMessage());
            }
            assertEquals(fixture.get("start").booleanValue(), body.isStart().test(record), id);
        }
    }

    @Test
    void validatesTheSharedSuccessors() throws IOException {
        JsonNode fixtures = fixtures();
        for (JsonNode fixture : fixtures.get("successors")) {
            String domain = fixture.get("domain").textValue();
            String template = fixture.hasNonNull("template")
                    ? fixture.get("template").textValue() : domain;
            JsonNode base = java.util.Objects.requireNonNull(
                    fixtures.get("templates").get(template),
                    () -> "successor " + fixture.get("id").textValue()
                            + " names an unknown template");
            assertEquals(fixture.get("valid").booleanValue(),
                    ManagedExtensionProjection.RECORD_BODIES.get(domain).isSuccessor().test(
                            merge(base, fixture.get("before")), merge(base, fixture.get("after"))),
                    fixture.get("id").textValue());
        }
    }

    @Test
    void classifiesEachChildSessionKindByName() throws IOException {
        JsonNode templates = fixtures().get("templates");
        assertTrue(ManagedExtensionRecords.isChildSessionRun(
                templates.get("child_agent")));
        assertTrue(ManagedExtensionRecords.isChildSessionRun(
                templates.get("workflow")));
        assertFalse(ManagedExtensionRecords.isChildSessionRun(
                templates.get("child_run")));
        // A delegation's target is no child Session, but its result comes
        // back through the same acceptance.
        JsonNode delegation = templates.get("session_delegation");
        assertFalse(ManagedExtensionRecords.isChildSessionRun(delegation));
        assertTrue(ManagedExtensionRecords.returnsAcceptedResult(delegation));
        assertTrue(ManagedExtensionRecords.returnsAcceptedResult(
                templates.get("child_agent")));
        assertFalse(ManagedExtensionRecords.returnsAcceptedResult(
                templates.get("child_run")));
        // The validator refuses any other kind before these run; past it, an
        // unlisted kind still joins no child Session rule and projects no
        // task kind by default.
        ObjectNode unlisted = templates.get("child_agent").deepCopy();
        unlisted.put("kind", "unregistered");
        assertFalse(ManagedExtensionRecords.isChildSessionRun(unlisted));
        assertThrows(InvalidRecordException.class,
                () -> ManagedExtensionRecords.childRunTaskKind(unlisted));
    }

    static JsonNode fixtures() throws IOException {
        Path directory = Path.of("").toAbsolutePath();
        while (directory != null) {
            Path path = directory.resolve("packages/core/src/managed-runtime/contracts/managed-child-run-record-v1.fixtures.json");
            if (Files.exists(path)) {
                return JSON.readTree(Files.readString(path));
            }
            directory = directory.getParent();
        }
        throw new IOException("Child run contract fixtures not found");
    }

    static JsonNode merge(JsonNode base, JsonNode patch) {
        ObjectNode value = base == null || !base.isObject() ? JSON.createObjectNode() : base.deepCopy();
        patch.fields().forEachRemaining(entry -> value.set(entry.getKey(), entry.getValue().isObject()
                ? merge(value.get(entry.getKey()), entry.getValue()) : entry.getValue().deepCopy()));
        return value;
    }
}
