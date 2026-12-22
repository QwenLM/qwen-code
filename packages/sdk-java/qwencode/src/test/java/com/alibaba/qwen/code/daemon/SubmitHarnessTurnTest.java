package com.alibaba.qwen.code.daemon;

import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import java.util.stream.IntStream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class SubmitHarnessTurnTest {
    private SubmitHarnessTurn.Builder turn() {
        return SubmitHarnessTurn.builder().session(new HarnessSessionRef("22222222-2222-4222-8222-222222222222",
                "client", "11111111-1111-4111-8111-111111111111", "/control", null, null, null))
                .promptId("33333333-3333-4333-8333-333333333333").addText("plan this")
                .payloadDigest(SubmitHarnessTurn.computePayloadDigest(List.of(Map.of("type", "text", "text", "plan this"))));
    }

    @Test
    void preservesLegacyWireShapeAndExplicitlyCarriesOnlyEnabledPlanSnapshots() {
        assertEquals(Map.of("mode", "yolo", "revision", 1L), turn().approvalSelection("yolo", 1).build().getApprovalSelection());
        assertEquals(Map.of("mode", "yolo", "revision", 1L), turn().approvalSelection("yolo", 1, false).build().getApprovalSelection());
        assertEquals(Map.of("mode", "yolo", "revision", 1L, "planMode", true),
                turn().approvalSelection("yolo", 1, true).build().getApprovalSelection());
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("yolo", 0, true));
    }

    @Test
    void carriesClassifierAndRuleSnapshotsAndOmitsEmptyRules() {
        var rules = Map.of("allow", List.of("Read"), "ask", List.<String>of(), "deny", List.of("Bash(rm *)"));
        assertEquals(Map.of("mode", "auto", "revision", 2L, "permissionRules", rules),
                turn().approvalSelection("auto", 2, false, rules).build().getApprovalSelection());
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("auto", 0));
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("auto", 0, false, rules));
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("default", 0, false, rules));
        var empty = Map.of("allow", List.<String>of(), "ask", List.<String>of(), "deny", List.<String>of());
        assertEquals(turn().approvalSelection("default", 1).build().getApprovalSelection(),
                turn().approvalSelection("default", 1, false, empty).build().getApprovalSelection());
        for (int count : List.of(32, 33, 35, 64)) {
            var expanded = Map.of(
                    "allow", IntStream.rangeClosed(1, count)
                            .mapToObj(i -> "Bash(example-cli read " + i + ")").collect(Collectors.toList()),
                    "ask", List.<String>of(),
                    "deny", List.<String>of());
            assertEquals(Map.of("mode", "default", "revision", 3L, "permissionRules", expanded),
                    turn().approvalSelection("default", 3, false, expanded).build().getApprovalSelection());
        }
        var sixtyFour = IntStream.rangeClosed(1, 64)
                .mapToObj(i -> "Bash(example-cli read " + i + ")").collect(Collectors.toList());
        var sixtyFive = IntStream.rangeClosed(1, 65)
                .mapToObj(i -> "Bash(example-cli read " + i + ")").collect(Collectors.toList());
        var thirtyThree = IntStream.rangeClosed(1, 33)
                .mapToObj(i -> "Bash(example-cli read " + i + ")").collect(Collectors.toList());
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("default", 3, false,
                Map.of("allow", sixtyFive, "ask", List.of(), "deny", List.of())));
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("default", 3, false,
                Map.of("allow", sixtyFour, "ask", List.of("Write"), "deny", List.of())));
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("default", 3, false,
                Map.of("allow", List.of(), "ask", thirtyThree, "deny", List.of())));
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("default", 3, false,
                Map.of("allow", List.of(), "ask", List.of(), "deny", thirtyThree)));
    }

    @Test
    void requestsEventIngestOnlyWhenAsked() {
        assertEquals(false, turn().build().toJson().containsKey("eventDelivery"));
        assertEquals(Map.of("mode", "ingest", "turnId", "turn-1"),
                turn().eventIngest("turn-1").build().toJson().get("eventDelivery"));
        assertThrows(IllegalArgumentException.class, () -> turn().eventIngest(""));
        assertThrows(IllegalArgumentException.class, () -> turn().eventIngest("t".repeat(65)));
    }

    @Test
    void hashesEveryInlineAttachmentByteRatherThanOnlyThePromptText() {
        var first = List.<Map<String, Object>>of(Map.of("type", "resource", "resource",
                Map.of("uri", "managed-input:///a.txt", "mimeType", "text/plain", "text", "first")));
        var next = List.<Map<String, Object>>of(Map.of("type", "resource", "resource",
                Map.of("uri", "managed-input:///a.txt", "mimeType", "text/plain", "text", "second")));
        assertNotEquals(SubmitHarnessTurn.computePayloadDigest(first), SubmitHarnessTurn.computePayloadDigest(next));
    }
}
