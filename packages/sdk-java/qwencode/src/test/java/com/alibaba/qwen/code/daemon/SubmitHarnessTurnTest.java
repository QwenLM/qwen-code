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
        var sixtyFour = IntStream.rangeClosed(1, 64)
                .mapToObj(i -> "Bash(example-cli read " + i + ")").collect(Collectors.toList());
        var expanded = Map.of("allow", sixtyFour, "ask", List.<String>of(), "deny", List.<String>of());
        assertEquals(Map.of("mode", "default", "revision", 3L, "permissionRules", expanded),
                turn().approvalSelection("default", 3, false, expanded).build().getApprovalSelection());
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("default", 3, false,
                Map.of("allow", sixtyFour, "ask", List.of("Write"), "deny", List.of())));
    }

    @Test
    void carriesTheShellEnvironmentWithRemovalsAndOmitsItWithoutOne() {
        assertEquals(false, turn().build().toJson().containsKey("shellEnvironment"));
        assertEquals(false, turn().shellEnvironment(null).build().toJson().containsKey("shellEnvironment"));
        var environment = new java.util.HashMap<String, String>();
        environment.put("RESOURCE_GROUP_ID", null);
        environment.put("PROJECT_ID", "alpha");
        var wire = turn().shellEnvironment(environment).build().toJson().get("shellEnvironment");
        environment.put("PROJECT_ID", "changed");
        assertEquals("{\"PROJECT_ID\":\"alpha\",\"RESOURCE_GROUP_ID\":null}", JsonSupport.encode(wire));
    }

    @Test
    void carriesTheHostInstructionsReferenceAndOmitsItWithoutOne() {
        assertEquals(false, turn().build().toJson().containsKey("hostInstructionsRef"));
        assertEquals(false, turn().hostInstructionsRef(null).build().toJson().containsKey("hostInstructionsRef"));
        Map<String, Object> ref = Map.of("resourceId", "host-instructions-a", "byteLength", 5L);
        assertEquals(ref, turn().hostInstructionsRef(ref).build().toJson().get("hostInstructionsRef"));
    }

    @Test
    void carriesTheDisabledSkillsAndOmitsThemWithoutAList() {
        assertEquals(false, turn().build().toJson().containsKey("disabledSkills"));
        assertEquals(false, turn().disabledSkills(null).build().toJson().containsKey("disabledSkills"));
        assertEquals(List.of("export"),
                turn().disabledSkills(List.of("export")).build().toJson().get("disabledSkills"));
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
