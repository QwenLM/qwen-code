package com.alibaba.qwen.code.daemon;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;
import org.junit.jupiter.api.Test;

class HostedAgentDefinitionRequestTest {
    private static final String SESSION = "22222222-2222-4222-8222-222222222222";

    @Test
    void initialExtensionSelectionSurvivesCreateAndEveryLoadCopy() {
        var selection = Map.<String, Object>of("operationId", SESSION, "actorKey", "a".repeat(64),
                "expectedRevision", 0, "extensions", java.util.List.of());
        assertFalse(CreateHarnessSession.builder().harnessSessionId(SESSION).build().toJson().containsKey("initialSelection"));
        assertEquals(selection, CreateHarnessSession.builder().harnessSessionId(SESSION)
                .initialSelection(selection).build().toJson().get("initialSelection"));
        var original = new LoadHarnessSession(SESSION).withInitialSelection(selection);
        for (var load : java.util.List.of(original, original.withChildWorkspaces(true), original.withForegroundOnly(true),
                original.forLifecycle("close", 1), original.withStoppedMessages())) {
            assertEquals(selection, load.toJson().get("initialSelection"));
        }
    }

    @Test
    void externalPackageChildrenAreOptInAcrossCreateAndRecoveryCopies() {
        var create = CreateHarnessSession.builder().harnessSessionId(SESSION).toolProfile("hosted-workspace-shell/1")
                .publicChildAgentsVersion(1);
        assertFalse(create.build().toJson().containsKey("externalPackageChildren"));
        assertEquals(true, create.externalPackageChildren(true).build().toJson().get("externalPackageChildren"));
        var load = new LoadHarnessSession(SESSION).withPublicChildAgentsVersion(1);
        assertFalse(load.toJson().containsKey("externalPackageChildren"));
        var enabled = load.withExternalPackageChildren(true).withForegroundOnly(false).withChildWorkspaces(false)
                .withStoppedMessages().forLifecycle("close", 1);
        assertEquals(true, enabled.toJson().get("externalPackageChildren"));
    }

    @Test
    void sessionSkillReferencesSurviveEveryLoadCopy() {
        var ref = Map.<String, Object>of("resourceId", "skills", "kind", "managed-agent-skills",
                "schemaVersion", 1, "byteLength", 128, "digest", "d".repeat(64));
        assertEquals(ref, CreateHarnessSession.builder().harnessSessionId(SESSION)
                .sessionSkillsRef(ref).build().toJson().get("sessionSkillsRef"));
        var original = new LoadHarnessSession(SESSION).withSessionSkillsRef(ref);
        for (var load : java.util.List.of(original, original.withChildWorkspaces(true),
                original.withForegroundOnly(true), original.forLifecycle("close", 1), original.withStoppedMessages())) {
            assertEquals(ref, load.toJson().get("sessionSkillsRef"));
        }
    }

    @Test
    void instructionReferencesAreSentOnlyWhenSet() {
        var workspace = Map.<String, Object>of("resourceId", "workspace-instructions-" + "a".repeat(64),
                "kind", "managed-workspace-instructions", "schemaVersion", 1, "byteLength", 5, "digest", "a".repeat(64));
        var wire = CreateHarnessSession.builder().harnessSessionId(SESSION)
                .workspaceInstructionsRef(workspace).userInstructionsRef(null).build().toJson();
        assertEquals(workspace, wire.get("workspaceInstructionsRef"));
        assertFalse(wire.containsKey("userInstructionsRef"));
        assertFalse(wire.containsKey("workspaceRulesRef"));
        var rules = Map.<String, Object>of("resourceId", "workspace-rules-" + "b".repeat(64),
                "kind", "managed-workspace-rules", "schemaVersion", 1, "byteLength", 7, "digest", "b".repeat(64));
        assertEquals(rules, CreateHarnessSession.builder().harnessSessionId(SESSION).workspaceRulesRef(rules)
                .build().toJson().get("workspaceRulesRef"));
    }

    @Test
    void shellLoadsRetainTheDefinitionAndSuppressionThroughEveryCopy() {
        Map<String, Object> identity = Map.of("agentId", "agent_" + "a".repeat(32),
                "revision", "1", "digest", "b".repeat(64));
        LoadHarnessSession original = new LoadHarnessSession(SESSION, null,
                true, "hosted-workspace-shell/1", true, true, true)
                .withAgentDefinition(identity);
        for (LoadHarnessSession load : java.util.List.of(
                original.withChildWorkspaces(true),
                original.forLifecycle("close-1", 2),
                original.withStoppedMessages(),
                original.withChildWorkspaces(true).forLifecycle("close-1", 2)
                        .withStoppedMessages())) {
            Map<String, Object> wire = load.toJson();
            assertEquals(identity, wire.get("agentDefinition"));
            assertEquals("hosted-workspace-shell/1", wire.get("toolProfile"));
            assertTrue((Boolean) wire.get("suppressChildAgents"));
            assertTrue((Boolean) wire.get("passiveManagedRuntimeRecovery"));
            assertTrue((Boolean) wire.get("driveRuntimeRecovery"));
            assertTrue((Boolean) wire.get("cancellationTakeover"));
        }
    }

    @Test
    void createDeliversTheFullPinAndLifecycleLoadRetainsOnlyTheIdentity() {
        Map<String, Object> identity = Map.of("agentId", "agent_" + "a".repeat(32),
                "revision", "1", "digest", "b".repeat(64));
        Map<String, Object> full = Map.of("agentId", identity.get("agentId"),
                "revision", "1", "digest", identity.get("digest"),
                "model", Map.of("id", "configured"),
                "instructionsRef", Map.of("resourceId", "instructions",
                        "kind", "managed-agent-instructions", "schemaVersion", 1,
                        "byteLength", 4, "digest", "c".repeat(64)));
        Map<String, Object> create = CreateHarnessSession.builder().harnessSessionId(SESSION)
                .agentDefinition(full).lineage(SESSION, SESSION, "child-run-1", 1)
                .build().toJson();
        assertEquals(full, create.get("agentDefinition"));
        assertEquals(Map.of("parentSessionId", SESSION, "rootSessionId", SESSION,
                "parentChildRunId", "child-run-1", "depth", 1), create.get("lineage"));
        Map<String, Object> load = new LoadHarnessSession(SESSION)
                .withAgentDefinition(identity).forLifecycle("close-1", 2).toJson();
        assertEquals(identity, load.get("agentDefinition"));
        assertFalse(((Map<?, ?>) load.get("agentDefinition")).containsKey("model"));
        assertEquals(Map.of("operationId", "close-1", "claimGeneration", 2L),
                load.get("lifecycleAuthority"));
    }
}
