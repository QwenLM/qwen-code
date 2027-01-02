package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.DirectModelSelection;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Pins the P0 convergence of the workspace-session creation chain: the
 * contract declares exactly one insertWorkspaceSessionCommand, taking the
 * named command, and the count may ratchet down, never up.
 */
class SessionCreationCommandContractTest {
    @Test
    void theContractDeclaresExactlyOneWorkspaceCreationEntry() {
        List<Method> entries = Arrays.stream(AgentStateStore.class.getMethods())
                .filter(method -> method.getName().equals("insertWorkspaceSessionCommand"))
                .toList();
        assertThat(entries).hasSize(1);
        assertThat(entries.get(0).getParameterTypes())
                .containsExactly(SessionCreationCommand.class);
    }

    @Test
    void theBuilderNamesEveryComponentAndKeepsTheFormerDefaults() {
        SessionCreationCommand command = SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("actor")
                .idempotencyKey("key")
                .requestDigest("digest")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("ws", "."))
                .build();
        assertThat(command.tenantId()).isEqualTo("tenant");
        assertThat(command.actorId()).isEqualTo("actor");
        assertThat(command.idempotencyKey()).isEqualTo("key");
        assertThat(command.requestDigest()).isEqualTo("digest");
        assertThat(command.agentId()).isEqualTo("qwen-code");
        assertThat(command.selection()).isEqualTo(new WorkspaceSelection("ws", "."));
        assertThat(command.requestedRevision()).isNull();
        assertThat(command.title()).isNull();
        assertThat(command.input()).isEmpty();
        assertThat(command.payloadDigest()).isNull();
        assertThat(command.requestedApprovalMode()).isNull();
        assertThat(command.approvalSelectionSupported()).isFalse();
        assertThat(command.externalShellApprovalSelectionSupported()).isFalse();
        assertThat(command.requestedPlanMode()).isNull();
        assertThat(command.planModeSupported()).isFalse();
        assertThat(command.skills()).isEmpty();
        assertThat(command.publicChildrenSupported()).isFalse();
        assertThat(command.sessionSkillsSupported()).isFalse();
        assertThat(command.modelId()).isNull();
        assertThat(command.extensionPins()).isNull();
        assertThat(command.extensionSelection()).isNull();
        assertThat(command.extensionLifecycleProfiles()).isEqualTo(Set.of());
        assertThat(command.worktree()).isNull();
        assertThat(command.modelConfig()).isNull();
        assertThat(command.memoryStoreId()).isNull();
        assertThat(command.requestedToolProfile()).isNull();
        assertThat(command.sessionId()).isNull();
        assertThat(command.reasoningEffort()).isNull();
        assertThat(command.reasoningEffortSupported()).isFalse();
        assertThat(command.askUserQuestionEnabled()).isTrue();
        assertThat(command.hostModelCatalogSupported()).isFalse();
        assertThat(command.shellEnvironment()).isNull();
        assertThat(command.hostInstructions()).isNull();
        assertThat(command.delegation()).isNull();
        assertThat(command.disabledSkills()).isNull();
        assertThat(command.directModel()).isNull();
        assertThat(command.modelReasoningSupported()).isFalse();
        assertThat(SessionCreationCommand.builder().memoryStoreId("memory-store").build().memoryStoreId())
                .isEqualTo("memory-store");
        assertThat(SessionCreationCommand.builder().requestedToolProfile("workspace-external-files/1").build().requestedToolProfile())
                .isEqualTo("workspace-external-files/1");
        assertThat(SessionCreationCommand.builder().sessionId("session").build().sessionId()).isEqualTo("session");
        assertThat(SessionCreationCommand.builder().reasoningEffort("high").build().reasoningEffort())
                .isEqualTo("high");
        assertThat(SessionCreationCommand.builder().reasoningEffortSupported(true).build().reasoningEffortSupported())
                .isTrue();
        assertThat(SessionCreationCommand.builder().askUserQuestionEnabled(false).build().askUserQuestionEnabled())
                .isFalse();
        assertThat(SessionCreationCommand.builder().hostModelCatalogSupported(true).build().hostModelCatalogSupported())
                .isTrue();
        assertThat(SessionCreationCommand.builder().shellEnvironment(Map.of("A", "1")).build().shellEnvironment())
                .containsExactly(Map.entry("A", "1"));
        assertThat(SessionCreationCommand.builder().hostInstructions("Page: Alpha.").build().hostInstructions())
                .isEqualTo("Page: Alpha.");
        assertThat(SessionCreationCommand.builder().disabledSkills(List.of("export")).build().disabledSkills())
                .containsExactly("export");
        var directModel = new DirectModelSelection("model", null, null, null);
        assertThat(SessionCreationCommand.builder().directModel(directModel).build().directModel()).isSameAs(directModel);
        assertThat(SessionCreationCommand.builder().modelReasoningSupported(true).build().modelReasoningSupported())
                .isTrue();
        var extensionSelection = new ExtensionPackages.Selection() { };
        assertThat(SessionCreationCommand.builder().extensionSelection(extensionSelection).build().extensionSelection())
                .isSameAs(extensionSelection);
        var delegation = new DelegationOrigin("session", "run", Set.of("person"));
        assertThat(SessionCreationCommand.builder().delegation(delegation).build().delegation())
                .isEqualTo(delegation);
        assertThat(SessionCreationCommand.builder().externalShellApprovalSelectionSupported(true).build()
                .externalShellApprovalSelectionSupported()).isTrue();
        assertThat(SessionCreationCommand.class.getRecordComponents()).hasSize(37);
        assertThat(SessionCreationCommand.class.getDeclaredConstructors()).hasSize(1);
    }

    @Test
    void anImplementationThatHasNotOptedInFailsClosed() {
        AgentStateStore partial = org.mockito.Mockito.mock(
                AgentStateStore.class, org.mockito.Mockito.CALLS_REAL_METHODS);
        assertThatThrownBy(() -> partial.insertWorkspaceSessionCommand(
                SessionCreationCommand.builder().tenantId("tenant").build()))
                .isInstanceOf(UnsupportedOperationException.class)
                .hasMessage("Workspace session creation is unavailable");
    }
}
