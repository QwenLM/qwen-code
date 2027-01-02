package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.PromptReceipt;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.instructions.ManagedSessionInstructions;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class QwenHostedHarnessShellEnvironmentTest {
    private static final String TENANT = "tenant-a";
    private static final String SESSION_ID = "33333333-3333-4333-8333-333333333333";
    private static final String BOOT_ID = "11111111-1111-4111-8111-111111111111";
    private static final String PROMPT_ID = "66666666-6666-4666-8666-666666666666";
    private static final List<Map<String, Object>> CONTENT = List.of(Map.of("type", "text", "text", "hi"));
    private static final String DIGEST = SubmitHarnessTurn.computePayloadDigest(CONTENT);
    private static final ToolResultResourceRef INSTRUCTIONS = new ToolResultResourceRef("host-instructions-a",
            "managed-host-instructions", 1, 5, "a".repeat(64));

    @Test
    void aSessionWithValuesNeverGoesToAnOlderHarness() {
        var sessions = mock(AgentStateStore.class);
        var older = connector(sessions, List.of("model-selection/1"));
        assertThat(older.supportsShellEnvironment()).isFalse();
        assertThat(connector(sessions, List.of("shell-environment/1")).supportsShellEnvironment()).isTrue();

        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false));
        assertThat(older.serves(TENANT, SESSION_ID, null)).isTrue();
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(true)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(true));
        assertThat(older.serves(TENANT, SESSION_ID, null)).isFalse();

        // The values of one Turn count too: the Session itself never had any.
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(new SessionRecord(TENANT, SESSION_ID, "qwen-code",
                null, null, "ACTIVE", null, null, 0, 0, 0, 0, 0, null, 0, new ContextBinding(TENANT, "workspace", 1,
                        "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default", null));
        activeTurn(sessions);
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(new TurnSelection(null, Map.of("PROJECT_ID", "alpha")));
        assertThat(older.serves(TENANT, SESSION_ID, null)).isFalse();
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(null, null));
        assertThat(older.serves(TENANT, SESSION_ID, null)).isTrue();
    }

    @Test
    void submitSendsTheFrozenValuesAndRefusesAnOlderHarnessBeforeSending() {
        var sessions = mock(AgentStateStore.class);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false));
        Map<String, String> frozen = new HashMap<>();
        frozen.put("PROJECT_ID", "alpha");
        frozen.put("RESOURCE_GROUP_ID", null);
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(null, frozen));

        var oldClient = client(List.of("model-selection/1"));
        assertThatThrownBy(() -> submit(sessions, oldClient)).hasMessageContaining("Shell environment")
                .hasMessageNotContaining("alpha");
        verify(oldClient, never()).submitTurn(any());

        var newClient = client(List.of("shell-environment/1"));
        assertThat(sent(sessions, newClient)).containsEntry("shellEnvironment", frozen);

        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(null, null));
        assertThat(sent(sessions, client(List.of("model-selection/1")))).doesNotContainKey("shellEnvironment");
    }

    @Test
    void aSessionWithInstructionsNeverGoesToAnOlderHarness() {
        var sessions = mock(AgentStateStore.class);
        var disabled = connector(sessions, List.of("input-attachments/1", "shell-environment/1"));
        assertThat(disabled.supportsHostInstructions()).isFalse();
        assertThat(connector(sessions, List.of("host-instructions/1")).supportsHostInstructions()).isTrue();

        // When host instructions are disabled, a plain Session skips the active-Turn read on an older Harness.
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false));
        assertThat(disabled.serves(TENANT, SESSION_ID, null)).isTrue();
        verify(sessions, never()).findActiveTurns(any(), any());

        // Session-level instructions are refused cheaply even while the deployment switch is off.
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false, true)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false, true));
        assertThat(disabled.serves(TENANT, SESSION_ID, null)).isFalse();

        // When the feature is on, the text of one Turn counts too: the Session itself never had any.
        var older = connector(sessions, List.of("shell-environment/1"), true);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false));
        activeTurn(sessions);
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(new TurnSelection(null, null, INSTRUCTIONS, null));
        assertThat(older.serves(TENANT, SESSION_ID, null)).isFalse();
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(null, null));
        assertThat(older.serves(TENANT, SESSION_ID, null)).isTrue();
    }

    @Test
    void submitSendsTheFrozenInstructionsAndRefusesAnOlderHarnessBeforeSending() {
        var sessions = mock(AgentStateStore.class);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false));
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(new TurnSelection(null, null, INSTRUCTIONS, null));

        var oldClient = client(List.of("shell-environment/1"));
        assertThatThrownBy(() -> submit(sessions, oldClient)).hasMessageContaining("host instructions");
        verify(oldClient, never()).submitTurn(any());

        assertThat(sent(sessions, client(List.of("host-instructions/1")))).containsEntry("hostInstructionsRef",
                Map.of("resourceId", "host-instructions-a", "kind", "managed-host-instructions", "schemaVersion", 1,
                        "byteLength", 5L, "digest", "a".repeat(64)));

        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(null, null));
        assertThat(sent(sessions, client(List.of("shell-environment/1")))).doesNotContainKey("hostInstructionsRef");
    }

    @Test
    void aSessionWithWorkspaceRulesNeverGoesToAnOlderHarness() {
        var sessions = mock(AgentStateStore.class);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false));
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(null, null));
        var instructions = mock(ManagedSessionInstructions.class);
        var older = connector(sessions, List.of("managed-instructions/1"));
        older.configureSessionInstructions(instructions);
        assertThat(older.serves(TENANT, SESSION_ID, null)).isTrue();

        when(instructions.hasRules(TENANT, SESSION_ID)).thenReturn(true);
        assertThat(older.serves(TENANT, SESSION_ID, null)).isFalse();
        assertThatThrownBy(() -> older.submit(TENANT, SESSION_ID, PROMPT_ID, CONTENT, DIGEST, "turn-1", () -> true))
                .hasMessageContaining("Workspace rules");

        // A Harness that knows rules is served without the extra read.
        clearInvocations(instructions);
        var current = connector(sessions, List.of("managed-instructions/1", "workspace-rules/1"));
        current.configureSessionInstructions(instructions);
        assertThat(current.serves(TENANT, SESSION_ID, null)).isTrue();
        verify(instructions, never()).hasRules(any(), any());
    }

    @Test
    void aSessionWithDisabledSkillsNeverGoesToAnOlderHarness() {
        var sessions = mock(AgentStateStore.class);
        var disabled = connector(sessions, List.of("input-attachments/1", "shell-environment/1"));
        assertThat(disabled.supportsDisabledSkills()).isFalse();
        assertThat(connector(sessions, List.of("disabled-skills/1")).supportsDisabledSkills()).isTrue();
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false, false, true));
        assertThat(disabled.serves(TENANT, SESSION_ID, null)).isFalse();

        // The list of one Turn counts too, but it is only read while the feature is on.
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false));
        assertThat(disabled.serves(TENANT, SESSION_ID, null)).isTrue();
        verify(sessions, never()).findActiveTurns(any(), any());
        var props = properties();
        props.setSkillDisablingEnabled(true);
        var older = connector(sessions, List.of("shell-environment/1"), props);
        activeTurn(sessions);
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(new TurnSelection(null, null, null, List.of("export")));
        assertThat(older.serves(TENANT, SESSION_ID, null)).isFalse();
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(null, null));
        assertThat(older.serves(TENANT, SESSION_ID, null)).isTrue();
    }

    @Test
    void submitSendsTheFrozenDisabledSkillsAndRefusesAnOlderHarnessBeforeSending() {
        var sessions = mock(AgentStateStore.class);
        when(sessions.findSession(TENANT, SESSION_ID)).thenReturn(Optional.of(sessionRecord(false)));
        when(sessions.requireSession(TENANT, SESSION_ID)).thenReturn(sessionRecord(false));
        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID))
                .thenReturn(new TurnSelection(null, null, null, List.of("data-tools:export", "loop")));

        var oldClient = client(List.of("shell-environment/1"));
        assertThatThrownBy(() -> submit(sessions, oldClient)).hasMessageContaining("Skill disabling");
        verify(oldClient, never()).submitTurn(any());
        assertThat(sent(sessions, client(List.of("disabled-skills/1")))).containsEntry("disabledSkills",
                List.of("data-tools:export", "loop"));

        when(sessions.findTurnSelection(TENANT, SESSION_ID, PROMPT_ID)).thenReturn(new TurnSelection(null, null));
        assertThat(sent(sessions, client(List.of("disabled-skills/1")))).doesNotContainKey("disabledSkills");
    }

    private static void activeTurn(AgentStateStore sessions) {
        var turn = mock(TurnRecord.class);
        when(turn.promptId()).thenReturn(PROMPT_ID);
        when(turn.input()).thenReturn(CONTENT);
        var active = mock(TurnSummary.class);
        when(active.turnId()).thenReturn("turn-1");
        when(sessions.findActiveTurns(TENANT, List.of(SESSION_ID))).thenReturn(Map.of(SESSION_ID, active));
        when(sessions.findTurn(TENANT, SESSION_ID, "turn-1")).thenReturn(Optional.of(turn));
    }

    private static Map<String, Object> sent(AgentStateStore sessions, HostedHarnessClient client) {
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessSessionId()).thenReturn(SESSION_ID);
        when(ref.getHarnessClientId()).thenReturn("client-1");
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.createSession(any())).thenReturn(ref);
        when(client.loadSession(any())).thenReturn(ref);
        when(client.submitTurn(any())).thenReturn(mock(PromptReceipt.class));
        submit(sessions, client);
        var captor = ArgumentCaptor.forClass(SubmitHarnessTurn.class);
        verify(client).submitTurn(captor.capture());
        return ReflectionTestUtils.invokeMethod(captor.getValue(), "toJson");
    }

    private static void submit(AgentStateStore sessions, HostedHarnessClient client) {
        var connector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        connector.submit(TENANT, SESSION_ID, PROMPT_ID, CONTENT, DIGEST, "turn-1", () -> true);
    }

    private static QwenHostedHarnessConnector connector(AgentStateStore sessions, List<String> features) {
        return connector(sessions, features, false);
    }

    private static QwenHostedHarnessConnector connector(AgentStateStore sessions, List<String> features,
            boolean hostInstructionsEnabled) {
        var props = properties();
        props.setHostInstructionsEnabled(hostInstructionsEnabled);
        return connector(sessions, features, props);
    }

    private static QwenHostedHarnessConnector connector(AgentStateStore sessions, List<String> features,
            ManagedAgentProperties props) {
        var connector = new QwenHostedHarnessConnector(props, sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client(features));
        return connector;
    }

    private static HostedHarnessClient client(List<String> features) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(features);
        return client;
    }

    private static ManagedAgentProperties properties() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:1/internal/managed-session-store/v1");
        properties.getSessionStore().setWorkspaceId("default");
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        return properties;
    }

    private static SessionRecord sessionRecord(boolean shellEnvironment) {
        return sessionRecord(shellEnvironment, false);
    }

    private static SessionRecord sessionRecord(boolean shellEnvironment, boolean hostInstructions) {
        return sessionRecord(shellEnvironment, hostInstructions, false);
    }

    private static SessionRecord sessionRecord(boolean shellEnvironment, boolean hostInstructions,
            boolean disabledSkills) {
        return new SessionRecord(
                TENANT, SESSION_ID, "qwen-code", null, null, "ACTIVE", null, null,
                0L, 0L, 0L, 0L, 0L, null, 0L, null, "default", null, null, 0,
                null, null, false, null, null, false, true, false, shellEnvironment, hostInstructions,
                disabledSkills);
    }
}
