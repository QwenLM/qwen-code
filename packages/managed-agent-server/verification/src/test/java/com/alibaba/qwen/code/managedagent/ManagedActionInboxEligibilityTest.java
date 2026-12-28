package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Action;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.ScopedAction;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.session.ActionResponseCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class ManagedActionInboxEligibilityTest {
    private static final String TENANT = "tenant";
    private static final String ACTOR = "actor";
    private static final String ROOT = "11111111-1111-1111-1111-111111111111";
    private static final String CHILD = "22222222-2222-2222-2222-222222222222";
    private static final String ROOT_ACTION = "tool_approval_00000000000000000000000000000001";
    private static final String CHILD_ACTION = "tool_approval_00000000000000000000000000000002";

    private final ObjectMapper json = new ObjectMapper();
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final ManagedActionStore actions = mock(ManagedActionStore.class);
    private final ManagedExtensionRecordStore resources = mock(ManagedExtensionRecordStore.class);
    private final ManagedActionService service = new ManagedActionService(
            sessions, actions, resources, mock(ActionResponseCoordinator.class),
            new RequestDigests(), Clock.fixed(Instant.ofEpochMilli(1_000), ZoneOffset.UTC), json);

    @Test
    void webShellEligibilityAddsNoRepositoryReads() throws Exception {
        SessionRecord root = mock(SessionRecord.class);
        when(root.sessionId()).thenReturn(ROOT);
        when(root.confirmedNonPlanRoot()).thenReturn(true);
        when(root.status()).thenReturn("ACTIVE");
        when(root.toolProfile()).thenReturn(WorkspaceToolProfiles.FILES);
        when(root.publicChildAgentsVersion()).thenReturn(1);
        when(sessions.requireReadableSession(TENANT, ACTOR, ROOT)).thenReturn(root);
        StoredResource resource = resource();
        when(resources.readCommittedResource(eq(TENANT), eq(ROOT), any(JsonNode.class)))
                .thenReturn(resource);
        when(actions.listWithChildren(TENANT, ROOT, null, null, null, 21))
                .thenReturn(List.of(
                        new ScopedAction(ROOT, action(ROOT_ACTION, "prompt-root", resource)),
                        new ScopedAction(CHILD, action(CHILD_ACTION, "prompt-child", null))));
        when(actions.packageChildGrant(TENANT, ACTOR, ROOT, CHILD)).thenReturn(Optional.empty());
        when(actions.publicTurnId(TENANT, ROOT, "prompt-root")).thenReturn(Optional.empty());
        when(actions.publicTurnId(TENANT, CHILD, "prompt-child")).thenReturn(Optional.empty());

        var publicPage = service.listPublic(TENANT, ACTOR, ROOT, null, 20, true);
        assertThat(publicPage.data()).hasSize(2);
        verifyReads();

        clearInvocations(sessions, actions, resources);
        var webPage = service.listWebShell(TENANT, ACTOR, ROOT, null, 20, true);
        assertThat(webPage.data()).hasSize(2);
        assertThat(webPage.data().get(0).path("inboxResponseEligible").asBoolean()).isTrue();
        assertThat(webPage.data().get(1).path("inboxResponseEligible").asBoolean()).isFalse();
        verifyReads();
    }

    private Action action(String id, String turnId, StoredResource resource) {
        ObjectNode options = json.createObjectNode()
                .put("v", 3)
                .put("inputRevision", 1)
                .put("policyRevision", "hosted-tool-approval/1")
                .put("createdAt", 200)
                .put("expiresAt", 9_007_199_254_740_991L)
                .put("functionCallId", "call-" + id)
                .put("toolName", "write_file")
                .put("turnId", turnId);
        if (resource != null) {
            options.putObject("inputRef")
                    .put("resourceId", resource.resourceId())
                    .put("kind", resource.kind())
                    .put("schemaVersion", resource.schemaVersion())
                    .put("byteLength", resource.byteLength())
                    .put("digest", resource.digest());
        }
        var choices = options.putArray("options");
        choices.addObject().put("id", "allow").put("label", "Allow");
        choices.addObject().put("id", "deny").put("label", "Deny");
        return new Action(id, "requested", options, null, null);
    }

    private StoredResource resource() throws Exception {
        var payload = json.createObjectNode().put("toolName", "write_file");
        payload.putObject("input").put("file_path", "notes.md").put("content", "hello");
        var wrapper = json.createObjectNode()
                .put("harnessSessionId", ROOT)
                .put("runtimeSessionId", "runtime")
                .put("payloadJson", json.writeValueAsString(payload));
        byte[] bytes = json.writeValueAsBytes(wrapper);
        return new StoredResource("res-inbox", "managed-tool-input", 1, bytes.length, "digest", bytes);
    }

    private void verifyReads() {
        verify(sessions).requireReadableSession(TENANT, ACTOR, ROOT);
        verify(sessions).requireReadableSession(TENANT, ACTOR, CHILD);
        verify(actions).listWithChildren(TENANT, ROOT, null, null, null, 21);
        verify(actions).publicTurnId(TENANT, ROOT, "prompt-root");
        verify(actions).publicTurnId(TENANT, CHILD, "prompt-child");
        verify(actions).packageChildGrant(TENANT, ACTOR, ROOT, CHILD);
        verify(resources).readCommittedResource(eq(TENANT), eq(ROOT), any(JsonNode.class));
        verifyNoMoreInteractions(sessions, actions, resources);
    }
}
