package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

class HarnessEventProjectorTest {
    private final HarnessEventProjector projector =
            new HarnessEventProjector();

    @Test
    void forwardsOnlyBoundedCommittedTodoSnapshots() {
        String snapshot = "[{\"id\":\"a\",\"content\":\"first\",\"status\":\"pending\"}]";
        Map<String, Object> update = Map.of("sessionUpdate", "tool_call_update",
                "toolCallId", "call-1", "name", "todo_write", "status", "completed",
                "todoSnapshot", snapshot, "rawOutput", "must-not-leak");
        ProjectedEvent committed = projector.project(new SourceEvent(1L,
                "managed_journal_event", Map.of("update", update), "prompt", Map.of()), "turn-1");
        assertThat(committed.data()).containsEntry("todoSnapshot", snapshot)
                .doesNotContainKey("rawOutput");
        ProjectedEvent uncommitted = projector.project(new SourceEvent(2L,
                "session_update", Map.of("update", update), "prompt", Map.of()), "turn-1");
        assertThat(uncommitted.data()).doesNotContainKey("todoSnapshot");
        for (Map<String, Object> refused : java.util.List.of(
                Map.<String, Object>of("name", "read_file", "status", "completed",
                        "todoSnapshot", snapshot),
                Map.<String, Object>of("name", "todo_write", "status", "failed",
                        "todoSnapshot", snapshot),
                Map.<String, Object>of("name", "todo_write", "status", "completed",
                        "todoSnapshot", "x".repeat(16 * 1024 + 1)))) {
            Map<String, Object> candidate = new java.util.LinkedHashMap<>(refused);
            candidate.put("sessionUpdate", "tool_call_update");
            candidate.put("toolCallId", "call-1");
            ProjectedEvent event = projector.project(new SourceEvent(3L,
                    "managed_journal_event", Map.of("update", candidate), "prompt", Map.of()), "turn-1");
            assertThat(event.data()).doesNotContainKey("todoSnapshot");
        }
    }

    @Test
    void projectsTextWithoutLeakingOtherUpdateFields() {
        ProjectedEvent event = projector.project(new SourceEvent(1L,
                "session_update", Map.of("update", Map.of(
                        "sessionUpdate", "agent_message_chunk",
                        "content", Map.of("type", "text", "text", "hello"),
                        "secret", "must-not-leak")), "prompt", Map.of()),
                "turn-1");

        assertThat(event.type()).isEqualTo("item.output_text.delta");
        assertThat(event.data()).containsEntry("text", "hello")
                .containsEntry("itemId", "item_turn-1_assistant")
                .containsEntry("contentPartId",
                        "part_turn-1_output_text");
        // containsEntry cannot prove absence: the raw update map must never
        // bleed through into the projected, persisted and re-streamed data.
        // The secret is nested two levels down, so absence is asserted on
        // the serialized form, which holds at any nesting depth.
        assertThat(event.data().toString()).doesNotContain("secret")
                .doesNotContain("must-not-leak");
    }

    @Test
    void mapsCancellationToATerminalState() {
        ProjectedEvent event = projector.project(new SourceEvent(2L,
                "turn_complete", Map.of("stopReason", "cancelled"),
                "prompt", Map.of()), "turn-1");

        assertThat(event.type()).isEqualTo("turn.cancelled");
        assertThat(event.terminalStatus()).isEqualTo("CANCELLED");
        assertThat(event.terminal()).isTrue();
    }

    @ParameterizedTest
    @CsvSource({
        "turn_complete, end_turn, turn.completed",
        "turn_complete, cancelled, turn.cancelled",
        "turn_error, , turn.failed"
    })
    void keepsOnlyValidTurnUsageOnTerminalEvents(String source, String stopReason, String type) {
        Map<String, Object> data = new HashMap<>();
        data.put("stopReason", stopReason);
        data.put("usage", Map.of("inputTokens", 300, "outputTokens", 30, "cachedReadTokens", 140, "secret", "x"));
        ProjectedEvent event = projector.project(new SourceEvent(2L, source, data, "prompt", Map.of()), "turn-1");
        assertThat(event.type()).isEqualTo(type);
        assertThat(event.data()).containsEntry("usage",
                Map.of("inputTokens", 300, "outputTokens", 30, "cachedReadTokens", 140));

        for (Object invalid : List.of("300", Map.of("inputTokens", 300),
                Map.of("inputTokens", -1, "outputTokens", 30),
                Map.of("inputTokens", 1.5, "outputTokens", 30))) {
            data.put("usage", invalid);
            assertThat(projector.project(new SourceEvent(2L, source, data, "prompt", Map.of()), "turn-1").data())
                    .doesNotContainKey("usage");
        }
    }

    @Test
    void redactsHarnessErrorDetails() {
        ProjectedEvent event = projector.project(new SourceEvent(3L,
                "turn_error", Map.of("code", "model_failed", "message",
                        "token=secret path=/private/workspace"),
                "prompt", Map.of()), "turn-1");

        assertThat(event.errorCode()).isEqualTo("model_failed");
        assertThat(event.data().toString()).doesNotContain("secret")
                .doesNotContain("/private/workspace");
    }

    @ParameterizedTest
    @CsvSource({
        "model_payment_required, HTTP 402, billing",
        "model_authentication_failed, HTTP 401, credentials",
        "model_access_denied, HTTP 403, permissions",
        "model_rate_limited, HTTP 429, later",
        "model_request_timeout, timed out, later",
        "model_request_rejected, rejected, configuration",
        "model_service_unavailable, unavailable, later",
        "model_request_failed, Model API request failed, logs"
    })
    void projectsSafeActionableModelApiFailures(String code,
            String cause, String action) {
        ProjectedEvent event = projector.project(new SourceEvent(3L,
                "turn_error", Map.of("code", code, "message",
                        "token=secret path=/private/workspace"),
                "prompt", Map.of()), "turn-1");

        assertThat(event.errorCode()).isEqualTo(code);
        assertThat(event.errorMessage()).contains(cause).contains(action);
        assertThat(event.terminalStatus()).isEqualTo("FAILED");
        assertThat(event.data()).containsEntry("message", event.errorMessage());
        assertThat(event.data().toString()).doesNotContain("secret")
                .doesNotContain("/private/workspace");
    }

    @Test
    void toolCallIdentityMatchesTheStoredProjectionRule() {
        ProjectedEvent event = projector.project(new SourceEvent(5L,
                "session_update", Map.of("update", Map.of(
                        "sessionUpdate", "tool_call", "toolCallId",
                        "call-1")), "prompt", Map.of()), "turn-1");

        // EventIdentity's version-1 rule names the Item for the stored
        // event and the published tool result; a projector-side divergence
        // splits the call into an orphan in_progress Item and a separate
        // result Item, so assert against the authority, not a re-derived
        // literal.
        assertThat(event.data().get("itemId"))
                .isEqualTo(EventIdentity.of("item.tool_call.updated",
                        "turn-1", 5L, Map.of("callId", "call-1"), null)
                        .itemId());
    }

    @Test
    void sourcePrefixedCallIdDoesNotCollideWithTheNoIdFallback() {
        ProjectedEvent called = projector.project(new SourceEvent(1L,
                "session_update", Map.of("update", Map.of(
                        "sessionUpdate", "tool_call", "toolCallId",
                        "source:7")), "prompt", Map.of()), "turn-1");
        ProjectedEvent fallback = projector.project(new SourceEvent(7L,
                "session_update", Map.of("update", Map.of(
                        "sessionUpdate", "tool_call_update")),
                "prompt", Map.of()), "turn-1");

        // Both identities used to hash identically: the literal callId
        // "source:<n>" matched the no-id fallback for SourceEvent.id = n.
        assertThat(called.data().get("itemId"))
                .isNotEqualTo(fallback.data().get("itemId"));
    }

    @Test
    void projectsToolCallsWithoutLeakingOtherUpdateFields() {
        ProjectedEvent event = projector.project(new SourceEvent(7L,
                "session_update", Map.of("update", Map.of(
                        "sessionUpdate", "tool_call",
                        "toolCallId", "tool-1",
                        "name", "read_file",
                        "title", "Read file",
                        "status", "completed",
                        "rawInput", Map.of("path", "/private/workspace"),
                        "secret", "must-not-leak")), "prompt", Map.of()),
                "turn-1");

        assertThat(event.type()).isEqualTo("item.tool_call.updated");
        assertThat(event.data()).containsEntry("toolCallId", "tool-1")
                .containsEntry("name", "read_file")
                .containsEntry("sourceSequence", 7L)
                .containsEntry("title", "Read file")
                .containsEntry("status", "completed");
        // The same allowlist guards the tool path: the raw update map must
        // never bleed through, at any nesting depth.
        assertThat(event.data().toString()).doesNotContain("secret")
                .doesNotContain("must-not-leak")
                .doesNotContain("/private/workspace")
                .doesNotContain("rawInput");
    }

    @Test
    void carriesBooleanMachineTitleProvenanceFromTheUpdateMeta() {
        for (boolean flag : java.util.List.of(true, false)) {
            ProjectedEvent event = projector.project(new SourceEvent(8L,
                    "session_update", Map.of("update", Map.of(
                            "sessionUpdate", "tool_call",
                            "toolCallId", "call-1",
                            "name", "write_file",
                            "title", "WriteFile: Writing to notes.md",
                            "_meta", Map.of("titleIsMachine", flag))),
                    "prompt", Map.of()), "turn-1");
            assertThat(event.data())
                    .containsEntry("title", "WriteFile: Writing to notes.md")
                    .containsEntry("titleIsMachine", flag);
        }
        for (Object refused : java.util.List.of("true", 1, Map.<String, Object>of())) {
            ProjectedEvent event = projector.project(new SourceEvent(9L,
                    "session_update", Map.of("update", Map.of(
                            "sessionUpdate", "tool_call",
                            "toolCallId", "call-1",
                            "_meta", Map.of("titleIsMachine", refused))),
                    "prompt", Map.of()), "turn-1");
            assertThat(event.data()).doesNotContainKey("titleIsMachine");
        }
        ProjectedEvent absent = projector.project(new SourceEvent(10L,
                "session_update", Map.of("update", Map.of(
                        "sessionUpdate", "tool_call",
                        "toolCallId", "call-1")), "prompt", Map.of()), "turn-1");
        assertThat(absent.data()).doesNotContainKey("titleIsMachine");
    }

    @Test
    void substitutesTheSafeFallbackCodeForAnOutOfAlphabetErrorCode() {
        ProjectedEvent event = projector.project(new SourceEvent(4L,
                "turn_error", Map.of("code", "sql=1; DROP TABLE users --",
                        "message", "tagged"), "prompt", Map.of()), "turn-1");

        assertThat(event.errorCode()).isEqualTo("hosted_harness_error");
        assertThat(event.type()).isEqualTo("turn.failed");
        assertThat(event.data().toString()).doesNotContain("DROP TABLE");
    }

    @Test
    void substitutesTheSafeFallbackCodeForAnOversizeErrorCode() {
        ProjectedEvent oversize = projector.project(new SourceEvent(5L,
                "turn_error", Map.of("code", "a".repeat(129), "message",
                        "tagged"), "prompt", Map.of()), "turn-1");
        ProjectedEvent atBound = projector.project(new SourceEvent(6L,
                "turn_error", Map.of("code", "b".repeat(128), "message",
                        "tagged"), "prompt", Map.of()), "turn-2");

        assertThat(oversize.errorCode()).isEqualTo("hosted_harness_error");
        assertThat(oversize.type()).isEqualTo("turn.failed");
        assertThat(atBound.errorCode()).isEqualTo("b".repeat(128));
    }

    @Test
    void projectsToolResultLifecycleWithoutPublishingThePrivateRecord() {
        ProjectedEvent event = projector.project(new SourceEvent(6L,
                "managed_journal_event", Map.of(
                        "record", Map.of("text", "private output"),
                        "update", Map.of("sessionUpdate", "tool_call_update",
                                "toolCallId", "model-call", "name", "read_file",
                                "status", "completed")),
                "prompt", Map.of()), "turn-1");

        assertThat(event.type()).isEqualTo("item.tool_call.updated");
        assertThat(event.data()).containsEntry("toolCallId", "model-call")
                .containsEntry("status", "completed");
        assertThat(event.data().toString()).doesNotContain("private output")
                .doesNotContain("record");
    }

    @Test
    void projectsConfiguredRoundLimitWithASafeActionableMessage() {
        ProjectedEvent event = projector.project(new SourceEvent(4L,
                "turn_error", Map.of("code", "hosted_turn_limit_exceeded",
                        "message", "token=secret path=/private/workspace"),
                "prompt", Map.of()), "turn-1");

        assertThat(event.errorCode()).isEqualTo("hosted_turn_limit_exceeded");
        assertThat(event.errorMessage()).isEqualTo(
                "The Hosted Harness Turn reached its configured model round limit.");
        assertThat(event.data().toString()).doesNotContain("secret")
                .doesNotContain("/private/workspace");
    }

    @Test
    void projectsDeadlineExpiryAsAClassifiedFailure() {
        ProjectedEvent event = projector.project(new SourceEvent(4L,
                "turn_error", Map.of("code", "hosted_turn_deadline_exceeded",
                        "message",
                        "The Hosted Harness Turn exceeded its deadline."),
                "prompt", Map.of()), "turn-1");

        assertThat(event.type()).isEqualTo("turn.failed");
        assertThat(event.terminal()).isTrue();
        assertThat(event.terminalStatus()).isEqualTo("FAILED");
        assertThat(event.errorCode())
                .isEqualTo("hosted_turn_deadline_exceeded");
    }
}
