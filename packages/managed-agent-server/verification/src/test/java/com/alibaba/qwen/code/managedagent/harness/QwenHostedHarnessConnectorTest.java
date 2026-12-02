package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.HarnessEventStream;
import com.alibaba.qwen.code.daemon.HarnessRecoveryStatus;
import com.alibaba.qwen.code.daemon.HarnessRuntimeExecutionRecovery;
import com.alibaba.qwen.code.daemon.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HarnessSessionStatus;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.HostedHarnessGenerationException;
import com.alibaba.qwen.code.daemon.HostedHarnessPlacement;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.daemon.MutationOutcomeUnknownException;
import com.alibaba.qwen.code.daemon.PromptReceipt;
import com.alibaba.qwen.code.daemon.SessionCreationOutcomeUnknownException;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.LifecycleClaim;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeStorage;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.NullAndEmptySource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.test.util.ReflectionTestUtils;

import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BiFunction;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.RETURNS_SELF;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class QwenHostedHarnessConnectorTest {
    private static final String SESSION_ID =
            "33333333-3333-4333-8333-333333333333";
    private static final String BOOT_ID =
            "11111111-1111-4111-8111-111111111111";
    private static final String BOOT_ID_HEADER = "X-Qwen-Harness-Boot-Id";
    private static final String NEW_BOOT_ID =
            "55555555-5555-4555-8555-555555555555";
    private static final String SUBMIT_PROMPT_ID =
            "66666666-6666-4666-8666-666666666666";
    private static final List<Map<String, Object>> SUBMIT_CONTENT =
            List.of(Map.of("type", "text", "text", "hi"));
    private static final String SUBMIT_DIGEST =
            SubmitHarnessTurn.computePayloadDigest(SUBMIT_CONTENT);

    @Test
    void originalCancellationRefusesAnOlderHarnessBeforeLoadingOrSending() {
        var sessions = sessions();
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of());
        var connector = new QwenHostedHarnessConnector(properties(), sessions, execution);
        ReflectionTestUtils.setField(connector, "client", client);
        assertThatThrownBy(() -> connector.cancelOriginalTurn("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID))
                .hasMessageContaining("targeted cancellation is unavailable");
        verify(client, never()).loadSession(any());
        verify(client, never()).cancelTurn(any());
        verify(client, never()).cancelTurn(any(), any());
        verifyNoInteractions(sessions, execution);
    }

    @Test
    void originalCancellationDoesNotClearANewerRecoveryAttachment() {
        var sessions = sessions();
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of("targeted-cancel/1"));
        var original = mock(HarnessSessionRef.class);
        var replacement = mock(HarnessSessionRef.class);
        when(original.getHarnessBootId()).thenReturn(BOOT_ID);
        when(replacement.getHarnessBootId()).thenReturn(BOOT_ID);
        when(replacement.getHarnessLastEventId()).thenReturn(24L);
        when(replacement.getHarnessEventEpoch()).thenReturn("source-epoch");
        when(replacement.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        when(client.loadSession(any())).thenReturn(original, replacement);
        var connector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
        doAnswer(call -> {
            connector.discardManagedRecovery("tenant-a", SESSION_ID);
            connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
            return null;
        }).when(client).cancelTurn(original, SUBMIT_PROMPT_ID);
        connector.cancelOriginalTurn("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID);
        verify(client).cancelTurn(original, SUBMIT_PROMPT_ID);
        verify(client, never()).cancelTurn(any());
        assertThat(connector.cachedRecoveryAttachment("tenant-a", SESSION_ID))
                .isEqualTo(new HarnessConnector.Attachment(BOOT_ID, null, 24L, "source-epoch"));
        assertThat((java.util.Set<?>) ReflectionTestUtils.getField(connector, "pendingRecovery")).hasSize(1);
    }

    @Test
    void workspaceCancellationRefusesMissingTargetAndOldCapabilityBeforeLoading() {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of());
        var connector = workspaceCancellationFixture(client, mock(JdbcWorkspaceExecutionStore.class));
        assertThatThrownBy(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, true))
                .hasMessageContaining("original promptId");
        assertThatThrownBy(() -> connector.recoverManagedCancellation("tenant-a", SESSION_ID))
                .hasMessageContaining("original promptId");
        assertThatThrownBy(() -> connector.recoverManagedFailureCancellation("tenant-a", SESSION_ID, "turn", "owner"))
                .hasMessageContaining("original promptId");
        assertThatThrownBy(() -> connector.cancel("tenant-a", SESSION_ID))
                .hasMessageContaining("original promptId");
        assertThatThrownBy(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, true, SUBMIT_PROMPT_ID))
                .hasMessageContaining("targeted cancellation is unavailable");
        assertThatThrownBy(() -> connector.recoverManagedCancellation("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID))
                .hasMessageContaining("targeted cancellation is unavailable");
        assertThatThrownBy(() -> connector.recoverManagedFailureCancellation("tenant-a", SESSION_ID,
                "turn", "owner", SUBMIT_PROMPT_ID))
                .hasMessageContaining("targeted cancellation is unavailable");
        assertThatThrownBy(() -> connector.cancelOriginalTurn("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID))
                .hasMessageContaining("targeted cancellation is unavailable");
        assertThatThrownBy(() -> connector.cancelManagedRuntime("tenant-a", SESSION_ID,
                SUBMIT_PROMPT_ID, "checkpoint", "activation"))
                .hasMessageContaining("targeted cancellation is unavailable");
        verify(client, never()).loadSession(any());
        verify(client, never()).cancelTurn(any());
        verify(client, never()).cancelTurn(any(), any());
        verify(client, never()).cancelManagedRuntime(any());
    }

    @ParameterizedTest
    @ValueSource(strings = {"runtime", "cancellation", "failure", "cancel", "runtime-cancel"})
    void everyColdWorkspaceCancellationLoadCarriesTheOriginalPrompt(String path) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of("targeted-cancel/1"));
        var attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("yolo");
        when(client.loadSession(any())).thenReturn(attached);
        when(client.cancelManagedRuntime(any())).thenReturn(mock(PromptReceipt.class));
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        var connector = workspaceCancellationFixture(client, execution);
        switch (path) {
            case "runtime" -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, true, SUBMIT_PROMPT_ID);
            case "cancellation" -> connector.recoverManagedCancellation("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID);
            case "failure" -> connector.recoverManagedFailureCancellation("tenant-a", SESSION_ID,
                    "original-turn", "original-owner", SUBMIT_PROMPT_ID);
            case "cancel" -> connector.cancelOriginalTurn("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID);
            case "runtime-cancel" -> connector.cancelManagedRuntime("tenant-a", SESSION_ID,
                    SUBMIT_PROMPT_ID, "checkpoint", "activation");
            default -> throw new AssertionError(path);
        }
        var load = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(load.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(load.getValue(), "toJson"))
                .containsEntry("cancellationPromptId", SUBMIT_PROMPT_ID)
                .containsEntry("cancellationTakeover", true)
                .containsEntry("passiveManagedRuntimeRecovery", true)
                .doesNotContainKeys("driveRuntimeRecovery", "lifecycleAuthority", "recoveryCleanupPromptId");
        if ("failure".equals(path)) {
            verify(execution).authorizeRecoveryCancellation(any(),
                    org.mockito.ArgumentMatchers.eq("original-turn"), org.mockito.ArgumentMatchers.eq("original-owner"));
        }
        if ("cancel".equals(path)) {
            verify(client).cancelTurn(attached, SUBMIT_PROMPT_ID);
        }
        verify(client, never()).cancelTurn(any());
    }

    @Test
    void aDelayedOriginalCancellationLoadCannotReplaceANewerRecoveryRef() {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of("targeted-cancel/1"));
        var original = mock(HarnessSessionRef.class);
        var delayed = mock(HarnessSessionRef.class);
        var later = mock(HarnessSessionRef.class);
        when(original.getHarnessBootId()).thenReturn(BOOT_ID);
        when(delayed.getHarnessBootId()).thenReturn(BOOT_ID);
        when(later.getHarnessBootId()).thenReturn(BOOT_ID);
        when(later.getHarnessLastEventId()).thenReturn(42L);
        when(later.getHarnessEventEpoch()).thenReturn("later-epoch");
        when(later.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        var connector = connector(client);
        when(client.loadSession(any())).thenReturn(original).thenAnswer(call -> {
            connector.discardManagedRecovery("tenant-a", SESSION_ID);
            connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
            return delayed;
        }).thenReturn(later);
        connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
        assertThatThrownBy(() -> connector.recoverManagedCancellation("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID))
                .hasMessageContaining("attachment changed during load");
        assertThat(connector.cachedRecoveryAttachment("tenant-a", SESSION_ID))
                .isEqualTo(new HarnessConnector.Attachment(BOOT_ID, null, 42L, "later-epoch"));
        assertThat((java.util.Set<?>) ReflectionTestUtils.getField(connector, "pendingRecovery")).hasSize(1);
    }

    @Test
    void aDelayedManagedRuntimeCancelCannotClearANewerRecoveryRef() {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        var original = mock(HarnessSessionRef.class);
        var later = mock(HarnessSessionRef.class);
        when(original.getHarnessBootId()).thenReturn(BOOT_ID);
        var recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.getCheckpointId()).thenReturn("original-checkpoint");
        when(recovery.getActivationId()).thenReturn("original-activation");
        when(original.getRuntimeRecovery()).thenReturn(recovery);
        when(later.getHarnessBootId()).thenReturn(BOOT_ID);
        when(later.getHarnessLastEventId()).thenReturn(42L);
        when(later.getHarnessEventEpoch()).thenReturn("later-epoch");
        when(later.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        when(client.loadSession(any())).thenReturn(original, later);
        var connector = connector(client);
        connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
        when(client.cancelManagedRuntime(any())).thenAnswer(call -> {
            connector.discardManagedRecovery("tenant-a", SESSION_ID);
            connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
            return mock(PromptReceipt.class);
        });
        connector.cancelManagedRuntime("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID,
                "original-checkpoint", "original-activation");
        assertThat(connector.cachedRecoveryAttachment("tenant-a", SESSION_ID))
                .isEqualTo(new HarnessConnector.Attachment(BOOT_ID, null, 42L, "later-epoch"));
        assertThat((java.util.Set<?>) ReflectionTestUtils.getField(connector, "pendingRecovery")).hasSize(1);
    }

    private QwenHostedHarnessConnector workspaceCancellationFixture(HostedHarnessClient client,
            JdbcWorkspaceExecutionStore execution) {
        var sessions = sessions();
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", ".",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "yolo", "hosted-workspace-files/1");
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        var settings = properties();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("yolo");
        var connector = new QwenHostedHarnessConnector(settings, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        return connector;
    }

    @Test
    void servesOnlyASessionWhoseFeaturesThisHarnessHas() {
        var sessions = mock(AgentStateStore.class);
        var skills = mock(ManagedSessionSkills.class);
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        var connector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        connector.configureSessionSkills(skills);
        ReflectionTestUtils.setField(connector, "client", client);
        when(skills.snapshot("tenant-a", SESSION_ID)).thenReturn(null);
        when(skills.initialSelection("tenant-a", SESSION_ID)).thenReturn(null);

        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(served(WorkspaceToolProfiles.FILES, 0, null, null));
        when(capabilities.getFeatures()).thenReturn(List.of());
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isTrue();

        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(served(WorkspaceToolProfiles.FILES, 0, "digest", null));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isFalse();
        when(capabilities.getFeatures()).thenReturn(List.of("session-model-config/1"));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isTrue();

        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(served(WorkspaceToolProfiles.FILES, 0, null, "memory"));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isFalse();
        when(capabilities.getFeatures()).thenReturn(List.of("session-memory/1"));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isTrue();

        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(served(WorkspaceToolProfiles.SHELL, 1, null, null));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of(WorkspaceToolProfiles.SHELL));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isFalse();
        when(capabilities.getFeatures()).thenReturn(List.of("public-child-agents/1", "approval-selection/1"));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isTrue();

        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(served(WorkspaceToolProfiles.FILES, 0, null, null));
        when(skills.snapshot("tenant-a", SESSION_ID)).thenReturn(List.of(Map.of("name", "skill")));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isFalse();
        when(capabilities.getFeatures()).thenReturn(List.of("session-skills/2"));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isTrue();
        when(skills.initialSelection("tenant-a", SESSION_ID)).thenReturn(Map.of("expectedRevision", 0));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isFalse();
        when(capabilities.getFeatures()).thenReturn(List.of("session-skills/2", "session-extension-packages/1"));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isTrue();

        when(sessions.findApprovalSelections("tenant-a", List.of(SESSION_ID))).thenReturn(Map.of(SESSION_ID,
                new WebShellApprovalSelection("default", 1)));
        assertThat(connector.serves("tenant-a", SESSION_ID, null)).isFalse();
        // A lifecycle load applies no approval selection.
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of());
        var v1 = new LifecycleClaim("close", "CLOSE", 7, "worker", 1);
        var v2 = new LifecycleClaim("close", "CLOSE", 7, "worker", 2);
        assertThat(connector.serves("tenant-a", SESSION_ID, v1)).isTrue();
        assertThat(connector.serves("tenant-a", SESSION_ID, v2)).isFalse();
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of(WorkspaceToolProfiles.FILES));
        assertThat(connector.serves("tenant-a", SESSION_ID, v2)).isTrue();

        when(sessions.requireSession("tenant-a", SESSION_ID))
                .thenReturn(served(WorkspaceToolProfiles.EXTERNAL_FILES, 0, null, null));
        assertThat(connector.serves("tenant-a", SESSION_ID, v1)).isFalse();
        when(capabilities.getLifecycleProtocolVersion()).thenReturn(1);
        when(capabilities.getFeatures()).thenReturn(List.of("session-skills/2", "session-extension-packages/1",
                WorkspaceToolProfiles.EXTERNAL_FILES));
        assertThat(connector.serves("tenant-a", SESSION_ID, v1)).isTrue();
        // Nothing of an unbound Session is settled through the Harness.
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(new SessionRecord("tenant-a", SESSION_ID,
                "qwen-code", null, "CLOSING", null, null, 0, 0, 1, 1, null, 1));
        assertThat(connector.serves("tenant-a", SESSION_ID, v2)).isTrue();
    }

    private static SessionRecord served(String profile, int publicChildAgents, String modelConfig, String memory) {
        return new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null, null, "ACTIVE", null, null, 0, 0, 0, 1, 1,
                null, 1, new ContextBinding("tenant-a", "selected-workspace", 1, "storage", ".",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default", profile, null, publicChildAgents,
                modelConfig, memory, false, null, null);
    }

    @Test
    void recoveryInspectionDoesNotCreateColdAttachments() {
        var sessions = sessions();
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        var client = mock(HostedHarnessClient.class);
        var connector = new QwenHostedHarnessConnector(properties(), sessions, execution);
        ReflectionTestUtils.setField(connector, "client", client);
        assertThat(connector.inspectRecovery("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isNull();
        assertThat(connector.cachedRecoveryAttachment("tenant-a", SESSION_ID)).isNull();
        verifyNoInteractions(client, sessions, execution);
        assertThat(connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isFalse();
        verify(client, never()).loadSession(any());
        verifyNoInteractions(execution);
    }

    @Test
    void residentExternalRecoveryReadDoesNotAttach() {
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null, "ACTIVE",
                null, null, 0, 0, 1, 1, null, 1);
        var execution = mock(WorkspaceExecutionStore.class);
        var client = mock(HostedHarnessClient.class);
        var connector = new QwenHostedHarnessConnector(properties(), sessions(), execution);
        ReflectionTestUtils.setField(connector, "client", client);
        assertThat(connector.inspectUnattachedRecovery(session, SUBMIT_PROMPT_ID)).isNull();
        verifyNoInteractions(client);

        when(execution.isExternal(session.workspace())).thenReturn(true);
        var status = mock(HarnessSessionStatus.class);
        var evidence = mock(HarnessRecoveryStatus.class);
        when(client.getUnattachedStatus(SESSION_ID, SUBMIT_PROMPT_ID)).thenReturn(status);
        when(status.getRecovery()).thenReturn(evidence);
        when(evidence.getPromptId()).thenReturn(SUBMIT_PROMPT_ID);
        assertThat(connector.inspectUnattachedRecovery(session, SUBMIT_PROMPT_ID).promptId()).isEqualTo(SUBMIT_PROMPT_ID);
        assertThat(connector.cachedRecoveryAttachment("tenant-a", SESSION_ID)).isNull();
        verify(client, never()).loadSession(any());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void coldRecoveryLoadsOnlyCleanupAndExplicitNewWorkPromotesTheAttachment(boolean publicChildren) throws Exception {
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null, null, "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", ".",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default",
                publicChildren ? "hosted-workspace-shell/1" : "hosted-workspace-files/1", null, publicChildren ? 1 : 0);
        var sessions = sessions();
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of("recovery-cleanup/1", "public-child-agents/1", "approval-selection/1"));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of("hosted-workspace-shell/1"));
        var cleanupRef = mock(HarnessSessionRef.class);
        when(cleanupRef.getHarnessBootId()).thenReturn(BOOT_ID);
        when(cleanupRef.getApprovalMode()).thenReturn("default");
        when(cleanupRef.isRecoveryCleanupOnly()).thenReturn(true);
        var ordinaryRef = mock(HarnessSessionRef.class);
        when(ordinaryRef.getHarnessBootId()).thenReturn(BOOT_ID);
        when(ordinaryRef.getApprovalMode()).thenReturn("default");
        when(client.loadSession(any())).thenReturn(cleanupRef, cleanupRef, ordinaryRef);
        var status = mock(HarnessSessionStatus.class);
        var evidence = mock(HarnessRecoveryStatus.class);
        when(client.getStatus(cleanupRef, SUBMIT_PROMPT_ID)).thenReturn(status);
        when(status.getRecovery()).thenReturn(evidence);
        when(evidence.isInputSettled()).thenReturn(true);
        when(evidence.isContinuationReady()).thenReturn(true);
        when(evidence.isNextTurnAllowed()).thenReturn(true);
        when(evidence.getState()).thenReturn("ready");
        when(evidence.getPromptId()).thenReturn(SUBMIT_PROMPT_ID);
        var settings = properties();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        settings.getHarness().setWorkspaceShellEnabled(publicChildren);
        settings.getRuntimeBroker().setChildWorkspacesEnabled(true);
        settings.getRuntimeBroker().setChildSnapshotsEnabled(true);
        var connector = new QwenHostedHarnessConnector(settings, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        assertThat(connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isTrue();
        verify(execution).authorizePassiveAttachment(session);
        verify(execution, never()).authorize(session);
        verify(client, never()).submitTurn(any());
        verify(client, never()).recheckRecoveryCleanup(any(), any());
        assertThat(connector.inspectRecovery("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID).nextTurnAllowed()).isTrue();
        verify(client, times(1)).loadSession(any());
        connector.createOrLoad("tenant-a", SESSION_ID, true, true);
        connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
        var loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, times(3)).loadSession(loads.capture());
        var toJson = LoadHarnessSession.class.getDeclaredMethod("toJson");
        toJson.setAccessible(true);
        var cleanupLoad = (Map<?, ?>) toJson.invoke(loads.getAllValues().get(0));
        assertThat(cleanupLoad.get("recoveryCleanupPromptId")).isEqualTo(SUBMIT_PROMPT_ID);
        assertThat(cleanupLoad.get("publicChildAgentsVersion")).isEqualTo(publicChildren ? 1 : null);
        assertThat(cleanupLoad.containsKey("childWorkspaces")).isEqualTo(!publicChildren);
        assertThat(cleanupLoad.containsKey("childSnapshots")).isEqualTo(!publicChildren);
        assertThat(cleanupLoad.containsKey("passiveManagedRuntimeRecovery")).isFalse();
        assertThat(cleanupLoad.containsKey("driveRuntimeRecovery")).isFalse();
        assertThat(cleanupLoad.containsKey("cancellationTakeover")).isFalse();
        var passiveLoad = (Map<?, ?>) toJson.invoke(loads.getAllValues().get(1));
        assertThat(passiveLoad.get("passiveManagedRuntimeRecovery")).isEqualTo(true);
        assertThat(passiveLoad.containsKey("driveRuntimeRecovery")).isFalse();
        assertThat(passiveLoad.containsKey("recoveryCleanupPromptId")).isFalse();
        var ordinaryLoad = (Map<?, ?>) toJson.invoke(loads.getAllValues().get(2));
        assertThat(ordinaryLoad.get("driveRuntimeRecovery")).isEqualTo(true);
        assertThat(ordinaryLoad.containsKey("recoveryCleanupPromptId")).isFalse();
    }

    @Test
    void recoveryInspectionAndCleanupKeepTheOriginalCachedAttachment() {
        var sessions = sessions();
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        var ref = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(ref.getHarnessLastEventId()).thenReturn(12L);
        when(ref.getHarnessEventEpoch()).thenReturn("source-epoch");
        when(client.loadSession(any())).thenReturn(ref);
        var connector = new QwenHostedHarnessConnector(properties(), sessions, execution);
        ReflectionTestUtils.setField(connector, "client", client);
        connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
        clearInvocations(client, sessions, execution);
        assertThat(connector.cachedRecoveryAttachment("tenant-a", SESSION_ID))
                .isEqualTo(new HarnessConnector.Attachment(BOOT_ID, null, 12L, "source-epoch"));
        verifyNoInteractions(client, sessions, execution);
        var status = mock(HarnessSessionStatus.class);
        var evidence = mock(HarnessRecoveryStatus.class);
        when(client.getStatus(ref, SUBMIT_PROMPT_ID)).thenReturn(status);
        when(status.getRecovery()).thenReturn(evidence);
        when(evidence.getState()).thenReturn("cleanup_pending");
        when(evidence.getReasonCode()).thenReturn("runtime_cleanup_pending");
        when(evidence.getPromptId()).thenReturn(SUBMIT_PROMPT_ID);
        when(evidence.isInputSettled()).thenReturn(true);
        when(evidence.isContinuationReady()).thenReturn(true);
        assertThat(connector.inspectRecovery("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID))
                .isEqualTo(new HarnessConnector.RecoveryStatus("cleanup_pending", "runtime_cleanup_pending",
                        SUBMIT_PROMPT_ID, true, true, false));
        verifyNoInteractions(sessions, execution);
        assertThat(connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isTrue();
        verify(client).recheckRecoveryCleanup(ref, SUBMIT_PROMPT_ID);
        verify(execution).authorizePassiveAttachment(sessions.requireSession("tenant-a", SESSION_ID));
        when(evidence.isInputSettled()).thenReturn(false);
        assertThat(connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isFalse();
        verify(client, times(1)).recheckRecoveryCleanup(ref, SUBMIT_PROMPT_ID);
        verify(client, never()).loadSession(any());
        verify(client, never()).createSession(any());
        verify(client, never()).submitTurn(any());
    }

    @ParameterizedTest
    @ValueSource(strings = {"status", "cleanup"})
    void cleanupGenerationMismatchEvictsTheOldAttachmentAndRefetchesTheNextReceiver(String failureStage) throws Exception {
        var old = cleanupClient(BOOT_ID);
        var oldRef = cleanupRef(BOOT_ID);
        var ready = cleanupStatus(true);
        var pending = cleanupStatus(false);
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        var connector = workspaceCancellationFixture(old, execution);
        when(old.loadSession(any())).thenReturn(oldRef);
        when(old.getStatus(oldRef, SUBMIT_PROMPT_ID)).thenReturn(ready);
        assertThat(connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isTrue();
        clearInvocations(old, execution);
        var mismatch = mock(HostedHarnessGenerationException.class);
        when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
        if ("status".equals(failureStage)) {
            when(old.getStatus(oldRef, SUBMIT_PROMPT_ID)).thenThrow(mismatch);
        } else {
            when(old.getStatus(oldRef, SUBMIT_PROMPT_ID)).thenReturn(pending);
            doThrow(mismatch).when(old).recheckRecoveryCleanup(oldRef, SUBMIT_PROMPT_ID);
        }
        assertThatThrownBy(() -> connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID))
                .isSameAs(mismatch);
        assertThat(connector.cachedRecoveryAttachment("tenant-a", SESSION_ID)).isNull();
        verify(old).close();
        assertThat(ReflectionTestUtils.getField(connector, "client")).isNull();
        clearInvocations(old);
        assertThat(connector.inspectRecovery("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isNull();
        verifyNoInteractions(old);

        var loader = cleanupClient(NEW_BOOT_ID);
        var receiver = cleanupClient(NEW_BOOT_ID);
        var fresh = cleanupRef(NEW_BOOT_ID);
        when(loader.loadSession(any())).thenAnswer(call -> {
            loader.close();
            ReflectionTestUtils.setField(connector, "client", receiver);
            return fresh;
        });
        when(loader.getStatus(any(), any())).thenThrow(new IllegalStateException("old loader is closed"));
        when(receiver.getStatus(fresh, SUBMIT_PROMPT_ID)).thenReturn(pending);
        ReflectionTestUtils.setField(connector, "client", loader);
        assertThat(connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isTrue();
        verify(receiver).getStatus(fresh, SUBMIT_PROMPT_ID);
        verify(receiver).recheckRecoveryCleanup(fresh, SUBMIT_PROMPT_ID);
        verify(loader, never()).getStatus(any(), any());
        verify(loader, never()).recheckRecoveryCleanup(any(), any());
        verifyCleanupOnlyLoads(loader);
        verify(execution, never()).authorize(any());
        for (var client : List.of(old, loader, receiver)) {
            verify(client, never()).submitTurn(any());
            verify(client, never()).continueManagedRuntime(any(), any(), any(), any());
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void aLateCleanupLoadCannotRepublishAnAdoptedGeneration(boolean publishWinner) throws Exception {
        var old = cleanupClient(BOOT_ID);
        var stale = cleanupRef(BOOT_ID);
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        var connector = workspaceCancellationFixture(old, execution);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        when(old.loadSession(any())).thenAnswer(call -> {
            entered.countDown();
            assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
            return stale;
        });
        when(old.getStatus(any(), any())).thenThrow(new IllegalStateException("old client is closed"));
        var live = cleanupClient(NEW_BOOT_ID);
        var fresh = cleanupRef(NEW_BOOT_ID);
        var pending = cleanupStatus(false);
        when(live.loadSession(any())).thenReturn(fresh);
        when(live.getStatus(fresh, SUBMIT_PROMPT_ID)).thenReturn(pending);
        var worker = java.util.concurrent.Executors.newFixedThreadPool(2);
        try {
            var loading = worker.submit(() -> connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID));
            assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
            var mismatch = mock(HostedHarnessGenerationException.class);
            when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
            ReflectionTestUtils.invokeMethod(connector, "adoptGeneration", mismatch);
            ReflectionTestUtils.setField(connector, "client", live);
            var winner = publishWinner ? worker.submit(() -> connector.recheckRecoveryCleanup(
                    "tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)) : null;
            if (winner != null) {
                awaitQueuedOnTheSingleSlot(connector);
            }
            release.countDown();
            try {
                loading.get(10, TimeUnit.SECONDS);
            } catch (java.util.concurrent.ExecutionException rejected) {
                assertThat(rejected.getCause()).isInstanceOf(RuntimeException.class);
            }
            if (winner != null) {
                assertThat(winner.get(10, TimeUnit.SECONDS)).isTrue();
            }
            var cached = connector.cachedRecoveryAttachment("tenant-a", SESSION_ID);
            if (cached != null) {
                assertThat(cached.bootId()).isEqualTo(NEW_BOOT_ID);
            }
            verify(old).close();
            verify(old, never()).getStatus(any(), any());
            verify(old, never()).recheckRecoveryCleanup(any(), any());
            long beforeGet = org.mockito.Mockito.mockingDetails(live).getInvocations().stream()
                    .filter(call -> call.getMethod().getName().equals("loadSession")).count();
            connector.inspectRecovery("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID);
            verify(live, times((int) beforeGet)).loadSession(any());
            assertThat(connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isTrue();
            verify(live, atLeastOnce()).recheckRecoveryCleanup(fresh, SUBMIT_PROMPT_ID);
            verifyCleanupOnlyLoads(old);
            verifyCleanupOnlyLoads(live);
            verify(execution, never()).authorize(any());
            for (var client : List.of(old, live)) {
                verify(client, never()).submitTurn(any());
                verify(client, never()).continueManagedRuntime(any(), any(), any(), any());
            }
        } finally {
            release.countDown();
            worker.shutdownNow();
        }
    }

    @Test
    void adoptionDuringFirstCleanupPublicationCannotUseTheClosedClientOrRestoreTheOldRef() throws Exception {
        var old = cleanupClient(BOOT_ID);
        var stale = cleanupRef(BOOT_ID);
        var live = cleanupClient(NEW_BOOT_ID);
        var fresh = cleanupRef(NEW_BOOT_ID);
        var pending = cleanupStatus(false);
        var connector = workspaceCancellationFixture(old, mock(JdbcWorkspaceExecutionStore.class));
        when(old.loadSession(any())).thenReturn(stale);
        when(old.getStatus(any(), any())).thenThrow(new IllegalStateException("old client is closed"));
        when(live.loadSession(any())).thenReturn(fresh);
        when(live.getStatus(fresh, SUBMIT_PROMPT_ID)).thenReturn(pending);
        var published = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var first = new java.util.concurrent.atomic.AtomicBoolean(true);
        var attachments = new java.util.concurrent.ConcurrentHashMap<Object, HarnessSessionRef>() {
            private void pauseBeforePublication() {
                if (first.getAndSet(false)) {
                    published.countDown();
                    try {
                        assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException(interrupted);
                    }
                }
            }

            @Override
            public HarnessSessionRef putIfAbsent(Object key, HarnessSessionRef value) {
                pauseBeforePublication();
                return super.putIfAbsent(key, value);
            }

            @Override
            public HarnessSessionRef compute(Object key,
                    java.util.function.BiFunction<? super Object, ? super HarnessSessionRef, ? extends HarnessSessionRef> function) {
                return super.compute(key, (heldKey, held) -> {
                    var value = function.apply(heldKey, held);
                    pauseBeforePublication();
                    return value;
                });
            }
        };
        ReflectionTestUtils.setField(connector, "attachments", attachments);
        var worker = java.util.concurrent.Executors.newSingleThreadExecutor();
        try {
            var loading = worker.submit(() -> connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID));
            assertThat(published.await(10, TimeUnit.SECONDS)).isTrue();
            assertThat(attachments).isEmpty();
            var mismatch = mock(HostedHarnessGenerationException.class);
            when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
            ReflectionTestUtils.invokeMethod(connector, "adoptGeneration", mismatch);
            ReflectionTestUtils.setField(connector, "client", live);
            release.countDown();
            try {
                loading.get(10, TimeUnit.SECONDS);
            } catch (java.util.concurrent.ExecutionException rejected) {
                assertThat(rejected.getCause()).isInstanceOf(RuntimeException.class);
            }
            assertThat(connector.cachedRecoveryAttachment("tenant-a", SESSION_ID)).isNull();
            verify(old).close();
            verify(old, never()).getStatus(any(), any());
            verify(old, never()).recheckRecoveryCleanup(any(), any());
            verify(live, never()).getStatus(any(), any());
            verify(live, never()).recheckRecoveryCleanup(any(), any());
            assertThat(connector.inspectRecovery("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isNull();
            verify(live, never()).loadSession(any());
            assertThat(connector.recheckRecoveryCleanup("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID)).isTrue();
            verify(live).recheckRecoveryCleanup(fresh, SUBMIT_PROMPT_ID);
            verifyCleanupOnlyLoads(live);
            for (var client : List.of(old, live)) {
                verify(client, never()).submitTurn(any());
                verify(client, never()).continueManagedRuntime(any(), any(), any(), any());
            }
        } finally {
            release.countDown();
            worker.shutdownNow();
        }
    }

    private HostedHarnessClient cleanupClient(String bootId) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(bootId);
        when(capabilities.getFeatures()).thenReturn(List.of("recovery-cleanup/1"));
        return client;
    }

    private HarnessSessionRef cleanupRef(String bootId) {
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessBootId()).thenReturn(bootId);
        when(ref.getApprovalMode()).thenReturn("yolo");
        when(ref.isRecoveryCleanupOnly()).thenReturn(true);
        return ref;
    }

    private HarnessSessionStatus cleanupStatus(boolean ready) {
        var status = mock(HarnessSessionStatus.class);
        var evidence = mock(HarnessRecoveryStatus.class);
        when(status.getRecovery()).thenReturn(evidence);
        when(evidence.getState()).thenReturn(ready ? "ready" : "cleanup_pending");
        when(evidence.getPromptId()).thenReturn(SUBMIT_PROMPT_ID);
        when(evidence.isInputSettled()).thenReturn(true);
        when(evidence.isContinuationReady()).thenReturn(true);
        when(evidence.isNextTurnAllowed()).thenReturn(ready);
        return status;
    }

    private void verifyCleanupOnlyLoads(HostedHarnessClient client) throws Exception {
        var loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, atLeastOnce()).loadSession(loads.capture());
        var toJson = LoadHarnessSession.class.getDeclaredMethod("toJson");
        toJson.setAccessible(true);
        for (var load : loads.getAllValues()) {
            var wire = (Map<?, ?>) toJson.invoke(load);
            assertThat(wire.get("recoveryCleanupPromptId")).isEqualTo(SUBMIT_PROMPT_ID);
            assertThat(wire.containsKey("driveRuntimeRecovery")).isFalse();
            assertThat(wire.containsKey("cancellationTakeover")).isFalse();
            assertThat(wire.containsKey("passiveManagedRuntimeRecovery")).isFalse();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void keepsRevisionZeroWireIdentityAcrossCapabilityUpgradeAndForwardsPositiveSnapshots(boolean custom) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        var attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of());
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.loadSession(any())).thenReturn(attached);
        when(client.submitTurn(any())).thenReturn(mock(PromptReceipt.class));
        var sessions = mock(AgentStateStore.class);
        var session = new SessionRecord("tenant-a", SESSION_ID,
                custom ? "agent_00112233445566778899aabbccddeeff" : "qwen-code", custom ? "2" : null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", ".",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default", "hosted-workspace-files/1",
                custom ? "a".repeat(64) : null);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(sessions.findTurnApprovalSelection("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID))
                .thenReturn(new WebShellApprovalSelection("default", 0));
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        var settings = properties();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        var connector = new QwenHostedHarnessConnector(settings, sessions, mock(JdbcWorkspaceExecutionStore.class), actions);
        ReflectionTestUtils.setField(connector, "client", client);
        connector.submit("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID, SUBMIT_CONTENT, SUBMIT_DIGEST);
        when(capabilities.getFeatures()).thenReturn(List.of("approval-selection/1"));
        connector.submit("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID, SUBMIT_CONTENT, SUBMIT_DIGEST);
        if (custom) {
            when(capabilities.getFeatures()).thenReturn(List.of("approval-selection/1", "agent-definition-approval-selection/1"));
        }
        String selectedPrompt = "77777777-7777-4777-8777-777777777777";
        when(sessions.findTurnApprovalSelection("tenant-a", SESSION_ID, selectedPrompt))
                .thenReturn(new WebShellApprovalSelection("yolo", 1));
        connector.submit("tenant-a", SESSION_ID, selectedPrompt, SUBMIT_CONTENT, SUBMIT_DIGEST);
        var sent = ArgumentCaptor.forClass(SubmitHarnessTurn.class);
        verify(client, times(3)).submitTurn(sent.capture());
        for (int index = 0; index < 2; index++) {
            assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(sent.getAllValues().get(index), "toJson"))
                    .doesNotContainKey("approvalSelection");
        }
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(sent.getAllValues().get(2), "toJson"))
                .containsEntry("approvalSelection", Map.of("mode", "yolo", "revision", 1L));
        when(capabilities.getFeatures()).thenReturn(custom ? List.of("approval-selection/1") : List.of());
        assertThatThrownBy(() -> connector.submit("tenant-a", SESSION_ID, selectedPrompt, SUBMIT_CONTENT, SUBMIT_DIGEST))
                .hasMessageContaining("approval selection is unavailable");
        verify(client, times(3)).submitTurn(any());
        var load = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(load.capture());
        Map<String, Object> request = ReflectionTestUtils.invokeMethod(load.getValue(), "toJson");
        if (custom) {
            assertThat(request).containsEntry("agentDefinition", Map.of("agentId", session.agentId(),
                    "revision", "2", "digest", "a".repeat(64)));
        } else {
            assertThat(request).doesNotContainKey("agentDefinition");
        }
        verify(actions, atLeastOnce()).approvalMode("tenant-a", SESSION_ID);
    }

    @ParameterizedTest
    @CsvSource({"default,1,false", "yolo,0,false", "default,1,true"})
    void refusesAnOldHarnessBeforeAnyExecutionCapableAttachmentButKeepsCancellation(String initial, long revision, boolean custom) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        var supported = custom ? List.of("approval-selection/1", "agent-definition-approval-selection/1")
                : List.of("approval-selection/1");
        when(capabilities.getFeatures()).thenReturn(supported);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn(initial);
        when(client.createSession(any())).thenReturn(attached);
        when(client.loadSession(any())).thenReturn(attached);
        var sessions = mock(AgentStateStore.class);
        var session = new SessionRecord("tenant-a", SESSION_ID,
                custom ? "agent_00112233445566778899aabbccddeeff" : "qwen-code", custom ? "2" : null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), initial, "hosted-workspace-shell/1",
                custom ? "a".repeat(64) : null);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(sessions.findApprovalSelections("tenant-a", List.of(SESSION_ID)))
                .thenReturn(Map.of(SESSION_ID, new WebShellApprovalSelection(initial, revision)));
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        var properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn(initial);
        var definitions = mock(JdbcManagedAgentDefinitionStore.class);
        when(definitions.pinnedContent(session)).thenReturn(Map.of());
        var resources = mock(JdbcManagedSessionStore.class);
        var connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions, definitions, resources);
        ReflectionTestUtils.setField(connector, "client", client);
        connector.createOrLoad("tenant-a", SESSION_ID, false);
        clearInvocations(client);
        when(capabilities.getFeatures()).thenReturn(custom ? List.of("approval-selection/1") : List.of());

        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, false))
                .hasMessageContaining("approval selection is unavailable");
        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, true, true))
                .hasMessageContaining("approval selection is unavailable");
        assertThatThrownBy(() -> connector.continueManagedRuntime("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID, "checkpoint", "activation"))
                .hasMessageContaining("approval selection is unavailable");
        assertThatThrownBy(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, false))
                .hasMessageContaining("approval selection is unavailable");
        assertThatThrownBy(() -> connector.submit("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID, SUBMIT_CONTENT, SUBMIT_DIGEST))
                .hasMessageContaining("approval selection is unavailable");
        var response = new ObjectMapper().createObjectNode().put("optionId", "allow")
                .put("inputRevision", 1L).put("policyRevision", "hosted-tool-approval/1");
        assertThatThrownBy(() -> connector.resolveAction("tenant-a", SESSION_ID, "action", response))
                .hasMessageContaining("approval selection is unavailable");
        var fresh = new QwenHostedHarnessConnector(properties, sessions, execution, actions, definitions, resources);
        ReflectionTestUtils.setField(fresh, "client", client);
        assertThatThrownBy(() -> fresh.createOrLoad("tenant-a", SESSION_ID, false))
                .hasMessageContaining("approval selection is unavailable");
        assertThatThrownBy(() -> fresh.createOrLoad("tenant-a", SESSION_ID, true, true))
                .hasMessageContaining("approval selection is unavailable");
        assertThatThrownBy(() -> fresh.resolveAction("tenant-a", SESSION_ID, "action", response))
                .hasMessageContaining("approval selection is unavailable");
        verify(client, never()).loadSession(any());
        verify(client, never()).createSession(any());
        verify(client, never()).continueManagedRuntime(any(), any(), any(), any());
        verify(client, never()).submitTurn(any());
        verify(client, never()).resolveAction(any(), any(), any(), anyLong(), any());

        when(capabilities.getFeatures()).thenReturn(List.of("targeted-cancel/1"));
        connector.recoverManagedCancellation("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID);
        var load = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(load.capture());
        Map<String, Object> request = ReflectionTestUtils.invokeMethod(load.getValue(), "toJson");
        assertThat(request).containsEntry("passiveManagedRuntimeRecovery", true)
                .containsEntry("cancellationTakeover", true)
                .containsEntry("cancellationPromptId", SUBMIT_PROMPT_ID)
                .doesNotContainKey("driveRuntimeRecovery");
        if (revision > 0) {
            clearInvocations(client);
            when(capabilities.getFeatures()).thenReturn(supported);
            var active = mock(TurnSummary.class);
            when(active.turnId()).thenReturn("active-turn");
            when(sessions.findActiveTurns("tenant-a", List.of(SESSION_ID))).thenReturn(Map.of(SESSION_ID, active));
            var turn = mock(TurnRecord.class);
            when(turn.promptId()).thenReturn(SUBMIT_PROMPT_ID);
            when(sessions.findTurn("tenant-a", SESSION_ID, "active-turn")).thenReturn(Optional.of(turn));
            assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, true, true))
                    .hasMessageContaining("approval snapshot is missing");
            assertThatThrownBy(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, false))
                    .hasMessageContaining("approval snapshot is missing");
            verify(client, never()).loadSession(any());
        }
    }

    @ParameterizedTest
    @CsvSource({"false,false", "true,false", "false,true", "true,true"})
    void storedDefinitionApprovalSelectionRequiresBothHarnessMarkers(boolean generic, boolean custom) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        var features = new ArrayList<String>();
        if (generic) {
            features.add("approval-selection/1");
        }
        if (custom) {
            features.add("agent-definition-approval-selection/1");
        }
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getFeatures()).thenReturn(features);
        var connector = connector(client);
        assertThat(connector.supportsApprovalSelection()).isEqualTo(generic);
        assertThat(connector.supportsAgentDefinitionApprovalSelection()).isEqualTo(generic && custom);
        when(client.capabilities()).thenThrow(new IllegalStateException("HostedHarnessClient is closed"));
        assertThat(connector.supportsAgentDefinitionApprovalSelection()).isFalse();
        verify(client, never()).loadSession(any());
        verify(client, never()).createSession(any());
    }

    @Test
    void extendedApprovalPoliciesRequireTheirOwnFeaturesAndTheBaseProtocol() {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        var connector = connector(client);
        when(capabilities.getFeatures()).thenReturn(List.of("auto-approval/1", "permission-rules/1"));
        assertThat(connector.supportsAutoApproval()).isFalse();
        assertThat(connector.supportsPermissionRules()).isFalse();
        when(capabilities.getFeatures()).thenReturn(List.of("approval-selection/1", "auto-approval/1", "permission-rules/1"));
        assertThat(connector.supportsAutoApproval()).isTrue();
        assertThat(connector.supportsPermissionRules()).isTrue();
        when(client.capabilities()).thenThrow(new IllegalStateException("unavailable"));
        assertThat(connector.supportsAutoApproval()).isFalse();
        assertThat(connector.supportsPermissionRules()).isFalse();
        verify(client, never()).loadSession(any());
        verify(client, never()).createSession(any());
    }

    @Test
    void titleCapabilityPreflightDoesNotAttachOrSendAMutation() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities unsupported = mock(HostedHarnessCapabilities.class);
        HostedHarnessCapabilities supported = mock(HostedHarnessCapabilities.class);
        when(supported.getTitleProtocolVersion()).thenReturn(1);
        when(client.capabilities()).thenReturn(unsupported, supported)
                .thenThrow(new IllegalStateException("HostedHarnessClient is closed"));
        QwenHostedHarnessConnector connector = connector(client);
        assertThat(connector.supportsFencedTitles()).isFalse();
        assertThat(connector.supportsFencedTitles()).isTrue();
        assertThat(connector.supportsFencedTitles()).isFalse();
        verify(client, times(3)).capabilities();
        verify(client, never()).loadSession(any());
        verify(client, never()).createSession(any());
        verify(client, never()).updateSessionTitle(any(), any(), anyLong());
    }

    @Test
    void lifecycleCapabilityFailsClosedWhenTheCachedClientWasClosed() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities unsupported = mock(HostedHarnessCapabilities.class);
        HostedHarnessCapabilities supported = mock(HostedHarnessCapabilities.class);
        // D3: ordinary files negotiates lifecycle v2 through the profile list.
        when(supported.getLifecycleV2Profiles()).thenReturn(List.of("hosted-workspace-files/1"));
        when(client.capabilities()).thenReturn(unsupported, supported)
                .thenThrow(new IllegalStateException("HostedHarnessClient is closed"));
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties, sessions, execution);
        ReflectionTestUtils.setField(connector, "client", client);

        assertThat(connector.supportsLifecycle()).isFalse();
        assertThat(connector.supportsLifecycle()).isTrue();
        assertThat(connector.supportsLifecycle()).isFalse();
        verify(client, times(3)).capabilities();
        verifyNoInteractions(sessions, execution);
    }

    @Test
    void externalProfileRequiresExactNegotiationButSavedCloseSurvivesFilesDisablement() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getLifecycleProtocolVersion()).thenReturn(1);
        var properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var connector = new QwenHostedHarnessConnector(properties, mock(AgentStateStore.class), mock(WorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        String profile = "hosted-workspace-external-files/1";
        // Empty features list: no negotiation possible.
        assertThat(connector.supportsLifecycle(profile)).isFalse();
        // Wrong version (/2): exact match required, not a prefix or version-range.
        when(capabilities.getFeatures()).thenReturn(List.of("hosted-workspace-external-files/2"));
        assertThat(connector.supportsLifecycle(profile)).isFalse();
        assertThat(connector.supportsSavedLifecycle(profile)).isFalse();
        // Prefix-similar but different profile: must not match.
        when(capabilities.getFeatures()).thenReturn(List.of("hosted-workspace-external-files/10"));
        assertThat(connector.supportsLifecycle(profile)).isFalse();
        // Exact match: negotiation succeeds.
        when(capabilities.getFeatures()).thenReturn(List.of(profile));
        assertThat(connector.supportsLifecycle(profile)).isTrue();
        properties.getHarness().setWorkspaceFilesEnabled(false);
        assertThat(connector.supportsLifecycle(profile)).isFalse();
        assertThat(connector.supportsSavedLifecycle(profile)).isTrue();
        assertThat(connector.supportsSavedLifecycle("hosted-workspace-files/1")).isFalse();
        when(capabilities.getLifecycleProtocolVersion()).thenReturn(2);
        assertThat(connector.supportsSavedLifecycle(profile)).isFalse();
        verify(client, never()).createSession(any());
        verify(client, never()).loadSession(any());
    }

    @Test
    void externalAttachAdmitsAPinnedSkillCatalogButStillRefusesAnInitialSelection() {
        // Session skills are turn content, so a pinned catalog must reach the
        // create request instead of failing the external guard. An initial
        // selection still demands the extension/MCP lifecycle this profile never
        // negotiates, so it stays refused.
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getLifecycleProtocolVersion()).thenReturn(1);
        when(capabilities.getFeatures()).thenReturn(List.of(
                "hosted-workspace-external-files/1", "session-skills/2"));
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.createSession(any())).thenReturn(attached);
        var settings = properties();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        settings.getSessionStore().setEnabled(true);
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code",
                null, null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "workspace-a", 1, "storage-a", ".",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1),
                "default", "hosted-workspace-external-files/1", null, 0);
        var sessions = sessions();
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.isExternal(any())).thenReturn(true);
        var resources = mock(JdbcManagedSessionStore.class);
        var skills = mock(ManagedSessionSkills.class);
        List<Map<String, Object>> pinned =
                List.of(Map.of("name", "review", "description", "d", "body", "b"));
        when(skills.snapshot("tenant-a", SESSION_ID)).thenReturn(pinned);
        when(skills.effective(session)).thenReturn(pinned);
        when(skills.initialSelection("tenant-a", SESSION_ID)).thenReturn(null);
        var connector = new QwenHostedHarnessConnector(settings, sessions, execution,
                actions, mock(JdbcManagedAgentDefinitionStore.class), resources);
        ReflectionTestUtils.setField(connector, "client", client);
        ReflectionTestUtils.setField(connector, "sessionSkills", skills);

        connector.createOrLoad("tenant-a", SESSION_ID, false);
        ArgumentCaptor<CreateHarnessSession> create = ArgumentCaptor.forClass(CreateHarnessSession.class);
        verify(client).createSession(create.capture());
        var created = ReflectionTestUtils.<Map<String, Object>>invokeMethod(create.getValue(), "toJson");
        @SuppressWarnings("unchecked")
        var ref = (Map<String, Object>) created.get("sessionSkillsRef");
        byte[] expected = com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions
                .skillsBytes(pinned);
        String digest = org.apache.commons.codec.digest.DigestUtils.sha256Hex(expected);
        assertThat(ref).containsEntry("digest", digest)
                .containsEntry("byteLength", expected.length)
                .containsEntry("resourceId", "agent-skills-" + digest);

        when(skills.initialSelection("tenant-a", SESSION_ID))
                .thenReturn(Map.of("skills", List.of("review")));
        var refused = new QwenHostedHarnessConnector(settings, sessions, execution,
                actions, mock(JdbcManagedAgentDefinitionStore.class), resources);
        ReflectionTestUtils.setField(refused, "client", client);
        ReflectionTestUtils.setField(refused, "sessionSkills", skills);
        assertThatThrownBy(() -> refused.createOrLoad("tenant-a", SESSION_ID, false))
                .hasMessage("External Workspace files profile is unavailable");
    }

    @Test
    void successorDetachesTheOriginalSessionWithoutLoadingAnAttachment() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        QwenHostedHarnessConnector successor = connector(client);
        OperationRecord operation = mock(OperationRecord.class);
        when(operation.tenantId()).thenReturn("tenant-a");
        when(operation.sessionId()).thenReturn(SESSION_ID);
        when(operation.operationId()).thenReturn("delete-1");
        when(operation.claimGeneration()).thenReturn(2L);

        successor.detachLifecycle(operation);

        verify(client).detachLifecycle(SESSION_ID, Map.of("operationId", "delete-1", "claimGeneration", 2L));
        verify(client, never()).createSession(any());
        verify(client, never()).loadSession(any());
        verify(client, never()).settleLifecycle(any(), any());
    }

    @ParameterizedTest
    @ValueSource(ints = {404, 409, 503})
    void successorOnlyIgnoresAnAbsentAttachmentDuringLifecycleDetach(int status) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        OperationRecord operation = mock(OperationRecord.class);
        when(operation.tenantId()).thenReturn("tenant-a");
        when(operation.sessionId()).thenReturn(SESSION_ID);
        when(operation.operationId()).thenReturn("delete-1");
        when(operation.claimGeneration()).thenReturn(2L);
        DaemonHttpException failure = mock(DaemonHttpException.class);
        when(failure.getStatusCode()).thenReturn(status);
        doThrow(failure).when(client).detachLifecycle(SESSION_ID,
                Map.of("operationId", "delete-1", "claimGeneration", 2L));
        QwenHostedHarnessConnector successor = connector(client);
        if (status == 404) {
            assertThatCode(() -> successor.detachLifecycle(operation)).doesNotThrowAnyException();
        } else {
            assertThatThrownBy(() -> successor.detachLifecycle(operation)).isSameAs(failure);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-shell/1", "hosted-workspace-mcp/1"})
    void absentResourceAttachmentRecoversOnTheNextCurrentClaimAfterLostDetachReply(String profile) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        var oldRef = mock(HarnessSessionRef.class);
        var nextRef = mock(HarnessSessionRef.class);
        when(client.loadSession(any())).thenReturn(oldRef, nextRef);
        var sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(new SessionRecord("tenant-a", SESSION_ID,
                "qwen-code", null, null, "DELETING", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default", profile));
        var connector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        var operation = mock(OperationRecord.class);
        when(operation.tenantId()).thenReturn("tenant-a");
        when(operation.sessionId()).thenReturn(SESSION_ID);
        when(operation.operationId()).thenReturn("delete-1");
        when(operation.kind()).thenReturn(OperationKind.DELETE);
        when(operation.lifecycleProtocolVersion()).thenReturn(2);
        when(operation.claimGeneration()).thenReturn(2L);
        var absent = mock(DaemonHttpException.class);
        when(absent.getStatusCode()).thenReturn(404);
        when(client.settleLifecycle(org.mockito.ArgumentMatchers.eq(oldRef), any())).thenReturn(Map.of()).thenThrow(absent);
        when(client.settleLifecycle(org.mockito.ArgumentMatchers.eq(nextRef), any())).thenReturn(Map.of());
        var unknown = mock(MutationOutcomeUnknownException.class);
        doThrow(unknown).when(client).detachLifecycle(oldRef, Map.of("operationId", "delete-1", "claimGeneration", 2L));

        connector.prepareLifecycleResources(operation);
        assertThatThrownBy(() -> connector.detachLifecycle(operation)).isSameAs(unknown);
        when(operation.claimGeneration()).thenReturn(3L);
        assertThatThrownBy(() -> connector.prepareLifecycleResources(operation)).isSameAs(absent);
        verify(client, times(1)).loadSession(any());
        connector.prepareLifecycleResources(operation);

        var loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, times(2)).loadSession(loads.capture());
        Map<String, Object> recovered = ReflectionTestUtils.invokeMethod(loads.getAllValues().getLast(), "toJson");
        assertThat(recovered).containsEntry("lifecycleAuthority", Map.of("operationId", "delete-1", "claimGeneration", 3L))
                .containsEntry("toolProfile", profile)
                .doesNotContainKeys("driveRuntimeRecovery", "cancellationTakeover");
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Map<String, Object>> requests = ArgumentCaptor.forClass(Map.class);
        verify(client).settleLifecycle(org.mockito.ArgumentMatchers.eq(nextRef), requests.capture());
        assertThat(requests.getValue()).containsEntry("phase", "prepare_resources").containsEntry("protocolVersion", 2)
                .containsEntry("authority", Map.of("operationId", "delete-1", "claimGeneration", 3L));
        verify(client, never()).createSession(any());
        verify(client, times(1)).detachLifecycle(any(HarnessSessionRef.class), any());
    }

    @ParameterizedTest
    @org.junit.jupiter.params.provider.CsvSource({"1,effects,404", "2,effects,404", "2,prepare_resources,409", "2,settle_resources,503"})
    void resourceCacheRefreshPreservesOtherLifecycleFailures(int protocol, String phase, int status) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        var ref = mock(HarnessSessionRef.class);
        when(client.loadSession(any())).thenReturn(ref);
        var sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(new SessionRecord("tenant-a", SESSION_ID,
                "qwen-code", null, null, "DELETING", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default",
                protocol == 1 ? "hosted-workspace-files/1" : "hosted-workspace-shell/1"));
        var connector = new QwenHostedHarnessConnector(properties(), sessions, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        var operation = mock(OperationRecord.class);
        when(operation.tenantId()).thenReturn("tenant-a");
        when(operation.sessionId()).thenReturn(SESSION_ID);
        when(operation.operationId()).thenReturn("delete-1");
        when(operation.kind()).thenReturn(OperationKind.DELETE);
        when(operation.claimGeneration()).thenReturn(2L);
        when(operation.lifecycleProtocolVersion()).thenReturn(protocol);
        var failure = mock(DaemonHttpException.class);
        when(failure.getStatusCode()).thenReturn(status);
        when(client.settleLifecycle(any(), any())).thenReturn(Map.of()).thenThrow(failure);
        Runnable call = switch (phase) {
            case "effects" -> () -> connector.settleLifecycle(operation);
            case "prepare_resources" -> () -> connector.prepareLifecycleResources(operation);
            default -> () -> connector.settleLifecycleResources(operation);
        };
        call.run();
        assertThatThrownBy(call::run).isSameAs(failure);
        assertThatThrownBy(call::run).isSameAs(failure);
        verify(client, times(1)).loadSession(any());
        verify(client, never()).createSession(any());
    }

    @ParameterizedTest
    @CsvSource({"hosted-workspace-files/1,false", "hosted-workspace-files/1,true",
            "hosted-workspace-files/2,false", "hosted-workspace-files/2,true",
            "hosted-workspace-shell/1,false", "hosted-workspace-shell/1,true",
            "hosted-workspace-files/3,false", "hosted-workspace-files/3,true",
            "hosted-workspace-team-lead/1,false", "hosted-workspace-team-lead/1,true",
            "hosted-workspace-mcp/1,false", "hosted-workspace-mcp/1,true"})
    void boundCreateConflictLoadsOriginalWorkspaceAndProfileAndRechecksCachedGrant(String profile, boolean publication) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        DaemonHttpException conflict = mock(DaemonHttpException.class);
        when(conflict.getStatusCode()).thenReturn(409);
        when(conflict.getErrorCode()).thenReturn("hosted_session_already_attached");
        when(client.createSession(any())).thenThrow(conflict);
        when(client.loadSession(any())).thenReturn(attached);
        AgentStateStore sessions = mock(AgentStateStore.class);
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default", profile);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getToolPublication().setEnabled(publication);
        properties.getToolPublication().setExecutionBytes(1048576L);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        when(attached.getApprovalMode()).thenReturn(null, "yolo", "default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);

        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, true))
                .hasMessageContaining("did not confirm");
        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, true))
                .hasMessageContaining("did not confirm");
        connector.createOrLoad("tenant-a", SESSION_ID, false);

        ArgumentCaptor<CreateHarnessSession> create = ArgumentCaptor.forClass(CreateHarnessSession.class);
        ArgumentCaptor<LoadHarnessSession> load = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).createSession(create.capture());
        verify(client, org.mockito.Mockito.times(3)).loadSession(load.capture());
        for (Object request : new Object[] {create.getValue(), load.getValue()}) {
            assertThat(ReflectionTestUtils.<Object>invokeMethod(request, "toJson").toString())
                    .contains("toolProfile=" + profile, "workspaceId=selected-workspace", "tenantId=tenant-a")
                    .doesNotContain("workspaceId=workspace-a");
        }
        Map<String, Object> created = ReflectionTestUtils.invokeMethod(create.getValue(), "toJson");
        if (publication && (profile.startsWith("hosted-workspace-shell/")
                || profile.equals("hosted-workspace-team-lead/1"))) {
            assertThat(created).containsEntry("captureBytes", 1048576L);
        } else {
            assertThat(created).doesNotContainKey("captureBytes");
        }
        assertThat(created)
                .containsEntry("approvalMode", "default")
                .containsEntry("approvalTimeoutMs", properties.getHarness().getApprovalTimeout().toMillis())
                .containsEntry("toolProfile", profile)
                .doesNotContainKey("childWorkspaces");
        if (profile.startsWith("hosted-workspace-shell/")) {
            assertThat(created).containsEntry("suppressChildAgents", true);
        } else {
            assertThat(created).doesNotContainKey("suppressChildAgents");
        }
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(load.getValue(), "toJson"))
                .doesNotContainKeys("childWorkspaces", "captureBytes", "childSnapshots");
        properties.getToolPublication().setExecutionBytes(2097152L);
        QwenHostedHarnessConnector restarted = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(restarted, "client", client);
        restarted.recoverManagedRuntime("tenant-a", SESSION_ID, false);
        verify(client, times(4)).loadSession(load.capture());
        Map<String, Object> recovered = ReflectionTestUtils.invokeMethod(load.getValue(), "toJson");
        assertThat(recovered).containsEntry("toolProfile", profile)
                .doesNotContainKey("captureBytes");
        if (profile.startsWith("hosted-workspace-shell/")) {
            assertThat(recovered).containsEntry("suppressChildAgents", true);
        } else {
            assertThat(recovered).doesNotContainKey("suppressChildAgents");
        }
        QwenHostedHarnessConnector renameRetry = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(renameRetry, "client", client);
        renameRetry.createOrLoad("tenant-a", SESSION_ID, false, true);
        verify(client, times(2)).createSession(any());
        verify(client, times(5)).loadSession(load.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(load.getValue(), "toJson"))
                .containsEntry("toolProfile", profile)
                .containsEntry("passiveManagedRuntimeRecovery", true)
                .doesNotContainKeys("driveRuntimeRecovery", "captureBytes");
        clearInvocations(execution);
        RuntimeBrokerException refusal = WorkspaceExecutionStore.unavailable();
        doThrow(refusal).when(execution).authorize(session);
        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, true))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error).isSameAs(refusal);
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isFalse();
                });
        verify(execution).authorize(session);

        properties.getHarness().setWorkspaceFilesEnabled(false);
        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, true))
                .hasMessage("Hosted Workspace files are disabled");
    }

    // #13753 I2: the child Workspace capability rides every create and
    // load the connector sends (attach, recovery, lifecycle settle), so the
    // Hosted Agent tool admits a worktree child only on a host that serves it.
    @ParameterizedTest
    @CsvSource({"hosted-workspace-files/1,false", "hosted-workspace-team-lead/1,false",
            "hosted-workspace-files/1,true", "hosted-workspace-shell/1,true"})
    void placementCapabilitiesRideEveryCreateAndLoad(String profile, boolean remote) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        String approval = remote ? "default" : "yolo";
        when(attached.getApprovalMode()).thenReturn(approval);
        when(client.createSession(any())).thenReturn(attached);
        when(client.loadSession(any())).thenReturn(attached);
        when(client.settleLifecycle(any(), any())).thenReturn(Map.of());
        AgentStateStore sessions = mock(AgentStateStore.class);
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), approval, profile);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setChildWorkspacesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn(approval);
        properties.getToolPublication().setEnabled(remote);
        properties.getToolPublication().setExecutionBytes(1048576L);
        JdbcSshWorkspaceStore ssh = mock(JdbcSshWorkspaceStore.class);
        if (remote) {
            when(ssh.runtimeStorage("tenant-a", "storage")).thenReturn(new SshRuntimeStorage(
                    "node-a", "storage", "/remote", Map.of("identity", Map.of("root", "/remote"),
                            "marker", Map.of("root", "/remote", "storageId", "storage"), "qwenVersion", "0.25.1")));
        }
        OperationRecord operation = mock(OperationRecord.class);
        when(operation.tenantId()).thenReturn("tenant-a");
        when(operation.sessionId()).thenReturn(SESSION_ID);
        when(operation.operationId()).thenReturn("close-1");
        when(operation.claimGeneration()).thenReturn(2L);
        when(operation.kind()).thenReturn(OperationKind.CLOSE);

        java.util.function.Supplier<QwenHostedHarnessConnector> fresh = () -> {
            QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(
                    properties, sessions, mock(JdbcWorkspaceExecutionStore.class), actions, null, null, ssh);
            ReflectionTestUtils.setField(connector, "client", client);
            return connector;
        };
        fresh.get().createOrLoad("tenant-a", SESSION_ID, false);
        fresh.get().createOrLoad("tenant-a", SESSION_ID, true);
        fresh.get().recoverManagedRuntime("tenant-a", SESSION_ID, false);
        fresh.get().settleLifecycle(operation);
        fresh.get().rename("tenant-a", SESSION_ID, "internal lead");
        ReflectionTestUtils.invokeMethod(fresh.get(), "messageStopAttachment", "tenant-a", SESSION_ID);

        ArgumentCaptor<CreateHarnessSession> create = ArgumentCaptor.forClass(CreateHarnessSession.class);
        ArgumentCaptor<LoadHarnessSession> load = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).createSession(create.capture());
        verify(client, times(5)).loadSession(load.capture());
        Map<String, Object> created = ReflectionTestUtils.invokeMethod(create.getValue(), "toJson");
        assertThat(created)
                .containsEntry("toolProfile", profile)
                .containsEntry("approvalMode", approval)
                .doesNotContainKey("childSnapshots");
        if (remote) {
            assertThat(created).containsEntry("foregroundOnly", true).doesNotContainKey("childWorkspaces");
            if (profile.contains("shell")) {
                assertThat(created).containsKey("captureBytes");
            }
        } else {
            assertThat(created).containsEntry("childWorkspaces", true).doesNotContainKey("foregroundOnly");
        }
        if (profile.contains("shell")) {
            assertThat(created).containsEntry("suppressChildAgents", true);
        } else {
            assertThat(created).doesNotContainKey("suppressChildAgents");
        }
        for (LoadHarnessSession request : load.getAllValues()) {
            Map<String, Object> wire = ReflectionTestUtils.invokeMethod(request, "toJson");
            assertThat(wire).containsEntry("toolProfile", profile).doesNotContainKey("childSnapshots");
            if (remote) {
                assertThat(wire).containsEntry("foregroundOnly", true).doesNotContainKey("childWorkspaces");
            } else {
                assertThat(wire).containsEntry("childWorkspaces", true).doesNotContainKey("foregroundOnly");
            }
            if (profile.contains("shell")) {
                assertThat(wire).containsEntry("suppressChildAgents", true);
            } else {
                assertThat(wire).doesNotContainKey("suppressChildAgents");
            }
        }
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(load.getAllValues().get(2), "toJson"))
                .containsEntry("lifecycleAuthority", Map.of("operationId", "close-1", "claimGeneration", 2L));

        // #13753 I3: the snapshot switch adds its flag to the same requests.
        properties.getRuntimeBroker().setChildSnapshotsEnabled(true);
        org.mockito.Mockito.clearInvocations(client);
        fresh.get().createOrLoad("tenant-a", SESSION_ID, false);
        fresh.get().createOrLoad("tenant-a", SESSION_ID, true);
        fresh.get().recoverManagedRuntime("tenant-a", SESSION_ID, false);
        fresh.get().settleLifecycle(operation);
        fresh.get().rename("tenant-a", SESSION_ID, "internal lead");
        ReflectionTestUtils.invokeMethod(fresh.get(), "messageStopAttachment", "tenant-a", SESSION_ID);
        ArgumentCaptor<CreateHarnessSession> snapshotCreate = ArgumentCaptor.forClass(CreateHarnessSession.class);
        ArgumentCaptor<LoadHarnessSession> snapshotLoad = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).createSession(snapshotCreate.capture());
        verify(client, times(5)).loadSession(snapshotLoad.capture());
        Map<String, Object> snapshotCreated = ReflectionTestUtils.invokeMethod(snapshotCreate.getValue(), "toJson");
        if (remote) {
            assertThat(snapshotCreated).containsEntry("foregroundOnly", true)
                    .doesNotContainKeys("childWorkspaces", "childSnapshots");
        } else {
            assertThat(snapshotCreated).containsEntry("childWorkspaces", true).containsEntry("childSnapshots", true);
        }
        for (LoadHarnessSession request : snapshotLoad.getAllValues()) {
            Map<String, Object> wire = ReflectionTestUtils.invokeMethod(request, "toJson");
            if (remote) {
                assertThat(wire).containsEntry("foregroundOnly", true).doesNotContainKeys("childWorkspaces", "childSnapshots");
            } else {
                assertThat(wire).containsEntry("childWorkspaces", true).containsEntry("childSnapshots", true);
            }
        }
    }

    @ParameterizedTest
    @CsvSource({"false,0", "false,1", "true,0", "true,1"})
    void sshPackageExecutionRequiresItsPersistedContractAndNeverEnablesRemoteWorktrees(boolean enabled, int contractVersion) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of("public-child-agents/1", "approval-selection/1", "session-extension-packages/1"));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of("hosted-workspace-shell/1"));
        var attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.createSession(any())).thenReturn(attached);
        when(client.loadSession(any())).thenReturn(attached);
        var sessions = sessions();
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null, null, "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", ".",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default", "hosted-workspace-shell/1", null, contractVersion);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        var settings = properties();
        settings.getExtensions().setEnabled(enabled);
        settings.getManagedExtensions().setEnabled(enabled);
        settings.getHarness().setWorkspaceFilesEnabled(true);
        settings.getHarness().setWorkspaceShellEnabled(true);
        settings.getHarness().setWorkspaceChildAgentsEnabled(true);
        settings.getRuntimeBroker().setDurableLocalProcess(true);
        settings.getRuntimeBroker().setChildWorkspacesEnabled(true);
        settings.getRuntimeBroker().setChildSnapshotsEnabled(true);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        var ssh = mock(JdbcSshWorkspaceStore.class);
        when(ssh.runtimeStorage("tenant-a", "storage")).thenReturn(new SshRuntimeStorage("node", "storage", "/remote",
                Map.of("identity", Map.of("root", "/remote"), "marker", Map.of("root", "/remote", "storageId", "storage"),
                        "qwenVersion", "0.25.1")));
        for (boolean loadExisting : List.of(false, true)) {
            var connector = new QwenHostedHarnessConnector(settings, sessions, mock(JdbcWorkspaceExecutionStore.class), actions, null, null, ssh);
            ReflectionTestUtils.setField(connector, "client", client);
            connector.createOrLoad("tenant-a", SESSION_ID, loadExisting);
        }
        var create = ArgumentCaptor.forClass(CreateHarnessSession.class);
        var load = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).createSession(create.capture());
        verify(client).loadSession(load.capture());
        Map<String, Object> created = ReflectionTestUtils.invokeMethod(create.getValue(), "toJson");
        Map<String, Object> loaded = ReflectionTestUtils.invokeMethod(load.getValue(), "toJson");
        for (var wire : List.of(created, loaded)) {
            assertThat(wire).doesNotContainKeys("childWorkspaces", "childSnapshots");
            // D5′: the admitted capability, not the extension switches, keeps
            // the SSH public child root's child lane; a version-0 Session stays
            // foreground-only.
            if (contractVersion == 1) {
                assertThat(wire).containsEntry("publicChildAgentsVersion", 1).doesNotContainKey("foregroundOnly");
            } else {
                assertThat(wire).containsEntry("foregroundOnly", true);
            }
        }
    }

    @Test
    void sshPublicChildSurfaceSurvivesTheChildAgentsSwitchOff() {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of("public-child-agents/1", "approval-selection/1",
                "session-extension-packages/1", "client-files/1"));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of("hosted-workspace-shell/1"));
        var attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.createSession(any())).thenReturn(attached);
        when(client.loadSession(any())).thenReturn(attached);
        var sessions = sessions();
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null, null, "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", ".",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default", "hosted-workspace-shell/1", null, 1);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        var settings = properties();
        settings.getExtensions().setEnabled(true);
        settings.getManagedExtensions().setEnabled(true);
        settings.getHarness().setWorkspaceFilesEnabled(true);
        settings.getHarness().setWorkspaceShellEnabled(true);
        // Every admission arm stays on except the mutable launch switch.
        settings.getHarness().setWorkspaceChildAgentsEnabled(false);
        settings.getRuntimeBroker().setDurableLocalProcess(true);
        settings.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.LOCAL_PROCESS);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        var ssh = mock(JdbcSshWorkspaceStore.class);
        when(ssh.runtimeStorage("tenant-a", "storage")).thenReturn(new SshRuntimeStorage("node", "storage", "/remote",
                Map.of("identity", Map.of("root", "/remote"), "marker", Map.of("root", "/remote", "storageId", "storage"),
                        "qwenVersion", "0.25.1")));
        for (boolean loadExisting : List.of(false, true)) {
            var connector = new QwenHostedHarnessConnector(settings, sessions, mock(JdbcWorkspaceExecutionStore.class), actions, null, null, ssh);
            ReflectionTestUtils.setField(connector, "client", client);
            connector.createOrLoad("tenant-a", SESSION_ID, loadExisting);
        }
        var create = ArgumentCaptor.forClass(CreateHarnessSession.class);
        var load = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).createSession(create.capture());
        verify(client).loadSession(load.capture());
        Map<String, Object> created = ReflectionTestUtils.invokeMethod(create.getValue(), "toJson");
        Map<String, Object> loaded = ReflectionTestUtils.invokeMethod(load.getValue(), "toJson");
        // The worker refuses a version-1 attach that carries foregroundOnly:true,
        // so the surface follows the persisted capability, NOT the mutable
        // workspace-child-agents-enabled switch: the switch gates new launches
        // (suppressChildAgents) and must not strand an admitted Session's
        // attach surface. Reading the switch in foregroundOnly reds this.
        for (var wire : List.of(created, loaded)) {
            assertThat(wire).containsEntry("publicChildAgentsVersion", 1)
                    .containsEntry("suppressChildAgents", true)
                    .doesNotContainKey("foregroundOnly");
        }
        var connector = new QwenHostedHarnessConnector(settings, sessions, mock(JdbcWorkspaceExecutionStore.class), actions, null, null, ssh);
        ReflectionTestUtils.setField(connector, "client", client);
        assertThat(ReflectionTestUtils.<Boolean>invokeMethod(connector, "publicChildLaunchAvailable", session)).isFalse();
        assertThat(connector.supportsClientFiles(session)).isTrue();
    }

    @Test
    void pooledEndpointAdmitsPublicChildrenWhenTheWorkerAdvertisesTheCapability() {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of("public-child-agents/1", "approval-selection/1"));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of("hosted-workspace-shell/1"));
        var connector = new QwenHostedHarnessConnector(properties(), sessions(),
                mock(JdbcWorkspaceExecutionStore.class), mock(JdbcManagedActionStore.class), null, null, null);
        connector.configurePool(new HarnessDiscovery.Endpoint("instance",
                java.net.URI.create("http://127.0.0.1:1"), true), client, null, null);
        // D5′: the deployment shape no longer gates; the negotiated capability
        // does. A worker without the token keeps children refused.
        assertThat(connector.supportsPublicChildAgents()).isTrue();
        when(capabilities.getFeatures()).thenReturn(List.of("approval-selection/1"));
        assertThat(connector.supportsPublicChildAgents()).isFalse();
    }

    @Test
    void sessionAwareClientFilesCapabilityMirrorsTheRegisterRefusal() {
        var sessions = sessions();
        var workspace = new ContextBinding("tenant-a", "selected-workspace", 1, "storage", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var actions = mock(JdbcManagedActionStore.class);
        var ssh = mock(JdbcSshWorkspaceStore.class);
        when(ssh.runtimeStorage("tenant-a", "storage")).thenReturn(new SshRuntimeStorage("node", "storage", "/remote",
                Map.of("identity", Map.of("root", "/remote"), "marker", Map.of("root", "/remote", "storageId", "storage"),
                        "qwenVersion", "0.25.1")));
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getFeatures()).thenReturn(List.of("client-files/1"));
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null, null, "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default", "hosted-workspace-files/1", null, 0);

        // A non-SSH Workspace with a tool profile is admitted.
        var noSsh = new QwenHostedHarnessConnector(properties(), sessions,
                mock(JdbcWorkspaceExecutionStore.class), actions, null, null, null);
        ReflectionTestUtils.setField(noSsh, "client", client);
        assertThat(noSsh.supportsClientFiles()).isTrue();
        assertThat(noSsh.supportsClientFiles(session)).isTrue();

        // An SSH Workspace with extensions off is foregroundOnly: the register
        // route refuses it, so the capability must too. Removing the
        // foregroundOnly check from the session-aware predicate reds this.
        var foregroundSettings = properties();
        foregroundSettings.getExtensions().setEnabled(false);
        foregroundSettings.getManagedExtensions().setEnabled(false);
        var sshForeground = new QwenHostedHarnessConnector(foregroundSettings, sessions,
                mock(JdbcWorkspaceExecutionStore.class), actions, null, null, ssh);
        ReflectionTestUtils.setField(sshForeground, "client", client);
        assertThat(sshForeground.supportsClientFiles(session)).isFalse();

        // D5′: the same SSH Workspace with an admitted public child root
        // (configuration + negotiated capability) is not foregroundOnly, so it
        // is admitted — the extension switches no longer gate the exception.
        when(capabilities.getFeatures()).thenReturn(List.of("client-files/1",
                "public-child-agents/1", "approval-selection/1"));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of("hosted-workspace-shell/1"));
        var childSettings = properties();
        childSettings.getHarness().setWorkspaceShellEnabled(true);
        var childSession = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null, null, "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default", "hosted-workspace-files/1", null, 1);
        var sshChild = new QwenHostedHarnessConnector(childSettings, sessions,
                mock(JdbcWorkspaceExecutionStore.class), actions, null, null, ssh);
        ReflectionTestUtils.setField(sshChild, "client", client);
        assertThat(sshChild.supportsClientFiles(childSession)).isTrue();
        // D5′: a depth-1 child keeps the admitted surface — the relaxation
        // must not tighten an existing SSH child — while its launch gate stays
        // closed through the lineage conjunct of publicChildLaunchAvailable.
        // Assert the launch predicate itself so the comment's second half is
        // load-bearing: a root may launch, a child with lineage may not.
        assertThat(ReflectionTestUtils.<Boolean>invokeMethod(sshChild, "publicChildLaunchAvailable", childSession)).isTrue();
        when(sessions.findChildLineage("tenant-a", SESSION_ID)).thenReturn(
                new com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage(
                        SESSION_ID, SESSION_ID, "run-1", 1));
        assertThat(sshChild.supportsClientFiles(childSession)).isTrue();
        assertThat(ReflectionTestUtils.<Boolean>invokeMethod(sshChild, "publicChildLaunchAvailable", childSession)).isFalse();

        // A profile-less Session is refused even when not foregroundOnly.
        var profileless = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null, null, "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default", null, null, 0);
        assertThat(noSsh.supportsClientFiles(profileless)).isFalse();
    }

    @Test
    void sessionAwareClientFilesFailsClosedWhenSshStorageIsDegraded() {
        var sessions = sessions();
        var workspace = new ContextBinding("tenant-a", "selected-workspace", 1, "storage", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var actions = mock(JdbcManagedActionStore.class);
        // The storage row exists but is not REGISTERED: runtimeStorage refuses
        // with workspace_unavailable instead of returning a storage authority.
        var ssh = mock(JdbcSshWorkspaceStore.class);
        when(ssh.runtimeStorage("tenant-a", "storage"))
                .thenThrow(WorkspaceExecutionStore.unavailable());
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getFeatures()).thenReturn(List.of("client-files/1"));
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null, null, "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1, workspace, "default", "hosted-workspace-files/1", null, 0);
        var settings = properties();
        settings.getExtensions().setEnabled(false);
        settings.getManagedExtensions().setEnabled(false);
        var connector = new QwenHostedHarnessConnector(settings, sessions,
                mock(JdbcWorkspaceExecutionStore.class), actions, null, null, ssh);
        ReflectionTestUtils.setField(connector, "client", client);
        // The capability is computed for every Session in a list; a degraded
        // storage authority must fail closed for this Session, not throw and
        // fail the whole list. Removing the try/catch reds this with
        // RuntimeBrokerException.
        assertThat(connector.supportsClientFiles(session)).isFalse();
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {" ", "plan", "unknown"})
    void invalidPersistedShellApprovalRefusesEveryAttachmentPathEvenAfterCaching(String mode) {
        var sessions = sessions();
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", ".",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default", "hosted-workspace-shell/1");
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        var properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var actions = mock(JdbcManagedActionStore.class);
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        var attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.loadSession(any())).thenReturn(attached);
        var connector = new QwenHostedHarnessConnector(properties, sessions, mock(JdbcWorkspaceExecutionStore.class), actions);
        ReflectionTestUtils.setField(connector, "client", client);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn(mode);
        OperationRecord operation = mock(OperationRecord.class);
        when(operation.tenantId()).thenReturn("tenant-a");
        when(operation.sessionId()).thenReturn(SESSION_ID);
        when(operation.operationId()).thenReturn("close-1");
        when(operation.claimGeneration()).thenReturn(2L);
        when(operation.kind()).thenReturn(OperationKind.CLOSE);
        for (boolean exists : new boolean[] {false, true}) {
            assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, exists))
                    .hasMessageContaining("requires a valid persisted approval mode");
        }
        assertThatThrownBy(() -> connector.settleLifecycle(operation))
                .hasMessageContaining("requires a valid persisted approval mode");
        assertThatThrownBy(() -> connector.runMessageOperation("tenant-a", SESSION_ID, Map.of(
                "operationId", "66666666-6666-4666-8666-666666666666", "kind", "stop")))
                .hasMessageContaining("requires a valid persisted approval mode");
        verifyNoInteractions(client);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        connector.createOrLoad("tenant-a", SESSION_ID, true);
        clearInvocations(client);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn(mode);
        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, true))
                .hasMessageContaining("requires a valid persisted approval mode");
        assertThatThrownBy(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, false))
                .hasMessageContaining("requires a valid persisted approval mode");
        assertThatThrownBy(() -> connector.recoverManagedCancellation("tenant-a", SESSION_ID))
                .hasMessageContaining("requires a valid persisted approval mode");
        assertThatThrownBy(() -> connector.cancel("tenant-a", SESSION_ID))
                .hasMessageContaining("requires a valid persisted approval mode");
        assertThatThrownBy(() -> connector.cancelManagedRuntime("tenant-a", SESSION_ID,
                "prompt", "checkpoint", "activation"))
                .hasMessageContaining("requires a valid persisted approval mode");
        assertThatThrownBy(() -> connector.resolveAction("tenant-a", SESSION_ID, "action",
                new ObjectMapper().createObjectNode().put("optionId", "allow")
                        .put("inputRevision", 1L).put("policyRevision", "hosted-tool-approval/1")))
                .hasMessageContaining("requires a valid persisted approval mode");
        assertThatThrownBy(() -> connector.stream("tenant-a", SESSION_ID, 0, "epoch"))
                .hasMessageContaining("requires a valid persisted approval mode");
        assertThatThrownBy(() -> connector.rename("tenant-a", SESSION_ID, "title"))
                .hasMessageContaining("requires a valid persisted approval mode");
        assertThatThrownBy(() -> connector.settleLifecycle(operation))
                .hasMessageContaining("requires a valid persisted approval mode");
        assertThatThrownBy(() -> connector.runMessageOperation("tenant-a", SESSION_ID, Map.of(
                "operationId", "66666666-6666-4666-8666-666666666666", "kind", "stop")))
                .hasMessageContaining("requires a valid persisted approval mode");
        verifyNoInteractions(client);
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = " ")
    void missingBoundProfileNeverLetsTheHarnessInferItsTools(String profile) {
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "workspace", 1, "storage", ".", "config", 1), "yolo", profile);
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getFeatures()).thenReturn(List.of("targeted-cancel/1"));
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions,
                mock(JdbcWorkspaceExecutionStore.class), actions);
        ReflectionTestUtils.setField(connector, "client", client);
        for (boolean exists : new boolean[] {false, true}) {
            assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, exists))
                    .hasMessage("Hosted Workspace Session tool profile is missing");
        }
        assertThatThrownBy(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, true, SUBMIT_PROMPT_ID))
                .hasMessage("Hosted Workspace Session tool profile is missing");
        verify(client, never()).createSession(any());
        verify(client, never()).loadSession(any());
    }

    @Test
    void coldRefusalStopsBeforeAnyHarnessCreateOrLoad() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "yolo", "hosted-workspace-files/1");
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        QwenHostedHarnessConnector cold = new QwenHostedHarnessConnector(properties, sessions, execution,
                mock(JdbcManagedActionStore.class));
        ReflectionTestUtils.setField(cold, "client", client);
        RuntimeBrokerException refusal = WorkspaceExecutionStore.unavailable();
        doThrow(refusal).when(execution).authorize(session);

        assertThatThrownBy(() -> cold.createOrLoad("tenant-a", SESSION_ID, true))
                .isSameAs(refusal);
        verifyNoInteractions(client);
    }

    @Test
    void transientAuthorizationFailurePropagatesUnchanged() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "yolo", "hosted-workspace-files/1");
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution,
                actions);
        ReflectionTestUtils.setField(connector, "client", client);
        connector.createOrLoad("tenant-a", SESSION_ID, true);
        clearInvocations(execution, client);
        DataAccessResourceFailureException transientFailure =
                new DataAccessResourceFailureException("db unavailable");
        doThrow(transientFailure).when(execution).authorize(session);

        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, true))
                .isSameAs(transientFailure);
        verify(execution).authorize(session);
        verifyNoInteractions(client);
    }

    @Test
    void recoverManagedRuntimeReusesAHealthyAttachment() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        QwenHostedHarnessConnector connector = connector(client);

        connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
        // A healthy Session attached to this very Harness is reused: the
        // second turn of the same Session must not re-load it.
        connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);

        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, org.mockito.Mockito.times(1))
                .loadSession(loads.capture());
        // A non-cancellation recovery drives the parked Turn: the wire flag
        // must say drive, not passive.
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(loads.getValue(), "toJson"))
                .containsEntry("driveRuntimeRecovery", true)
                .doesNotContainKey("passiveManagedRuntimeRecovery");
    }

    @Test
    void recoverManagedCancellationLoadsEvenOverAHealthyAttachment() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        QwenHostedHarnessConnector connector = connector(client);

        connector.recoverManagedCancellation("tenant-a", SESSION_ID);
        // The Session that sits on THIS Harness's plain attachment answered
        // the coded refusal to a plain cancel: only a cancellation
        // takeover load pays that park, so it goes out even though the
        // attachment is cached — and again on every re-entry, since a
        // swallowed retry is the round-9 wedge all over.
        connector.recoverManagedCancellation("tenant-a", SESSION_ID);

        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, org.mockito.Mockito.times(2))
                .loadSession(loads.capture());
        for (LoadHarnessSession load : loads.getAllValues()) {
            assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(load, "toJson"))
                    .containsEntry("cancellationTakeover", true)
                    .containsEntry("passiveManagedRuntimeRecovery", true)
                    .doesNotContainKey("driveRuntimeRecovery");
        }
    }

    @ParameterizedTest
    @org.junit.jupiter.params.provider.NullSource
    @ValueSource(strings = "hosted-workspace-files/1")
    void loadsAnExistingSessionWithoutCreatingIt(String profile) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef session = mock(HarnessSessionRef.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(session);
        when(session.getHarnessBootId()).thenReturn(BOOT_ID);
        AgentStateStore sessions = sessions();
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(
                new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                        null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1, null, "yolo", profile));
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties(), sessions,
                mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);

        HarnessConnector.Attachment attachment = connector.createOrLoad(
                "tenant-a", SESSION_ID, true);

        assertThat(attachment.bootId()).isEqualTo(BOOT_ID);
        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(loads.getValue(), "toJson"))
                .doesNotContainKey("toolProfile");
        verify(client, never()).createSession(any(CreateHarnessSession.class));
    }

    @Test
    void loadsAnExistingAuthorityAfterCreateConflicts() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef session = mock(HarnessSessionRef.class);
        DaemonHttpException conflict = mock(DaemonHttpException.class);
        when(conflict.getStatusCode()).thenReturn(409);
        when(conflict.getErrorCode()).thenReturn("hosted_session_already_attached");
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(session);
        when(client.createSession(any(CreateHarnessSession.class)))
                .thenThrow(conflict);
        when(session.getHarnessBootId()).thenReturn(BOOT_ID);
        QwenHostedHarnessConnector connector = connector(client);

        HarnessConnector.Attachment attachment = connector.createOrLoad(
                "tenant-a", SESSION_ID, false);

        assertThat(attachment.bootId()).isEqualTo(BOOT_ID);
        verify(client).loadSession(any(LoadHarnessSession.class));
        verify(client).createSession(any(CreateHarnessSession.class));
    }

    // A create's 409 is only a load fallback when it says the Session is
    // already there. The suspension gate, a full cold-open slot and a wedged
    // teardown share the status, and each must reach the caller with its own
    // code: loading again spends a second admission on a wait, and behind
    // open_busy it loads a journal the refused create never wrote.
    @ParameterizedTest
    @CsvSource({"hosted_session_already_attached,true",
            "managed_session_already_exists,true",
            "hosted_session_open_busy,false",
            "hosted_session_closing,false",
            "hosted_session_teardown_blocked,false",
            "hosted_harness_quiescing,false"})
    void onlyAnAlreadyHeldCreateConflictFallsBackToALoad(String code, boolean loads) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef session = mock(HarnessSessionRef.class);
        DaemonHttpException conflict = mock(DaemonHttpException.class);
        when(conflict.getStatusCode()).thenReturn(409);
        when(conflict.getErrorCode()).thenReturn(code);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(session);
        when(client.createSession(any(CreateHarnessSession.class))).thenThrow(conflict);
        when(session.getHarnessBootId()).thenReturn(BOOT_ID);
        QwenHostedHarnessConnector connector = connector(client);

        if (loads) {
            assertThat(connector.createOrLoad("tenant-a", SESSION_ID, false).bootId())
                    .isEqualTo(BOOT_ID);
            verify(client).loadSession(any(LoadHarnessSession.class));
        } else {
            assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, false))
                    .isSameAs(conflict);
            verify(client, never()).loadSession(any(LoadHarnessSession.class));
        }
        verify(client).createSession(any(CreateHarnessSession.class));
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void rechecksWorkspaceAuthorityOnCachedAttachmentAndKeepsPassiveRecoveryAuthorized(boolean verifiedRecovery) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = mock(SessionRecord.class);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.verifiedRecoveryEnabled()).thenReturn(verifiedRecovery);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(session.tenantId()).thenReturn("tenant-a");
        when(session.sessionId()).thenReturn(SESSION_ID);
        when(session.workspace()).thenReturn(new ContextBinding("tenant-a", "workspace", 1,
                "storage", ".", "config", 1));
        when(session.toolProfile()).thenReturn("hosted-workspace-files/1");
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        when(attached.getApprovalMode()).thenReturn("default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        connector.createOrLoad("tenant-a", SESSION_ID, true);
        verify(execution).authorize(session);

        doThrow(WorkspaceExecutionStore.unavailable()).when(execution).authorize(session);
        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, true))
                .hasMessageContaining("Workspace execution authority is unavailable");
        assertThatThrownBy(() -> connector.submit("tenant-a", SESSION_ID,
                "prompt", java.util.List.of(), "digest"))
                .hasMessageContaining("Workspace execution authority is unavailable");
        assertThatThrownBy(() -> connector.continueManagedRuntime("tenant-a", SESSION_ID,
                "prompt", "checkpoint", "activation"))
                .hasMessageContaining("Workspace execution authority is unavailable");
        verify(client, times(1)).loadSession(any(LoadHarnessSession.class));
        connector.createOrLoad("tenant-a", SESSION_ID, true, true);
        verify(execution).authorizePassiveAttachment(session);
        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, times(2)).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(loads.getAllValues().getFirst(), "toJson"))
                .doesNotContainKey("passiveManagedRuntimeRecovery");
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(loads.getValue(), "toJson"))
                .containsEntry("passiveManagedRuntimeRecovery", true);
        doThrow(new IllegalStateException("grant revoked")).when(execution).authorizePassiveAttachment(session);
        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID, true, true))
                .hasMessage("grant revoked");
        properties.getHarness().setWorkspaceFilesEnabled(false);
        assertThatThrownBy(() -> connector.submit("tenant-a", SESSION_ID,
                "prompt", java.util.List.of(), "digest"))
                .hasMessage("Hosted Workspace files are disabled");
    }

    @Test
    void automationOperationsRecheckWorkspaceAuthorityOnCachedAttachment() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = mock(SessionRecord.class);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.verifiedRecoveryEnabled()).thenReturn(true);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(session.tenantId()).thenReturn("tenant-a");
        when(session.sessionId()).thenReturn(SESSION_ID);
        when(session.workspace()).thenReturn(new ContextBinding("tenant-a", "workspace", 1,
                "storage", ".", "config", 1));
        when(session.toolProfile()).thenReturn("hosted-workspace-files/1");
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.runAutomationOperation(any(), any())).thenReturn(Map.of(
                "state", "settled", "replayed", true));
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        // The Session is attached and its attachment cached.
        connector.createOrLoad("tenant-a", SESSION_ID, true);
        clearInvocations(execution, client);
        Map<String, Object> fire = Map.of("operationId",
                "66666666-6666-4666-8666-666666666666", "kind", "fire_run",
                "scheduleId", "asch_0123456789abcdef0123456789abcdef",
                "definitionRevision", 1L, "occurrenceKey",
                "schedule:2026-06-01T10:00:00Z", "trigger", "scheduled",
                "firedAt", 1L);
        connector.runAutomationOperation("tenant-a", SESSION_ID, fire);
        verify(client).runAutomationOperation(any(), any());

        // The grant revoked while the Session stays attached: the relay
        // runs the same Workspace admission as submit and forwards nothing.
        doThrow(WorkspaceExecutionStore.unavailable()).when(execution).authorize(session);
        assertThatThrownBy(() -> connector.runAutomationOperation("tenant-a",
                SESSION_ID, fire))
                .hasMessageContaining("Workspace execution authority is unavailable");
        verify(execution, times(2)).authorize(session);
        verify(client, times(1)).runAutomationOperation(any(), any());
        // The scanner's mutation verbs go through the same gate.
        assertThatThrownBy(() -> connector.runAutomationOperation("tenant-a",
                SESSION_ID,
                Map.of("operationId", "66666666-6666-4666-8666-666666666666",
                        "kind", "define_schedule", "scheduleId",
                        "asch_0123456789abcdef0123456789abcdef", "definition",
                        Map.of())))
                .hasMessageContaining("Workspace execution authority is unavailable");
        verify(client, times(1)).runAutomationOperation(any(), any());
    }

    @Test
    void anAutomationOperationCallsTheClientStandingAfterItsCreateRoundTrip() {
        HostedHarnessClient oldClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities oldCapabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = mock(SessionRecord.class);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.verifiedRecoveryEnabled()).thenReturn(true);
        when(oldCapabilities.getBootId()).thenReturn(BOOT_ID);
        when(oldClient.capabilities()).thenReturn(oldCapabilities);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(session.tenantId()).thenReturn("tenant-a");
        when(session.sessionId()).thenReturn(SESSION_ID);
        when(session.harnessBootId()).thenReturn(null);
        when(session.workspace()).thenReturn(new ContextBinding("tenant-a", "workspace", 1,
                "storage", ".", "config", 1));
        when(session.toolProfile()).thenReturn("hosted-workspace-files/1");
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        HostedHarnessClient replacement = mock(HostedHarnessClient.class);
        when(replacement.runAutomationOperation(any(), any())).thenReturn(Map.of(
                "state", "settled", "replayed", true));
        // The create round trip blocks long enough for another worker's
        // adoption to clear the client a receiver-first read had captured.
        final QwenHostedHarnessConnector[] box = new QwenHostedHarnessConnector[1];
        when(oldClient.createSession(any(CreateHarnessSession.class)))
                .thenAnswer(invocation -> {
                    ReflectionTestUtils.setField(box[0], "client", null);
                    return attached;
                });
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties, sessions, execution, actions) {
                    @Override
                    HostedHarnessClient createClient() {
                        return replacement;
                    }
                };
        box[0] = connector;
        ReflectionTestUtils.setField(connector, "client", oldClient);
        Map<String, Object> fire = Map.of("operationId",
                "66666666-6666-4666-8666-666666666666", "kind", "fire_run",
                "scheduleId", "asch_0123456789abcdef0123456789abcdef",
                "definitionRevision", 1L, "occurrenceKey",
                "schedule:2026-06-01T10:00:00Z", "trigger", "scheduled",
                "firedAt", 1L);
        assertThat(connector.runAutomationOperation("tenant-a", SESSION_ID, fire))
                .containsEntry("state", "settled");
        // The operation must land on the client standing after the create,
        // never on the instance an adoption closed inside the round trip.
        verify(replacement).runAutomationOperation(attached, fire);
        verify(oldClient, never()).runAutomationOperation(any(), any());
    }

    @Test
    void automationOperationReattachesAPreviouslyAttachedSessionThroughTakeover() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = mock(SessionRecord.class);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.verifiedRecoveryEnabled()).thenReturn(true);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(session.tenantId()).thenReturn("tenant-a");
        when(session.sessionId()).thenReturn(SESSION_ID);
        // Attached before by a process this one never saw.
        when(session.harnessBootId()).thenReturn(BOOT_ID);
        when(session.workspace()).thenReturn(new ContextBinding("tenant-a", "workspace", 1,
                "storage", ".", "config", 1));
        when(session.toolProfile()).thenReturn("hosted-workspace-files/1");
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.runAutomationOperation(any(), any())).thenReturn(Map.of(
                "state", "settled", "replayed", true));
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        Map<String, Object> fire = Map.of("operationId",
                "66666666-6666-4666-8666-666666666666", "kind", "fire_run",
                "scheduleId", "asch_0123456789abcdef0123456789abcdef",
                "definitionRevision", 1L, "occurrenceKey",
                "schedule:2026-06-01T10:00:00Z", "trigger", "scheduled",
                "firedAt", 1L);
        connector.runAutomationOperation("tenant-a", SESSION_ID, fire);

        // The dead boot's plain load would answer
        // hosted_session_already_attached: the relay went through the
        // takeover load a Turn would take, once, and then the operation.
        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, times(1)).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(
                loads.getValue(), "toJson"))
                .containsEntry("driveRuntimeRecovery", true);
        verify(client).runAutomationOperation(any(), any());
    }

    // #14548: an automation verb can be the first thing a Session ever
    // does. A Session created with no input has no journal on the Harness
    // to load, so the verb must create the Session the way its first Turn
    // would — never load it — and bind the boot id at Session level,
    // which the Turn path's bindHarness cannot do without a Turn.
    @Test
    void anAutomationOperationOnANeverAttachedSessionCreatesItAndBindsItsBootId() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.createSession(any(CreateHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        AgentStateStore sessions = mock(AgentStateStore.class);
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default",
                "hosted-workspace-files/1");
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        when(client.runAutomationOperation(any(), any())).thenReturn(Map.of(
                "state", "settled", "replayed", true));
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        Map<String, Object> fire = Map.of("operationId",
                "66666666-6666-4666-8666-666666666666", "kind", "fire_run",
                "scheduleId", "asch_0123456789abcdef0123456789abcdef",
                "definitionRevision", 1L, "occurrenceKey",
                "schedule:2026-06-01T10:00:00Z", "trigger", "scheduled",
                "firedAt", 1L);
        assertThat(connector.runAutomationOperation("tenant-a", SESSION_ID, fire))
                .containsEntry("state", "settled");
        verify(client).createSession(any(CreateHarnessSession.class));
        verify(client, never()).loadSession(any());
        verify(sessions).bindSessionHarness("tenant-a", SESSION_ID, BOOT_ID);
        verify(client).runAutomationOperation(attached, fire);
    }

    // The never-attached create raced a peer that already created the
    // Session, and the plain load the create's 409 falls back to answers
    // hosted_session_already_attached: the verb re-takes the Session
    // through the passive load and still binds the boot id (#14548).
    @Test
    void anAutomationOperationOnANeverAttachedSessionReTakesItPassivelyWhenTheHarnessHoldsIt() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        DaemonHttpException conflict = mock(DaemonHttpException.class);
        when(conflict.getStatusCode()).thenReturn(409);
        when(conflict.getErrorCode()).thenReturn("hosted_session_already_attached");
        when(client.createSession(any(CreateHarnessSession.class))).thenThrow(conflict);
        DaemonHttpException alreadyAttached = mock(DaemonHttpException.class);
        when(alreadyAttached.getStatusCode()).thenReturn(409);
        when(alreadyAttached.getErrorCode()).thenReturn("hosted_session_already_attached");
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenThrow(alreadyAttached)
                .thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        AgentStateStore sessions = mock(AgentStateStore.class);
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "default",
                "hosted-workspace-files/1");
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        when(client.runAutomationOperation(any(), any())).thenReturn(Map.of(
                "state", "settled", "replayed", true));
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        Map<String, Object> fire = Map.of("operationId",
                "66666666-6666-4666-8666-666666666666", "kind", "fire_run",
                "scheduleId", "asch_0123456789abcdef0123456789abcdef",
                "definitionRevision", 1L, "occurrenceKey",
                "schedule:2026-06-01T10:00:00Z", "trigger", "scheduled",
                "firedAt", 1L);
        assertThat(connector.runAutomationOperation("tenant-a", SESSION_ID, fire))
                .containsEntry("state", "settled");
        verify(client).createSession(any(CreateHarnessSession.class));
        verify(client, times(2)).loadSession(any(LoadHarnessSession.class));
        verify(sessions).bindSessionHarness("tenant-a", SESSION_ID, BOOT_ID);
        verify(client).runAutomationOperation(attached, fire);
    }

    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/1", "hosted-workspace-shell/1"})
    void childOperationPassivelyReattachesAfterControlPlaneRestart(String profile) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = mock(SessionRecord.class);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.verifiedRecoveryEnabled()).thenReturn(false);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(session.tenantId()).thenReturn("tenant-a");
        when(session.sessionId()).thenReturn(SESSION_ID);
        when(session.harnessBootId()).thenReturn(BOOT_ID);
        when(session.workspace()).thenReturn(new ContextBinding("tenant-a", "workspace", 1,
                "storage", ".", "config", 1));
        when(session.toolProfile()).thenReturn(profile);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        DaemonHttpException alreadyAttached = mock(DaemonHttpException.class);
        when(alreadyAttached.getStatusCode()).thenReturn(409);
        when(alreadyAttached.getErrorCode()).thenReturn("hosted_session_already_attached");
        when(client.loadSession(any(LoadHarnessSession.class))).thenAnswer(invocation -> {
            LoadHarnessSession load = invocation.getArgument(0);
            Map<String, Object> request = ReflectionTestUtils.invokeMethod(load, "toJson");
            if (!Boolean.TRUE.equals(request.get("passiveManagedRuntimeRecovery"))) {
                throw alreadyAttached;
            }
            assertThat(request).doesNotContainEntry("driveRuntimeRecovery", true);
            assertThat(ReflectionTestUtils.getField(load, "harnessSessionId")).isEqualTo(SESSION_ID);
            return attached;
        });
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        Map<String, Object> settlement = Map.of("kind", "attach", "childRunId", "run-1");

        assertThatCode(() -> connector.runChildOperation("tenant-a", SESSION_ID, settlement))
                .doesNotThrowAnyException();
        connector.runChildOperation("tenant-a", SESSION_ID, settlement);
        verify(client, times(1)).loadSession(any());
        verify(client, times(2)).runChildOperation(attached, settlement);
        verify(execution).authorizePassiveAttachment(session);
    }

    @Test
    void messageOperationsReattachThroughTakeoverAndGateTheVerbsThatWake() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = mock(SessionRecord.class);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.verifiedRecoveryEnabled()).thenReturn(true);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(session.tenantId()).thenReturn("tenant-a");
        when(session.sessionId()).thenReturn(SESSION_ID);
        // Attached before by a process this one never saw.
        when(session.harnessBootId()).thenReturn(BOOT_ID);
        when(session.workspace()).thenReturn(new ContextBinding("tenant-a", "workspace", 1,
                "storage", ".", "config", 1));
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        connector.runMessageOperation("tenant-a", SESSION_ID, Map.of(
                "operationId", "66666666-6666-4666-8666-666666666666",
                "messageId", "msg_1", "kind", "handover",
                "targetSessionId", "target"));

        // The relay outlives the control plane that attached the Session:
        // the takeover load a Turn takes, never the plain load the Harness
        // would answer hosted_session_already_attached.
        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, times(1)).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(
                loads.getValue(), "toJson"))
                .containsEntry("driveRuntimeRecovery", true);
        verify(client, times(1)).runMessageOperation(any(), any());

        // The grant revoked while the Session stays attached: a receipt and
        // a consume reconciliation start work in the Session, so they run
        // the Workspace admission and forward nothing; the sender's own
        // journal steps still land.
        doThrow(WorkspaceExecutionStore.unavailable()).when(execution).authorize(session);
        for (String kind : java.util.List.of("receive", "consume")) {
            assertThatThrownBy(() -> connector.runMessageOperation("tenant-a",
                    SESSION_ID, Map.of("operationId",
                            "66666666-6666-4666-8666-666666666666",
                            "messageId", "msg_1", "kind", kind)))
                    .hasMessageContaining("Workspace execution authority is unavailable");
        }
        verify(client, times(1)).runMessageOperation(any(), any());
        connector.runMessageOperation("tenant-a", SESSION_ID, Map.of(
                "operationId", "66666666-6666-4666-8666-666666666666",
                "messageId", "msg_1", "kind", "accepted",
                "inputId", "msg_1:message"));
        verify(client, times(2)).runMessageOperation(any(), any());
        properties.getHarness().setWorkspaceFilesEnabled(false);
        assertThatThrownBy(() -> connector.runMessageOperation("tenant-a",
                SESSION_ID, Map.of("operationId",
                        "66666666-6666-4666-8666-666666666666",
                        "messageId", "msg_1", "kind", "receive")))
                .hasMessage("Hosted Workspace files are disabled");
    }

    // MQ2c: a transport wake takes the relay verbs' new-work order — the
    // Workspace admission, the takeover load for a Session another process
    // attached — and loads nothing for a Session this node already holds.
    @Test
    void aTransportWakeLoadsThroughTheNewWorkAdmission() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = mock(SessionRecord.class);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.verifiedRecoveryEnabled()).thenReturn(true);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(session.tenantId()).thenReturn("tenant-a");
        when(session.sessionId()).thenReturn(SESSION_ID);
        when(session.harnessBootId()).thenReturn(BOOT_ID);
        when(session.workspace()).thenReturn(new ContextBinding("tenant-a", "workspace", 1,
                "storage", ".", "config", 1));
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        assertThat(connector.writerIdentity()).isNull();
        ReflectionTestUtils.setField(connector, "client", client);
        assertThat(connector.writerIdentity()).isEqualTo(BOOT_ID);

        // A Session a process this one never saw attached: the takeover load.
        assertThat(connector.activateForWake("tenant-a", SESSION_ID)).isTrue();
        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, times(1)).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(
                loads.getValue(), "toJson"))
                .containsEntry("driveRuntimeRecovery", true);
        verify(execution, atLeastOnce()).authorize(session);
        assertThat(connector.attachedSessions()).containsExactly(
                new HarnessConnector.AttachedSession("tenant-a", SESSION_ID));

        // Under the wake fence a cached reference is stale: a later wake
        // evicts it and recovery-loads again. Skipping Sessions a live
        // writer holds is the fence's job, not this verb's.
        assertThat(connector.activateForWake("tenant-a", SESSION_ID)).isTrue();
        verify(client, times(2)).loadSession(any(LoadHarnessSession.class));

        // SQL recovery re-proves the generation even with that cached attachment.
        connector.recoverForWake("tenant-a", SESSION_ID);
        connector.recoverForWake("tenant-a", SESSION_ID);
        verify(client, times(4)).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(
                loads.getValue(), "toJson"))
                .containsEntry("passiveManagedRuntimeRecovery", true)
                .doesNotContainEntry("driveRuntimeRecovery", true);

        // The grant revoked: a fresh node's wake runs the admission and
        // loads nothing.
        QwenHostedHarnessConnector fresh = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(fresh, "client", client);
        doThrow(WorkspaceExecutionStore.unavailable()).when(execution).authorize(session);
        assertThatThrownBy(() -> fresh.activateForWake("tenant-a", SESSION_ID))
                .hasMessageContaining("Workspace execution authority is unavailable");
        assertThatThrownBy(() -> connector.recoverForWake("tenant-a", SESSION_ID))
                .hasMessageContaining("Workspace execution authority is unavailable");
        verify(client, times(4)).loadSession(any(LoadHarnessSession.class));
    }

    @Test
    void aLateWakeRecoveryCannotOverwriteANewerAttachmentOrItsRecoveryMarker() throws Exception {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        HarnessSessionRef live = mock(HarnessSessionRef.class);
        HarnessSessionRef stale = mock(HarnessSessionRef.class);
        when(live.getHarnessBootId()).thenReturn(BOOT_ID);
        when(stale.getHarnessBootId()).thenReturn(NEW_BOOT_ID);
        when(live.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        QwenHostedHarnessConnector connector = connector(client);
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AtomicInteger calls = new AtomicInteger();
        when(client.loadSession(any())).thenAnswer(invocation -> {
            if (calls.incrementAndGet() == 1) {
                entered.countDown();
                assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                return stale;
            }
            return live;
        });
        var worker = java.util.concurrent.Executors.newFixedThreadPool(2);
        try {
            var recovery = worker.submit(() -> connector.recoverForWake("tenant-a", SESSION_ID));
            assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
            var activation = worker.submit(() -> connector.activateForWake("tenant-a", SESSION_ID));
            awaitQueuedOnTheSingleSlot(connector);
            release.countDown();
            assertThatThrownBy(() -> recovery.get(10, TimeUnit.SECONDS))
                    .hasCauseInstanceOf(IllegalStateException.class)
                    .hasRootCauseMessage("Hosted Harness generation moved during passive load");
            assertThat(activation.get(10, TimeUnit.SECONDS)).isTrue();
            Map<?, ?> attached = (Map<?, ?>) ReflectionTestUtils.getField(connector, "attachments");
            assertThat(attached).hasSize(1);
            assertThat(attached.values().iterator().next()).isSameAs(live);
            assertThat((java.util.Set<?>) ReflectionTestUtils.getField(connector, "pendingRecovery")).hasSize(1);
            verify(client, times(2)).loadSession(any());
        } finally {
            release.countDown();
            worker.shutdownNow();
        }
    }

    @Test
    void adoptionDuringTheFirstPublicationCannotLeaveAnOldBootCached() throws Exception {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        HarnessSessionRef ref = mock(HarnessSessionRef.class);
        when(ref.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        var checked = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var first = new java.util.concurrent.atomic.AtomicBoolean(true);
        when(ref.getHarnessBootId()).thenAnswer(invocation -> {
            if (first.getAndSet(false)) {
                checked.countDown();
                assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
            }
            return BOOT_ID;
        });
        when(client.loadSession(any())).thenReturn(ref);
        QwenHostedHarnessConnector connector = connector(client);
        var worker = java.util.concurrent.Executors.newSingleThreadExecutor();
        try {
            var load = worker.submit(() -> connector.recoverForWake("tenant-a", SESSION_ID));
            assertThat(checked.await(10, TimeUnit.SECONDS)).isTrue();
            HostedHarnessGenerationException mismatch = mock(HostedHarnessGenerationException.class);
            when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
            ReflectionTestUtils.invokeMethod(connector, "adoptGeneration", mismatch);
            release.countDown();
            assertThatThrownBy(() -> load.get(10, TimeUnit.SECONDS))
                    .hasCauseInstanceOf(IllegalStateException.class)
                    .hasRootCauseMessage("Hosted Harness generation moved during passive load");
            assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector, "attachments")).isEmpty();
            assertThat((java.util.Set<?>) ReflectionTestUtils.getField(connector, "pendingRecovery")).isEmpty();
            verify(client).close();
        } finally {
            release.countDown();
            worker.shutdownNow();
        }
    }

    @Test
    void adoptionCannotEraseAMarkerWhileItsAttachmentIsBeingPublished() throws Exception {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        HarnessSessionRef ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(ref.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        when(client.loadSession(any())).thenReturn(ref);
        QwenHostedHarnessConnector connector = connector(client);
        var added = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        java.util.Set<Object> values = java.util.concurrent.ConcurrentHashMap.newKeySet();
        var markers = new java.util.AbstractSet<Object>() {
            @Override
            public boolean add(Object key) {
                boolean fresh = values.add(key);
                added.countDown();
                try {
                    assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
                return fresh;
            }

            @Override
            public java.util.Iterator<Object> iterator() {
                return values.iterator();
            }

            @Override
            public int size() {
                return values.size();
            }
        };
        ReflectionTestUtils.setField(connector, "pendingRecovery", markers);
        var workers = java.util.concurrent.Executors.newFixedThreadPool(2);
        try {
            var load = workers.submit(() -> connector.recoverForWake("tenant-a", SESSION_ID));
            assertThat(added.await(10, TimeUnit.SECONDS)).isTrue();
            HostedHarnessGenerationException mismatch = mock(HostedHarnessGenerationException.class);
            when(mismatch.getActualBootId()).thenReturn(BOOT_ID);
            var adoption = workers.submit(() -> ReflectionTestUtils.invokeMethod(connector, "adoptGeneration", mismatch));
            adoption.get(10, TimeUnit.SECONDS);
            release.countDown();
            load.get(10, TimeUnit.SECONDS);
            Map<?, ?> attached = (Map<?, ?>) ReflectionTestUtils.getField(connector, "attachments");
            assertThat(attached).hasSize(1);
            assertThat(attached.values().iterator().next()).isSameAs(ref);
            assertThat(values).hasSize(1);
        } finally {
            release.countDown();
            workers.shutdownNow();
        }
    }

    @Test
    void recoveryOfANeverAttachedSessionRegistersThePassiveLoad() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        HarnessSessionRef ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.loadSession(any())).thenReturn(ref);
        QwenHostedHarnessConnector connector = connector(client);
        assertThat(connector.attachedSessions()).isEmpty();
        connector.recoverForWake("tenant-a", SESSION_ID);
        assertThat(connector.attachedSessions()).containsExactly(new HarnessConnector.AttachedSession("tenant-a", SESSION_ID));
        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(loads.getValue(), "toJson"))
                .containsEntry("passiveManagedRuntimeRecovery", true)
                .doesNotContainEntry("driveRuntimeRecovery", true);
    }

    @Test
    void aCurrentRecoveryReplacesAnOlderCachedBoot() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        HarnessSessionRef stale = mock(HarnessSessionRef.class);
        when(stale.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.loadSession(any())).thenReturn(stale);
        QwenHostedHarnessConnector connector = connector(client);
        connector.recoverForWake("tenant-a", SESSION_ID);

        HostedHarnessClient replacement = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities newCapabilities = mock(HostedHarnessCapabilities.class);
        when(replacement.capabilities()).thenReturn(newCapabilities);
        when(newCapabilities.getBootId()).thenReturn(NEW_BOOT_ID);
        HarnessSessionRef live = mock(HarnessSessionRef.class);
        when(live.getHarnessBootId()).thenReturn(NEW_BOOT_ID);
        when(live.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        when(replacement.loadSession(any())).thenReturn(live);
        ReflectionTestUtils.setField(connector, "client", replacement);
        connector.recoverForWake("tenant-a", SESSION_ID);
        Map<?, ?> attached = (Map<?, ?>) ReflectionTestUtils.getField(connector, "attachments");
        assertThat(attached).hasSize(1);
        assertThat(attached.values().iterator().next()).isSameAs(live);
        assertThat((java.util.Set<?>) ReflectionTestUtils.getField(connector, "pendingRecovery")).hasSize(1);
    }

    @Test
    void wakeRecoveryAdoptsTheNextGenerationAfterAMismatch() {
        HostedHarnessClient oldClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities oldCapabilities = mock(HostedHarnessCapabilities.class);
        when(oldClient.capabilities()).thenReturn(oldCapabilities);
        when(oldCapabilities.getBootId()).thenReturn(BOOT_ID);
        HostedHarnessGenerationException mismatch = mock(HostedHarnessGenerationException.class);
        when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
        when(oldClient.loadSession(any())).thenThrow(mismatch);
        QwenHostedHarnessConnector connector = connector(oldClient);
        assertThatThrownBy(() -> connector.recoverForWake("tenant-a", SESSION_ID)).isSameAs(mismatch);
        verify(oldClient).close();
        assertThat(ReflectionTestUtils.getField(connector, "client")).isNull();
        HostedHarnessClient newClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities newCapabilities = mock(HostedHarnessCapabilities.class);
        when(newClient.capabilities()).thenReturn(newCapabilities);
        when(newCapabilities.getBootId()).thenReturn(NEW_BOOT_ID);
        HarnessSessionRef ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessBootId()).thenReturn(NEW_BOOT_ID);
        when(newClient.loadSession(any())).thenReturn(ref);
        ReflectionTestUtils.setField(connector, "client", newClient);
        connector.recoverForWake("tenant-a", SESSION_ID);
        verify(newClient).loadSession(any());
        Map<?, ?> attached = (Map<?, ?>) ReflectionTestUtils.getField(connector, "attachments");
        assertThat(attached).hasSize(1);
        assertThat(attached.values().iterator().next()).isSameAs(ref);
    }

    // H4f × H4d-b: a stopped run's message stop must never start the work
    // it stops. A Session this process does not hold loads passively with
    // its message inputs already stopped, under the committed stop's own
    // authorization, and a held one takes the stop directly.
    @Test
    void aMessageStopLoadsTheSessionWithItsMessagesAlreadyStopped() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = mock(SessionRecord.class);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(session.tenantId()).thenReturn("tenant-a");
        when(session.sessionId()).thenReturn(SESSION_ID);
        when(session.harnessBootId()).thenReturn(BOOT_ID);
        when(session.workspace()).thenReturn(new ContextBinding("tenant-a", "workspace", 1,
                "storage", ".", "config", 1));
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        // #13753 I3: this load restates the host's capabilities too.
        properties.getRuntimeBroker().setChildWorkspacesEnabled(true);
        properties.getRuntimeBroker().setChildSnapshotsEnabled(true);
        // The child's task Turn already ended, so there is no CANCELLING
        // Turn for a cancellation grant: the stop must not need one, nor
        // the mount a new-work grant verifies.
        doThrow(WorkspaceExecutionStore.unavailable()).when(execution).authorizeCancellation(session);
        doThrow(WorkspaceExecutionStore.unavailable()).when(execution).authorize(session);
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        Map<String, Object> stop = Map.of(
                "operationId", "66666666-6666-4666-8666-666666666666",
                "kind", "stop");
        connector.runMessageOperation("tenant-a", SESSION_ID, stop);

        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, times(1)).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(
                loads.getValue(), "toJson"))
                .containsEntry("stopMessages", true)
                .containsEntry("passiveManagedRuntimeRecovery", true)
                .containsEntry("suppressChildAgents", true)
                .containsEntry("childWorkspaces", true)
                .containsEntry("childSnapshots", true)
                .doesNotContainKey("driveRuntimeRecovery");
        verify(execution).authorizeCommittedStop(session);
        verify(execution, never()).authorize(session);
        verify(execution, never()).authorizeCancellation(session);
        verify(client, times(1)).runMessageOperation(attached, stop);

        // Held now: the next stop goes straight to the Session.
        connector.runMessageOperation("tenant-a", SESSION_ID, stop);
        verify(client, times(1)).loadSession(any(LoadHarnessSession.class));
        verify(client, times(2)).runMessageOperation(attached, stop);
    }

    @Test
    void automationCancelLoadsPassivelyUnderCommittedStopAuthority() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = mock(SessionRecord.class);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(session.tenantId()).thenReturn("tenant-a");
        when(session.sessionId()).thenReturn(SESSION_ID);
        when(session.harnessBootId()).thenReturn(BOOT_ID);
        when(session.workspace()).thenReturn(new ContextBinding("tenant-a", "workspace", 1,
                "storage", ".", "config", 1));
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        doThrow(WorkspaceExecutionStore.unavailable()).when(execution).authorize(session);
        doThrow(WorkspaceExecutionStore.unavailable()).when(execution).authorizeCancellation(session);
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        Map<String, Object> cancel = Map.of("kind", "cancel_run",
                "scheduleId", "asch_" + "1".repeat(32), "occurrenceKey", "manual:one",
                "operationId", "66666666-6666-4666-8666-666666666666");
        connector.runAutomationOperation("tenant-a", SESSION_ID, cancel);
        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(loads.getValue(), "toJson"))
                .containsEntry("passiveManagedRuntimeRecovery", true)
                .doesNotContainKeys("stopMessages", "driveRuntimeRecovery", "cancellationTakeover");
        verify(execution).authorizeCommittedStop(session);
        verify(execution, never()).authorize(session);
        verify(execution, never()).authorizeCancellation(session);
        connector.runAutomationOperation("tenant-a", SESSION_ID, cancel);
        verify(client, times(1)).loadSession(any(LoadHarnessSession.class));
        verify(client, times(2)).runAutomationOperation(attached, cancel);
    }

    // D8b: a definition-pinned child Session's message stop loads through
    // the same entry, so the load must carry the pin or the Harness would
    // refuse the Session with hosted_agent_definition_conflict.
    @Test
    void aMessageStopOfAPinnedSessionCarriesTheAgentDefinition() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID,
                "agent_00112233445566778899aabbccddeeff", "2", null, "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "workspace", 1,
                        "storage", ".", "config", 1), "default",
                "hosted-workspace-shell/1",
                "a".repeat(64));
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(
                properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        connector.runMessageOperation("tenant-a", SESSION_ID, Map.of(
                "operationId", "66666666-6666-4666-8666-666666666666",
                "kind", "stop"));

        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, times(1)).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(
                loads.getValue(), "toJson"))
                .containsEntry("agentDefinition", Map.of(
                        "agentId", "agent_00112233445566778899aabbccddeeff",
                        "revision", "2",
                        "digest", "a".repeat(64)))
                .containsEntry("suppressChildAgents", true)
                .containsEntry("stopMessages", true);
    }

    @Test
    void channelOperationsReauthorizeTheWorkspaceLikeEveryNewWorkDispatch() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        SessionRecord session = mock(SessionRecord.class);
        AgentStateStore sessions = mock(AgentStateStore.class);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.verifiedRecoveryEnabled()).thenReturn(true);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        when(session.tenantId()).thenReturn("tenant-a");
        when(session.sessionId()).thenReturn(SESSION_ID);
        when(session.workspace()).thenReturn(new ContextBinding("tenant-a", "workspace", 1,
                "storage", ".", "config", 1));
        when(session.toolProfile()).thenReturn("hosted-workspace-files/1");
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        when(attached.getApprovalMode()).thenReturn("default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        connector.createOrLoad("tenant-a", SESSION_ID, true);
        verify(execution).authorize(session);

        // Even with the attachment cached, a channel operation is new work:
        // it re-runs the Workspace authority like submit and continue do.
        doThrow(WorkspaceExecutionStore.unavailable()).when(execution).authorize(session);
        assertThatThrownBy(() -> connector.runChannelOperation("tenant-a", SESSION_ID,
                Map.of("kind", "submit_input")))
                .hasMessageContaining("Workspace execution authority is unavailable");
        // A delivery's public task cancel (#13746 F3) rides the same route,
        // so the same check refuses it before anything is forwarded.
        assertThatThrownBy(() -> connector.runChannelOperation("tenant-a", SESSION_ID,
                Map.of("kind", "cancel_delivery", "deliveryId", "delivery-1")))
                .hasMessageContaining("Workspace execution authority is unavailable");
        verify(client, never()).runChannelOperation(any(), any());

        doNothing().when(execution).authorize(session);
        connector.runChannelOperation("tenant-a", SESSION_ID, Map.of("kind", "submit_input"));
        verify(client, times(1)).runChannelOperation(any(), any());

        properties.getHarness().setWorkspaceFilesEnabled(false);
        assertThatThrownBy(() -> connector.runChannelOperation("tenant-a", SESSION_ID,
                Map.of("kind", "submit_input")))
                .hasMessage("Hosted Workspace files are disabled");
    }

    @Test
    void channelOperationCreatesANeverAttachedRouteSessionAndRetakesALiveOne() {
        // A channel route's Session is created without input: the Harness
        // holds no journal for it until its first channel operation, so a
        // load answers 404. After a control-plane restart the Harness still
        // holds it, so create and a plain load both answer 409.
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("yolo");
        AgentStateStore sessions = mock(AgentStateStore.class);
        SessionRecord neverAttached = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "workspace", 1, "storage", ".",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "yolo",
                "hosted-workspace-files/1");
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(neverAttached);
        when(client.createSession(any())).thenReturn(attached);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("yolo");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);

        connector.runChannelOperation("tenant-a", SESSION_ID, Map.of("kind", "submit_input"));
        verify(client).createSession(any(CreateHarnessSession.class));
        verify(client, never()).loadSession(any());
        verify(client).runChannelOperation(any(), any());

        // A fresh control plane (no cached attachment) against a Harness
        // that still holds the Session: re-taken passively, not refused.
        QwenHostedHarnessConnector restarted = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(restarted, "client", client);
        DaemonHttpException attachedElsewhere = mock(DaemonHttpException.class);
        when(attachedElsewhere.getStatusCode()).thenReturn(409);
        when(attachedElsewhere.getErrorCode()).thenReturn("hosted_session_already_attached");
        when(client.createSession(any())).thenThrow(attachedElsewhere);
        when(client.loadSession(any())).thenAnswer(invocation -> {
            LoadHarnessSession load = invocation.getArgument(0);
            if (!Boolean.TRUE.equals(ReflectionTestUtils.getField(load,
                    "passiveManagedRuntimeRecovery"))) {
                throw attachedElsewhere;
            }
            return attached;
        });
        restarted.runChannelOperation("tenant-a", SESSION_ID, Map.of("kind", "submit_input"));
        verify(client, times(2)).runChannelOperation(any(), any());
    }

    @ParameterizedTest
    @org.junit.jupiter.params.provider.CsvSource({
            "hosted-workspace-files/1, false", "hosted-workspace-files/1, true",
            "hosted-workspace-shell/1, false", "hosted-workspace-shell/1, true"
    })
    void resolvesActionsThroughAuthorizedColdAndCachedWorkspaceAttachments(String profile, boolean verifiedRecovery) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("yolo", "default");
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1),
                "hosted-workspace-shell/1".equals(profile) ? "default" : "yolo", profile);
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        when(execution.verifiedRecoveryEnabled()).thenReturn(verifiedRecovery);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        assertThat(properties.getHarness().isWorkspaceShellEnabled()).isFalse();
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        String actionId = "tool_approval_" + "a".repeat(32);
        var response = new ObjectMapper().createObjectNode().put("optionId", "allow")
                .put("inputRevision", 7L).put("policyRevision", "hosted-tool-approval/1");

        doThrow(WorkspaceExecutionStore.unavailable()).doNothing()
                .when(execution).authorizeActionResponse(session);
        assertThatThrownBy(() -> connector.resolveAction("tenant-a", SESSION_ID, actionId, response))
                .hasMessageContaining("Workspace execution authority is unavailable");
        verify(client, never()).loadSession(any());
        verify(client, never()).resolveAction(any(), any(), any(), anyLong(), any());

        assertThatThrownBy(() -> connector.resolveAction("tenant-a", SESSION_ID, actionId, response))
                .hasMessageContaining("did not confirm the Session approval mode");
        verify(client, never()).resolveAction(any(), any(), any(), anyLong(), any());

        connector.resolveAction("tenant-a", SESSION_ID, actionId, response);
        verify(client).resolveAction(attached, actionId, "allow", 7L, "hosted-tool-approval/1");
        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client, times(2)).loadSession(loads.capture());
        for (LoadHarnessSession load : loads.getAllValues()) {
            Map<String, Object> wire = ReflectionTestUtils.invokeMethod(load, "toJson");
            assertThat(wire).containsEntry("toolProfile", profile)
                    .containsEntry("passiveManagedRuntimeRecovery", true);
            if (profile.startsWith("hosted-workspace-shell/")) {
                assertThat(wire).containsEntry("suppressChildAgents", true);
            } else {
                assertThat(wire).doesNotContainKey("suppressChildAgents");
            }
            assertThat(wire.get("managedSessionStore").toString())
                    .contains("tenantId=tenant-a", "workspaceId=selected-workspace")
                    .doesNotContain("workspaceId=workspace-a");
        }
        verify(execution, never()).authorize(any());
        verify(execution, times(2)).verifyMountForProbe(session.workspace());
        verify(client, never()).createSession(any());

        connector.resolveAction("tenant-a", SESSION_ID, actionId, response);
        verify(client, times(2)).resolveAction(attached, actionId, "allow", 7L,
                "hosted-tool-approval/1");
        verify(client, times(2)).loadSession(any(LoadHarnessSession.class));
        verify(execution, times(6)).authorizeActionResponse(session);
        verify(execution, times(3)).verifyMountForProbe(session.workspace());

        doThrow(WorkspaceExecutionStore.unavailable()).when(execution).authorizeActionResponse(session);
        assertThatThrownBy(() -> connector.resolveAction("tenant-a", SESSION_ID, actionId, response))
                .hasMessageContaining("Workspace execution authority is unavailable");
        verify(client, times(2)).resolveAction(any(), any(), any(), anyLong(), any());
        verify(client, times(2)).loadSession(any(LoadHarnessSession.class));
    }

    @Test
    void resolvesQuestionsThroughTheAuthorizedColdWorkspaceAttachment() throws Exception {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.loadSession(any(LoadHarnessSession.class))).thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("yolo");
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "yolo", "hosted-workspace-files/1");
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("yolo");
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        String actionId = "tool_approval_" + "b".repeat(32);
        var response = new ObjectMapper().readTree("""
                {"answers":[{"questionId":"q1","optionIds":["q1o2"],"text":"Custom 中😀"}],
                 "inputRevision":7,"policyRevision":"hosted-user-question/1"}
                """);
        connector.resolveAction("tenant-a", SESSION_ID, actionId, response);
        verify(client).resolveQuestion(attached, actionId,
                List.of(Map.of("questionId", "q1", "optionIds", List.of("q1o2"), "text", "Custom 中😀")),
                7L, "hosted-user-question/1");
        verify(client, never()).resolveAction(any(), any(), any(), anyLong(), any());
        verify(client).loadSession(any(LoadHarnessSession.class));
        verify(execution, times(2)).authorizeActionResponse(session);
        verify(execution).verifyMountForProbe(session.workspace());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void takeoverSnapshotIsReportedUntilRecoveryAdmission(boolean cancel) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef session = mock(HarnessSessionRef.class);
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.getCheckpointId()).thenReturn("takeover-checkpoint");
        when(recovery.getActivationId()).thenReturn("takeover-activation");
        var expectedRecovery = new com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery(
                null, "takeover-checkpoint", "takeover-activation", List.of(), false, false, false);
        PromptReceipt receipt = mock(PromptReceipt.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(session);
        when(session.getHarnessBootId()).thenReturn(BOOT_ID);
        when(session.getRuntimeRecovery()).thenReturn(recovery);
        QwenHostedHarnessConnector connector = connector(client);

        assertThat(connector.recoverManagedRuntime("tenant-a", SESSION_ID,
                false).runtimeRecovery()).isEqualTo(expectedRecovery);
        assertThat(connector.recoverManagedRuntime("tenant-a", SESSION_ID,
                false).runtimeRecovery()).isEqualTo(expectedRecovery);
        if (cancel) {
            when(client.cancelManagedRuntime(any())).thenReturn(receipt);
            connector.cancelManagedRuntime("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID,
                    "other-checkpoint", "takeover-activation");
            assertThat(connector.recoverManagedRuntime("tenant-a", SESSION_ID,
                    false).runtimeRecovery()).isEqualTo(expectedRecovery);
            connector.cancelManagedRuntime("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID,
                    "takeover-checkpoint", "other-activation");
            assertThat(connector.recoverManagedRuntime("tenant-a", SESSION_ID,
                    false).runtimeRecovery()).isEqualTo(expectedRecovery);
            connector.cancelManagedRuntime("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID,
                    "takeover-checkpoint", "takeover-activation");
        } else {
            when(client.continueManagedRuntime(any(), any(), any(), any())).thenReturn(receipt);
            connector.continueManagedRuntime("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID,
                    "takeover-checkpoint", "takeover-activation");
        }
        assertThat(connector.recoverManagedRuntime("tenant-a", SESSION_ID,
                false).runtimeRecovery()).isNull();
        verify(client).loadSession(any(LoadHarnessSession.class));
    }

    @Test
    void cancellationRecoveryLoadsPassivelyWithoutDriving() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef session = mock(HarnessSessionRef.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(session);
        when(session.getHarnessBootId()).thenReturn(BOOT_ID);
        QwenHostedHarnessConnector connector = connector(client);

        connector.recoverManagedRuntime("tenant-a", SESSION_ID, true);

        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(loads.capture());
        assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(loads.getValue(), "toJson"))
                .containsEntry("passiveManagedRuntimeRecovery", true)
                .doesNotContainKey("driveRuntimeRecovery");
    }

    @ParameterizedTest
    @ValueSource(strings = {"prepare", "prepared-archive", "inspect", "preview", "candidates", "snapshot", "archive"})
    void selfServiceGenerationMismatchAdoptsWithoutRedispatchOrRuntimeReplacement(String method) {
        HostedHarnessClient oldClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(oldClient.capabilities()).thenReturn(capabilities);
        HarnessSessionRef ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(oldClient.loadSession(any(LoadHarnessSession.class))).thenReturn(ref);
        QwenHostedHarnessConnector connector = connector(oldClient);
        connector.createOrLoad("tenant-a", SESSION_ID, true);
        clearInvocations(oldClient);
        HostedHarnessGenerationException mismatch = mock(HostedHarnessGenerationException.class);
        when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
        java.io.InputStream source = java.io.InputStream.nullInputStream();
        Runnable operation;
        switch (method) {
            case "prepare" -> {
                doThrow(mismatch).when(oldClient).prepareManagedPackage(any(), any());
                operation = () -> connector.preparePackage(Map.of(), source);
            }
            case "prepared-archive" -> {
                when(oldClient.prepareManagedPackage(any(), any())).thenReturn(Map.of("preparationId", SESSION_ID));
                doThrow(mismatch).when(oldClient).managedPackageArchive(any(), any());
                operation = () -> connector.preparePackage(Map.of(), source);
            }
            case "inspect" -> {
                doThrow(mismatch).when(oldClient).inspectManagedPackage(any(), any());
                operation = () -> connector.inspectPackage(Map.of(), source);
            }
            case "preview" -> {
                doThrow(mismatch).when(oldClient).previewManagedPackage(any(), any());
                operation = () -> connector.previewPackage(Map.of(), source);
            }
            case "candidates" -> {
                doThrow(mismatch).when(oldClient).runtimeSkillCandidates(any());
                operation = () -> connector.runtimeSkillCandidates("tenant-a", SESSION_ID);
            }
            case "snapshot" -> {
                doThrow(mismatch).when(oldClient).runtimeSkillSnapshot(any(), any());
                operation = () -> connector.runtimeSkillSnapshot("tenant-a", SESSION_ID, Map.of());
            }
            case "archive" -> {
                doThrow(mismatch).when(oldClient).runtimeSkillArchive(any(), any(), any(), any(), any(), anyLong());
                operation = () -> connector.runtimeSkillArchive("tenant-a", SESSION_ID,
                        Map.of("operationId", SESSION_ID, "preparationId", SESSION_ID, "offset", 0L,
                                "owner", Map.of("bindingId", "binding", "generation", "1")));
            }
            default -> throw new AssertionError(method);
        }
        assertThatThrownBy(operation::run).isSameAs(mismatch);
        verify(oldClient).close();
        assertThat(ReflectionTestUtils.getField(connector, "client")).isNull();
        assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector, "attachments")).isEmpty();
        verify(oldClient, never()).loadSession(any());
        verify(oldClient, never()).createSession(any());
    }

    @Test
    void preparedPackageReleasesOnceWhenArchiveCloseFailsAndCloseRepeats() throws Exception {
        HostedHarnessClient client = harnessClient();
        QwenHostedHarnessConnector connector = connector(client);
        Map<String, Object> metadata = Map.of("tenantId", "tenant", "workspaceId", "workspace",
                "actorKey", "actor", "input", Map.of());
        when(client.prepareManagedPackage(any(), any())).thenReturn(Map.of("preparationId", SESSION_ID));
        java.io.InputStream archive = mock(java.io.InputStream.class);
        java.io.IOException failure = new java.io.IOException("close failed");
        doThrow(failure).when(archive).close();
        when(client.managedPackageArchive(any(), any())).thenReturn(archive);
        when(client.releaseManagedPackageAsync(any(), any())).thenReturn(CompletableFuture.completedFuture(null));
        HarnessConnector.PreparedPackage prepared = connector.preparePackage(metadata,
                java.io.InputStream.nullInputStream());

        assertThatThrownBy(prepared::close).isSameAs(failure);
        prepared.close();

        verify(client).managedPackageArchive(SESSION_ID,
                Map.of("tenantId", "tenant", "workspaceId", "workspace", "actorKey", "actor"));
        verify(client).releaseManagedPackageAsync(SESSION_ID,
                Map.of("tenantId", "tenant", "workspaceId", "workspace", "actorKey", "actor"));
    }

    @Test
    @Timeout(25)
    void preparedPackageSendsDeleteAfterClosingAnIncompleteHttpArchive() throws Exception {
        ManagedAgentProperties properties = properties();
        String digest = properties.getHarness().getCapabilityDigest();
        String packages = "/internal/hosted-harness/v1/managed-packages";
        String preparation = packages + "/" + SESSION_ID;
        var archiveQuery = new AtomicReference<String>();
        var releaseRequest = new AtomicReference<List<String>>();
        var released = new CountDownLatch(1);
        var allowReleaseResponse = new CountDownLatch(1);
        var releasedWhileArchiveOpen = new CompletableFuture<Boolean>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/capabilities", exchange -> sendPackageJson(exchange, 200, """
                {"v":1,"mode":"http-bridge","features":["hosted_harness_private_v1",
                "managed_session_journal_delta_v1"],"transports":["rest"],"hostedHarness":{
                "protocolVersions":{"current":1,"supported":[1]},"bootId":"%s",
                "capabilityDigest":"%s","features":["managed-package-preparation/1"]}}
                """.formatted(BOOT_ID, digest)));
        server.createContext(packages + "/prepare", exchange -> sendPackageJson(exchange, 201, """
                {"preparationId":"%s","packageDigest":"%s","byteLength":7}
                """.formatted(SESSION_ID, "b".repeat(64))));
        server.createContext(preparation + "/archive", exchange -> {
            try (exchange) {
                archiveQuery.set(exchange.getRequestURI().getRawQuery());
                exchange.getResponseHeaders().set(BOOT_ID_HEADER, BOOT_ID);
                exchange.sendResponseHeaders(200, 7);
                exchange.getResponseBody().write('a');
                exchange.getResponseBody().flush();
                // Keep the GET incomplete until the DELETE arrives on another exchange.
                releasedWhileArchiveOpen.complete(released.await(15, TimeUnit.SECONDS));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        });
        server.createContext(preparation, exchange -> {
            try (exchange) {
                releaseRequest.set(List.of(exchange.getRequestMethod(), exchange.getRequestURI().getRawPath(),
                        exchange.getRequestURI().getRawQuery(), exchange.getRequestHeaders().getFirst(BOOT_ID_HEADER)));
                released.countDown();
                if (allowReleaseResponse.await(8, TimeUnit.SECONDS)) {
                    exchange.getResponseHeaders().set(BOOT_ID_HEADER, BOOT_ID);
                    exchange.sendResponseHeaders(204, -1);
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        });
        properties.getHarness().setBaseUrl("http://127.0.0.1:" + server.getAddress().getPort());
        properties.getHarness().setHeartbeatInterval(Duration.ZERO);
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            server.setExecutor(executor);
            server.start();
            try (var connector = new QwenHostedHarnessConnector(properties, sessions(),
                    mock(JdbcWorkspaceExecutionStore.class))) {
                try (var prepared = connector.preparePackage(Map.of("tenantId", "tenant",
                        "workspaceId", "workspace", "actorKey", "actor", "input", Map.of()),
                        java.io.InputStream.nullInputStream())) {
                    assertThat(prepared.archive().read()).isEqualTo((int) 'a');
                    assertThat(releaseRequest.get()).isNull();
                    var close = executor.submit(() -> {
                        prepared.close();
                        return null;
                    });
                    assertThat(released.await(5, TimeUnit.SECONDS)).isTrue();
                    close.get(2, TimeUnit.SECONDS);
                    allowReleaseResponse.countDown();
                }
                assertThat(archiveQuery.get()).startsWith("scope=");
                assertThat(releaseRequest.get()).containsExactly("DELETE", preparation, archiveQuery.get(), BOOT_ID);
                assertThat(releasedWhileArchiveOpen.get(5, TimeUnit.SECONDS)).isTrue();
            } finally {
                allowReleaseResponse.countDown();
                released.countDown();
                server.stop(0);
            }
        }
    }

    private static void sendPackageJson(HttpExchange exchange, int status, String json) throws java.io.IOException {
        try (exchange) {
            exchange.getRequestBody().readAllBytes();
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.getResponseHeaders().set(BOOT_ID_HEADER, BOOT_ID);
            byte[] body = json.getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(status, body.length);
            exchange.getResponseBody().write(body);
        }
    }

    @Test
    void preparePackageReleasesWhenArchiveOpenFails() {
        HostedHarnessClient client = harnessClient();
        QwenHostedHarnessConnector connector = connector(client);
        when(client.prepareManagedPackage(any(), any())).thenReturn(Map.of("preparationId", SESSION_ID));
        IllegalStateException failure = new IllegalStateException("archive failed");
        doThrow(failure).when(client).managedPackageArchive(any(), any());
        when(client.releaseManagedPackageAsync(any(), any())).thenReturn(CompletableFuture.completedFuture(null));

        assertThatThrownBy(() -> connector.preparePackage(Map.of("input", Map.of()),
                java.io.InputStream.nullInputStream())).isSameAs(failure);

        verify(client).releaseManagedPackageAsync(SESSION_ID, Map.of());
    }

    // G3: a generation change adopts instead of pinning the Session. The
    // discovering call closes the pinned client and drops every cached
    // attachment, so the next call re-attaches on the rebuilt client.
    @Test
    void generationMismatchClosesClientAndAdoptsOnNextCall() {
        HostedHarnessClient oldClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities oldCapabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef staleRef = mock(HarnessSessionRef.class);
        when(oldCapabilities.getBootId()).thenReturn(BOOT_ID);
        when(oldClient.capabilities()).thenReturn(oldCapabilities);
        when(oldClient.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(staleRef);
        when(staleRef.getHarnessBootId()).thenReturn(BOOT_ID);
        QwenHostedHarnessConnector connector = connector(oldClient);
        connector.createOrLoad("tenant-a", SESSION_ID, true);

        HostedHarnessGenerationException mismatch =
                mock(HostedHarnessGenerationException.class);
        when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
        doThrow(mismatch).when(oldClient).submitTurn(any());
        assertThatThrownBy(() -> connector.submit("tenant-a", SESSION_ID,
                SUBMIT_PROMPT_ID, SUBMIT_CONTENT, SUBMIT_DIGEST))
                .isSameAs(mismatch);
        verify(oldClient).close();
        // The adoption is witnessed, not just its side effects: the
        // pinned client is actually nulled for the next build.
        assertThat(ReflectionTestUtils.getField(connector, "client"))
                .isNull();

        // The rebuilt client (injected in place of a real renegotiation)
        // finds no cached attachment and re-loads before serving new work.
        HostedHarnessClient newClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities newCapabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef freshRef = mock(HarnessSessionRef.class);
        PromptReceipt receipt = mock(PromptReceipt.class);
        when(newCapabilities.getBootId()).thenReturn(NEW_BOOT_ID);
        when(newClient.capabilities()).thenReturn(newCapabilities);
        when(newClient.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(freshRef);
        when(newClient.submitTurn(any())).thenReturn(receipt);
        when(freshRef.getHarnessBootId()).thenReturn(NEW_BOOT_ID);
        ReflectionTestUtils.setField(connector, "client", newClient);

        connector.submit("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID,
                SUBMIT_CONTENT, SUBMIT_DIGEST);
        verify(newClient).loadSession(any(LoadHarnessSession.class));
        verify(newClient).submitTurn(any());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void lifecycleGenerationMismatchAdoptsWithoutRedispatchingTheDiscoveringCall(boolean settle) {
        HostedHarnessClient oldClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities oldCapabilities = mock(HostedHarnessCapabilities.class);
        HarnessSessionRef staleRef = mock(HarnessSessionRef.class);
        when(oldCapabilities.getBootId()).thenReturn(BOOT_ID);
        when(oldClient.capabilities()).thenReturn(oldCapabilities);
        when(oldClient.loadSession(any(LoadHarnessSession.class))).thenReturn(staleRef);
        when(staleRef.getHarnessBootId()).thenReturn(BOOT_ID);
        when(staleRef.getApprovalMode()).thenReturn("default");
        AgentStateStore sessions = mock(AgentStateStore.class);
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "yolo", "hosted-workspace-files/1");
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(
                properties, sessions, mock(JdbcWorkspaceExecutionStore.class), actions);
        ReflectionTestUtils.setField(connector, "client", oldClient);
        connector.createOrLoad("tenant-a", SESSION_ID, true);
        OperationRecord operation = mock(OperationRecord.class);
        when(operation.tenantId()).thenReturn("tenant-a");
        when(operation.sessionId()).thenReturn(SESSION_ID);
        when(operation.operationId()).thenReturn("close-original");
        when(operation.claimGeneration()).thenReturn(7L);
        when(operation.kind()).thenReturn(OperationKind.CLOSE);
        Map<String, Object> authority = Map.of("operationId", "close-original", "claimGeneration", 7L);
        HostedHarnessGenerationException mismatch = mock(HostedHarnessGenerationException.class);
        when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
        if (settle) {
            when(oldClient.settleLifecycle(any(), any())).thenThrow(mismatch);
        } else {
            doThrow(mismatch).when(oldClient).detachLifecycle(staleRef, authority);
        }

        assertThatThrownBy(() -> {
            if (settle) {
                connector.settleLifecycle(operation);
            } else {
                connector.detachLifecycle(operation);
            }
        }).isSameAs(mismatch);
        verify(oldClient).close();
        assertThat(ReflectionTestUtils.getField(connector, "client")).isNull();
        if (settle) {
            verify(oldClient).settleLifecycle(any(), any());
        } else {
            verify(oldClient).detachLifecycle(staleRef, authority);
        }

        HostedHarnessClient newClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities newCapabilities = mock(HostedHarnessCapabilities.class);
        when(newCapabilities.getBootId()).thenReturn(NEW_BOOT_ID);
        when(newClient.capabilities()).thenReturn(newCapabilities);
        ReflectionTestUtils.setField(connector, "client", newClient);
        if (settle) {
            HarnessSessionRef freshRef = mock(HarnessSessionRef.class);
            when(freshRef.getHarnessBootId()).thenReturn(NEW_BOOT_ID);
            when(newClient.loadSession(any(LoadHarnessSession.class))).thenReturn(freshRef);
            Map<String, Object> request = Map.of("sessionKey", Map.of("tenantId", "tenant-a",
                    "workspaceId", "selected-workspace", "sessionId", SESSION_ID),
                    "kind", "close", "authority", authority);
            when(newClient.settleLifecycle(freshRef, request)).thenReturn(Map.of("marker", "ok"));

            assertThat(connector.settleLifecycle(operation).path("marker").asText()).isEqualTo("ok");
            ArgumentCaptor<LoadHarnessSession> load = ArgumentCaptor.forClass(LoadHarnessSession.class);
            verify(newClient).loadSession(load.capture());
            @SuppressWarnings("unchecked")
            Map<String, Object> loadJson = ReflectionTestUtils.invokeMethod(load.getValue(), "toJson");
            assertThat(loadJson).containsEntry("lifecycleAuthority", authority)
                    .doesNotContainKeys("passiveManagedRuntimeRecovery", "driveRuntimeRecovery", "cancellationTakeover");
            verify(newClient).settleLifecycle(freshRef, request);
        } else {
            connector.detachLifecycle(operation);
            verify(newClient).detachLifecycle(SESSION_ID, authority);
            verify(newClient, never()).loadSession(any());
            verify(newClient, never()).settleLifecycle(any(), any());
        }
        verify(newClient, never()).createSession(any());
    }

    // R1-9: the child-operation mutator adopts a generation change like
    // every sibling mutator — a boot mismatch closes the stale client and
    // drops the cached attachment instead of pinning the Session to a
    // dead boot.
    @Test
    void runChildOperationAdoptsAGenerationMismatch() {
        HostedHarnessClient oldClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities oldCapabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef staleRef = mock(HarnessSessionRef.class);
        when(oldCapabilities.getBootId()).thenReturn(BOOT_ID);
        when(oldClient.capabilities()).thenReturn(oldCapabilities);
        when(oldClient.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(staleRef);
        when(staleRef.getHarnessBootId()).thenReturn(BOOT_ID);
        QwenHostedHarnessConnector connector = connector(oldClient);
        connector.createOrLoad("tenant-a", SESSION_ID, true);

        HostedHarnessGenerationException mismatch =
                mock(HostedHarnessGenerationException.class);
        when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
        doThrow(mismatch).when(oldClient).runChildOperation(any(), any());
        assertThatThrownBy(() -> connector.runChildOperation("tenant-a",
                SESSION_ID, Map.of("kind", "attach", "childRunId", "run-1")))
                .isSameAs(mismatch);
        verify(oldClient).close();
        assertThat(ReflectionTestUtils.getField(connector, "client"))
                .isNull();
    }

    // An approval-mode check that throws instead of answering (a store
    // failure, or the interrupt an abandoned cancel send receives) confirms
    // nothing: the ref the cold attach already cached is evicted, so the
    // next verb re-loads and re-verifies it instead of taking it unchecked.
    // The control plane records `default` and the Harness ref says `yolo`.
    @Test
    void anUnansweredApprovalModeCheckEvictsTheRefItMinted() {
        DataAccessResourceFailureException unanswered =
                new DataAccessResourceFailureException("interrupted");
        Map<String, Object> cancel = Map.of("kind", "cancel",
                "childRunId", "run-1");

        HostedHarnessClient client = mock(HostedHarnessClient.class);
        QwenHostedHarnessConnector connector =
                approvalModeFixture(client, failingOnce(unanswered));
        assertThatThrownBy(() -> connector.runChildOperation("tenant-a",
                SESSION_ID, cancel)).isSameAs(unanswered);
        assertThatThrownBy(() -> connector.runChildOperation("tenant-a",
                SESSION_ID, cancel))
                .hasMessageContaining("did not confirm the Session approval mode");
        verify(client, times(2)).loadSession(any());
        verify(client, never()).runChildOperation(any(), any());

        // The recovery route caches its cold load the same way.
        HostedHarnessClient recovering = mock(HostedHarnessClient.class);
        QwenHostedHarnessConnector recovery =
                approvalModeFixture(recovering, failingOnce(unanswered));
        assertThatThrownBy(() -> recovery.recoverManagedRuntime("tenant-a",
                SESSION_ID, false)).isSameAs(unanswered);
        assertThatThrownBy(() -> recovery.runChildOperation("tenant-a",
                SESSION_ID, cancel))
                .hasMessageContaining("did not confirm the Session approval mode");
        verify(recovering, times(2)).loadSession(any());
        verify(recovering, never()).runChildOperation(any(), any());
    }

    // Only the ref the failing call minted is evicted: one verified when
    // it was attached stays cached when a later check throws, so a store
    // blip costs no cold re-load. The ref and the record agree (`yolo`).
    @Test
    void anUnansweredApprovalModeCheckKeepsARefVerifiedEarlier() {
        DataAccessResourceFailureException unanswered =
                new DataAccessResourceFailureException("interrupted");
        Map<String, Object> cancel = Map.of("kind", "cancel",
                "childRunId", "run-1");

        HostedHarnessClient client = mock(HostedHarnessClient.class);
        QwenHostedHarnessConnector connector =
                approvalModeFixture(client, failingSecond(unanswered));
        connector.createOrLoad("tenant-a", SESSION_ID, true);
        assertThatThrownBy(() -> connector.createOrLoad("tenant-a",
                SESSION_ID, true)).isSameAs(unanswered);
        connector.runChildOperation("tenant-a", SESSION_ID, cancel);
        verify(client, times(1)).loadSession(any());
        verify(client).runChildOperation(any(), any());

        HostedHarnessClient recovering = mock(HostedHarnessClient.class);
        QwenHostedHarnessConnector recovery =
                approvalModeFixture(recovering, failingSecond(unanswered));
        recovery.recoverManagedRuntime("tenant-a", SESSION_ID, false);
        assertThatThrownBy(() -> recovery.recoverManagedRuntime("tenant-a",
                SESSION_ID, false)).isSameAs(unanswered);
        recovery.runChildOperation("tenant-a", SESSION_ID, cancel);
        verify(recovering, times(1)).loadSession(any());
        verify(recovering).runChildOperation(any(), any());
    }

    // The record says `default`; the check throws on the minting call.
    private static JdbcManagedActionStore failingOnce(RuntimeException unanswered) {
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID))
                .thenThrow(unanswered).thenReturn("default");
        return actions;
    }

    // The record says `yolo`; the check answers, then throws once.
    private static JdbcManagedActionStore failingSecond(
            RuntimeException unanswered) {
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("yolo")
                .thenThrow(unanswered).thenReturn("yolo");
        return actions;
    }

    private QwenHostedHarnessConnector approvalModeFixture(
            HostedHarnessClient client, JdbcManagedActionStore actions) {
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("yolo");
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "selected-workspace", 1, "storage", "child",
                        WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1), "yolo", "hosted-workspace-files/1");
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        JdbcWorkspaceExecutionStore execution = mock(JdbcWorkspaceExecutionStore.class);
        ManagedAgentProperties properties = properties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(
                properties, sessions, execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);
        return connector;
    }

    // R4-13: each call site must fetch the client AFTER resolving the
    // attachment — the resolution runs a create/load round trip during
    // which an adoption can close and rebuild the client; a receiver
    // captured before that window throws on the closed instance. The
    // fixture starts the connector on a dead client whose load, run while
    // the attachment resolves, flips the field to the rebuilt one: a
    // pre-fetched receiver lands on dead, the fixed order re-fetches alive.
    private Object[] refetchFixture() {
        HostedHarnessClient dead = mock(HostedHarnessClient.class);
        HostedHarnessClient alive = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities deadCapabilities =
                mock(HostedHarnessCapabilities.class);
        HostedHarnessCapabilities aliveCapabilities =
                mock(HostedHarnessCapabilities.class);
        when(deadCapabilities.getBootId()).thenReturn(BOOT_ID);
        when(aliveCapabilities.getBootId()).thenReturn(BOOT_ID);
        when(dead.capabilities()).thenReturn(deadCapabilities);
        when(alive.capabilities()).thenReturn(aliveCapabilities);
        QwenHostedHarnessConnector connector = connector(dead);
        HarnessSessionRef ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(dead.loadSession(any(LoadHarnessSession.class)))
                .thenAnswer(invocation -> {
                    ReflectionTestUtils.setField(connector, "client", alive);
                    return ref;
                });
        return new Object[] {connector, dead, alive, ref};
    }

    @Test
    void continueManagedRuntimeRefetchesTheClientAfterResolvingAttachment() {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector =
                (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient dead = (HostedHarnessClient) fixture[1];
        HostedHarnessClient alive = (HostedHarnessClient) fixture[2];
        doThrow(new IllegalStateException("HostedHarnessClient is closed"))
                .when(dead).continueManagedRuntime(any(), any(), any(),
                        any());
        when(alive.continueManagedRuntime(any(), any(), any(), any()))
                .thenReturn(mock(PromptReceipt.class));

        connector.continueManagedRuntime("tenant-a", SESSION_ID,
                SUBMIT_PROMPT_ID, "checkpoint", "activation");

        verify(alive).continueManagedRuntime(any(), any(), any(), any());
    }

    @Test
    void cancelManagedRuntimeRefetchesTheClientAfterResolvingAttachment() {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector =
                (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient dead = (HostedHarnessClient) fixture[1];
        HostedHarnessClient alive = (HostedHarnessClient) fixture[2];
        doThrow(new IllegalStateException("HostedHarnessClient is closed"))
                .when(dead).cancelManagedRuntime(any());
        when(alive.cancelManagedRuntime(any()))
                .thenReturn(mock(PromptReceipt.class));

        connector.cancelManagedRuntime("tenant-a", SESSION_ID,
                SUBMIT_PROMPT_ID, "checkpoint", "activation");

        verify(alive).cancelManagedRuntime(any());
    }

    @Test
    void streamRefetchesTheClientAfterResolvingAttachment() {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector =
                (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient dead = (HostedHarnessClient) fixture[1];
        HostedHarnessClient alive = (HostedHarnessClient) fixture[2];
        doThrow(new IllegalStateException("HostedHarnessClient is closed"))
                .when(dead).streamEvents(any());
        when(alive.streamEvents(any()))
                .thenReturn(mock(HarnessEventStream.class));

        connector.stream("tenant-a", SESSION_ID, 0L, "epoch");

        verify(alive).streamEvents(any());
    }

    @ParameterizedTest
    @CsvSource({"false,true,false,true", "true,true,false,false", "false,false,false,false", "false,true,true,false"})
    void streamRecoveryStatusUsesTheSameInactiveAttachment(boolean active,
            boolean blocked, boolean pendingTranscript, boolean expected) {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector = (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient client = (HostedHarnessClient) fixture[2];
        when(client.streamEvents(any())).thenReturn(mock(HarnessEventStream.class));
        var status = mock(com.alibaba.qwen.code.daemon.HarnessSessionStatus.class);
        when(status.hasActivePrompt()).thenReturn(active);
        when(status.getRaw()).thenReturn(Map.of("recoveryBlocked", blocked));
        when(client.getStatus(any())).thenReturn(status);
        var page = mock(com.alibaba.qwen.code.daemon.HarnessTranscriptPage.class);
        when(page.getEvents()).thenReturn(pendingTranscript
                ? List.<Object>of(Map.of("type", "turn_complete")) : List.of());
        when(client.getTranscript(any())).thenReturn(page);
        try (var stream = connector.stream("tenant-a", SESSION_ID, 0L, "epoch")) {
            assertThat(stream.recoveryBlocked(42L)).isEqualTo(expected);
        }
        verify(client).getStatus((HarnessSessionRef) fixture[3]);
        if (!active && blocked) {
            var query = org.mockito.ArgumentCaptor.forClass(com.alibaba.qwen.code.daemon.GetHarnessTranscript.class);
            verify(client).getTranscript(query.capture());
            assertThat(ReflectionTestUtils.getField(query.getValue(), "session")).isSameAs(fixture[3]);
            assertThat(ReflectionTestUtils.getField(query.getValue(), "cursor")).isEqualTo("42");
            assertThat(ReflectionTestUtils.getField(query.getValue(), "limit")).isEqualTo(1);
        } else {
            verify(client, never()).getTranscript(any());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"cold", "attachment-generation", "client-generation"})
    void readOnlyObservationNeverLoadsAMissingOrChangedAttachment(String mode) {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector = (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient original = (HostedHarnessClient) fixture[1];
        HostedHarnessClient client = (HostedHarnessClient) fixture[2];
        if (!"cold".equals(mode)) {
            connector.createOrLoad("tenant-a", SESSION_ID, true);
            clearInvocations(original, client);
        }
        if ("client-generation".equals(mode)) {
            when(client.capabilities().getBootId()).thenReturn(NEW_BOOT_ID);
        }
        String boot = "attachment-generation".equals(mode) ? NEW_BOOT_ID : BOOT_ID;
        assertThatThrownBy(() -> connector.observeStream("tenant-a", SESSION_ID, boot, 42, "epoch"))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("unavailable");
        for (HostedHarnessClient candidate : List.of(original, client)) {
            verify(candidate, never()).loadSession(any());
            verify(candidate, never()).createSession(any());
            verify(candidate, never()).streamEvents(any());
        }
    }

    @Test
    void aPushFollowsTheAdmittingAttachmentAndNeverLoadsOne() {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector = (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient original = (HostedHarnessClient) fixture[1];
        HostedHarnessClient client = (HostedHarnessClient) fixture[2];
        HarnessSessionRef ref = (HarnessSessionRef) fixture[3];
        assertThatThrownBy(() -> connector.pushEvents("tenant-a", SESSION_ID, "turn", SUBMIT_PROMPT_ID, "epoch", 42))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("unavailable");
        for (HostedHarnessClient candidate : List.of(original, client)) {
            verify(candidate, never()).loadSession(any());
            verify(candidate, never()).pushEvents(any(), any(), any(), any(), anyLong());
        }

        connector.createOrLoad("tenant-a", SESSION_ID, true);
        clearInvocations(original, client);
        connector.pushEvents("tenant-a", SESSION_ID, "turn", SUBMIT_PROMPT_ID, "epoch", 42);

        verify(client).pushEvents(ref, "turn", SUBMIT_PROMPT_ID, "epoch", 42);
        verify(client, never()).loadSession(any());
        verifyNoInteractions(original);
    }

    @Test
    void readOnlyObservationKeepsItsOriginalClientAndAttachment() {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector = (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient original = (HostedHarnessClient) fixture[1];
        HostedHarnessClient client = (HostedHarnessClient) fixture[2];
        HarnessSessionRef ref = (HarnessSessionRef) fixture[3];
        connector.createOrLoad("tenant-a", SESSION_ID, true);
        clearInvocations(original, client);
        HarnessEventStream events = mock(HarnessEventStream.class);
        when(events.getEventEpoch()).thenReturn("epoch");
        when(client.streamEvents(any())).thenReturn(events);
        var status = mock(com.alibaba.qwen.code.daemon.HarnessSessionStatus.class);
        when(status.getRaw()).thenReturn(Map.of("recoveryBlocked", true));
        when(client.getStatus(ref)).thenReturn(status);
        var page = mock(com.alibaba.qwen.code.daemon.HarnessTranscriptPage.class);
        when(page.getEvents()).thenReturn(List.of());
        when(client.getTranscript(any())).thenReturn(page);
        try (var stream = connector.observeStream("tenant-a", SESSION_ID, BOOT_ID, 42, "epoch")) {
            ReflectionTestUtils.setField(connector, "client", original);
            assertThat(stream.recoveryBlocked(42)).isTrue();
        }
        var request = ArgumentCaptor.forClass(com.alibaba.qwen.code.daemon.StreamHarnessEvents.class);
        verify(client).streamEvents(request.capture());
        assertThat(ReflectionTestUtils.getField(request.getValue(), "session")).isSameAs(ref);
        assertThat(ReflectionTestUtils.getField(request.getValue(), "eventEpoch")).isEqualTo("epoch");
        assertThat(ReflectionTestUtils.getField(request.getValue(), "lastEventId")).isEqualTo(42L);
        verify(client).getStatus(ref);
        verify(events).close();
        verifyNoInteractions(original);
        verify(client, never()).loadSession(any());
        verify(client, never()).createSession(any());
    }

    @Test
    void resolveActionRefetchesTheClientAfterResolvingAttachment()
            throws Exception {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector =
                (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient dead = (HostedHarnessClient) fixture[1];
        HostedHarnessClient alive = (HostedHarnessClient) fixture[2];
        HarnessSessionRef ref = (HarnessSessionRef) fixture[3];
        doThrow(new IllegalStateException("HostedHarnessClient is closed"))
                .when(dead).resolveAction(any(), any(), any(), anyLong(),
                        any());

        connector.resolveAction("tenant-a", SESSION_ID, "action-1",
                new ObjectMapper().readTree("{\"optionId\":\"o\","
                        + "\"inputRevision\":1,\"policyRevision\":\"p\"}"));

        var load = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(dead).loadSession(load.capture());
        Map<String, Object> request = ReflectionTestUtils.invokeMethod(load.getValue(), "toJson");
        assertThat(request).containsEntry("passiveManagedRuntimeRecovery", true);
        verify(alive).resolveAction(ref, "action-1", "o", 1L, "p");
    }

    @Test
    void cancelRefetchesTheClientAfterResolvingAttachment() {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector =
                (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient dead = (HostedHarnessClient) fixture[1];
        HostedHarnessClient alive = (HostedHarnessClient) fixture[2];
        doThrow(new IllegalStateException("HostedHarnessClient is closed"))
                .when(dead).cancelTurn(any());

        connector.cancel("tenant-a", SESSION_ID);

        verify(alive).cancelTurn(any());
    }

    @Test
    void originalCancellationRefetchesTheClientAfterResolvingAttachment() {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector = (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient dead = (HostedHarnessClient) fixture[1];
        HostedHarnessClient alive = (HostedHarnessClient) fixture[2];
        when(dead.capabilities().getFeatures()).thenReturn(List.of("targeted-cancel/1"));
        when(alive.capabilities().getFeatures()).thenReturn(List.of("targeted-cancel/1"));
        doThrow(new IllegalStateException("HostedHarnessClient is closed"))
                .when(dead).cancelTurn(any(), any());
        connector.cancelOriginalTurn("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID);
        verify(alive).cancelTurn(any(), any());
        verify(alive, never()).cancelTurn(any());
    }

    @Test
    void renameRefetchesTheClientAfterResolvingAttachment() {
        Object[] fixture = refetchFixture();
        QwenHostedHarnessConnector connector =
                (QwenHostedHarnessConnector) fixture[0];
        HostedHarnessClient dead = (HostedHarnessClient) fixture[1];
        HostedHarnessClient alive = (HostedHarnessClient) fixture[2];
        doThrow(new IllegalStateException("HostedHarnessClient is closed"))
                .when(dead).updateSessionTitle(any(), any());

        connector.rename("tenant-a", SESSION_ID, "a new title");

        verify(alive).updateSessionTitle(any(), any());
    }

    // A stale cached ref used against an already-adopted client drops only
    // the entries minted under another boot: nothing to rebuild, and the
    // Sessions the live client still heartbeats keep working.
    @Test
    void staleRefAgainstAdoptedClientDropsOnlyStaleEntries() {
        String secondSessionId = "88888888-8888-4888-8888-888888888888";
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(
                new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                        "ACTIVE", null, null, 0, 0, 1, 1, null, 1));
        when(sessions.requireSession("tenant-a", secondSessionId))
                .thenReturn(new SessionRecord("tenant-a", secondSessionId,
                        "qwen-code", null, "ACTIVE", null, null, 0, 0, 1, 1,
                        null, 1));
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef fresh = mock(HarnessSessionRef.class);
        HarnessSessionRef stale = mock(HarnessSessionRef.class);
        when(capabilities.getBootId()).thenReturn(NEW_BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(fresh.getHarnessBootId()).thenReturn(NEW_BOOT_ID);
        when(stale.getHarnessBootId()).thenReturn(BOOT_ID);
        when(fresh.getRuntimeRecovery())
                .thenReturn(mock(HarnessRuntimeRecovery.class));
        when(stale.getRuntimeRecovery())
                .thenReturn(mock(HarnessRuntimeRecovery.class));
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(fresh, stale);
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties(), sessions,
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(
                connector, "client", client);
        connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
        connector.recoverManagedRuntime("tenant-a", secondSessionId, false);

        HostedHarnessGenerationException mismatch =
                mock(HostedHarnessGenerationException.class);
        when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
        doThrow(mismatch).when(client).submitTurn(any());
        assertThatThrownBy(() -> connector.submit("tenant-a", SESSION_ID,
                SUBMIT_PROMPT_ID, SUBMIT_CONTENT, SUBMIT_DIGEST))
                .isSameAs(mismatch);
        verify(client, never()).close();

        @SuppressWarnings("unchecked")
        java.util.Map<Object, HarnessSessionRef> attachments =
                (java.util.Map<Object, HarnessSessionRef>)
                        org.springframework.test.util.ReflectionTestUtils
                                .getField(connector, "attachments");
        assertThat(attachments.values())
                .noneMatch(ref -> BOOT_ID.equals(ref.getHarnessBootId()));
        assertThat(attachments.values())
                .anyMatch(ref -> NEW_BOOT_ID.equals(ref.getHarnessBootId()));
        // The equal-boot exception names the live client: its freshly
        // minted marker survives, while the evicted stale-boot entry's
        // marker follows its attachment out. Both halves are asserted —
        // retention alone would pass even if the eviction were deleted.
        @SuppressWarnings("unchecked")
        java.util.Set<Object> pendingRecovery =
                (java.util.Set<Object>)
                        org.springframework.test.util.ReflectionTestUtils
                                .getField(connector, "pendingRecovery");
        assertThat(pendingRecovery.stream().map(String::valueOf))
                .noneMatch(text -> text.contains(secondSessionId))
                .anyMatch(text -> text.contains(SESSION_ID));
    }

    // A passive re-attach carries the takeover recovery snapshot exactly
    // like the recovery-load path that re-mints it: the pending marker
    // must follow it, or the next dispatch's cached branch answers
    // "nothing parked" over the snapshot it still holds (R11-3).
    @Test
    void passiveReattachmentRestoresThePendingRecoveryMarker() {
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(
                new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                        "ACTIVE", null, null, 0, 0, 1, 1, null, 1));
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        HarnessSessionRef withRecovery = mock(HarnessSessionRef.class);
        when(withRecovery.getHarnessBootId()).thenReturn(BOOT_ID);
        when(withRecovery.getRuntimeRecovery())
                .thenReturn(mock(HarnessRuntimeRecovery.class));
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(withRecovery);
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties(), sessions,
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);

        // The rename plate goes through doCreateOrLoad's passive arm.
        connector.rename("tenant-a", SESSION_ID, "a carried title");

        @SuppressWarnings("unchecked")
        java.util.Set<Object> pendingRecovery =
                (java.util.Set<Object>)
                        org.springframework.test.util.ReflectionTestUtils
                                .getField(connector, "pendingRecovery");
        assertThat(pendingRecovery.stream().map(String::valueOf))
                .anyMatch(text -> text.contains(SESSION_ID));
        assertThat(connector
                .recoverManagedRuntime("tenant-a", SESSION_ID, false)
                .runtimeRecovery()).isNotNull();
    }

    // The shared bean must rebuild exactly once when two attempts surface a
    // generation change at the same time.
    @Test
    void concurrentAdoptionsCloseTheClientOnlyOnce() throws Exception {
        HostedHarnessClient oldClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities oldCapabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(oldCapabilities.getBootId()).thenReturn(BOOT_ID);
        when(oldClient.capabilities()).thenReturn(oldCapabilities);
        when(oldClient.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        HostedHarnessGenerationException mismatch =
                mock(HostedHarnessGenerationException.class);
        when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
        doThrow(mismatch).when(oldClient).submitTurn(any());
        // The losing worker rebuilds after the winner's adoption: give the
        // connector a replacement factory without standing up a live
        // /capabilities call, and let its submit also surface the same
        // mismatch so the race stays deterministic.
        HostedHarnessClient replacement = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities replacementCapabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef replacementAttached = mock(HarnessSessionRef.class);
        when(replacementCapabilities.getBootId()).thenReturn(NEW_BOOT_ID);
        when(replacement.capabilities())
                .thenReturn(replacementCapabilities);
        when(replacement.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(replacementAttached);
        when(replacementAttached.getHarnessBootId()).thenReturn(NEW_BOOT_ID);
        doThrow(mismatch).when(replacement).submitTurn(any());
        // The losing worker's adoption reuses the winner's rebuild: the
        // factory must run for the whole race exactly once.
        java.util.concurrent.atomic.AtomicInteger rebuilds =
                new java.util.concurrent.atomic.AtomicInteger();
        QwenHostedHarnessConnector racingConnector =
                new QwenHostedHarnessConnector(properties(), sessions(),
                        mock(JdbcWorkspaceExecutionStore.class)) {
                    @Override
                    HostedHarnessClient createClient() {
                        rebuilds.incrementAndGet();
                        return replacement;
                    }
                };
        ReflectionTestUtils.setField(racingConnector, "client", oldClient);
        racingConnector.createOrLoad("tenant-a", SESSION_ID, true);
        java.util.concurrent.CountDownLatch start =
                new java.util.concurrent.CountDownLatch(1);
        Runnable attempt = () -> {
            try {
                start.await();
            } catch (InterruptedException error) {
                throw new RuntimeException(error);
            }
            assertThatThrownBy(() -> racingConnector.submit("tenant-a",
                    SESSION_ID, SUBMIT_PROMPT_ID, SUBMIT_CONTENT,
                    SUBMIT_DIGEST)).isSameAs(mismatch);
        };
        java.util.concurrent.ExecutorService pool =
                java.util.concurrent.Executors.newFixedThreadPool(2);
        java.util.concurrent.Future<?>[] futures;
        try {
            futures = new java.util.concurrent.Future<?>[] {
                    pool.submit(attempt), pool.submit(attempt)};
            start.countDown();
            // get() rethrows a worker's failed assertion; submit() alone
            // would swallow it into the discarded FutureTask forever.
            for (java.util.concurrent.Future<?> future : futures) {
                future.get(10, java.util.concurrent.TimeUnit.SECONDS);
            }
            pool.shutdown();
            assertThat(pool.awaitTermination(10,
                    java.util.concurrent.TimeUnit.SECONDS)).isTrue();
        } finally {
            pool.shutdownNow();
        }
        verify(oldClient, org.mockito.Mockito.times(1)).close();
        // The replacement survives its own adoption error: only the
        // generation the exception named is closed, exactly once.
        verify(replacement, never()).close();
        // The first call after the race resolves its attachment through
        // exactly one rebuild for the whole race — not zero (the race
        // alone never forces one) and not one per worker.
        racingConnector.createOrLoad("tenant-a", SESSION_ID, true);
        assertThat(rebuilds.get()).isEqualTo(1);
    }

    // The adoption handoff must share the clientLock that client() and
    // close() hand the client over under, or an adoption and a close can
    // each take and close the same client.
    @Test
    void adoptionHandsTheClientOverUnderTheClientLock() throws Exception {
        HostedHarnessClient oldClient = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities oldCapabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(oldCapabilities.getBootId()).thenReturn(BOOT_ID);
        when(oldClient.capabilities()).thenReturn(oldCapabilities);
        when(oldClient.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(attached);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        HostedHarnessGenerationException mismatch =
                mock(HostedHarnessGenerationException.class);
        when(mismatch.getActualBootId()).thenReturn(NEW_BOOT_ID);
        doThrow(mismatch).when(oldClient).submitTurn(any());
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties(), sessions(),
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", oldClient);
        connector.createOrLoad("tenant-a", SESSION_ID, true);
        ReentrantLock lock = (ReentrantLock) ReflectionTestUtils.getField(
                connector, "clientLock");
        java.util.concurrent.atomic.AtomicReference<Throwable> failure =
                new java.util.concurrent.atomic.AtomicReference<>();
        Thread adopter = new Thread(() -> {
            try {
                connector.submit("tenant-a", SESSION_ID, SUBMIT_PROMPT_ID,
                        SUBMIT_CONTENT, SUBMIT_DIGEST);
            } catch (RuntimeException error) {
                failure.set(error);
            }
        });
        adopter.setDaemon(true);

        lock.lock();
        try {
            adopter.start();
            long deadline = System.nanoTime()
                    + TimeUnit.SECONDS.toNanos(10);
            while (!lock.hasQueuedThread(adopter) && adopter.isAlive()
                    && System.nanoTime() < deadline) {
                Thread.sleep(10);
            }
            assertThat(lock.hasQueuedThread(adopter)).isTrue();
            verify(oldClient, never()).close();
        } finally {
            lock.unlock();
        }
        adopter.join(10_000);

        assertThat(adopter.isAlive()).isFalse();
        assertThat(failure.get()).isSameAs(mismatch);
        verify(oldClient).close();
        assertThat(ReflectionTestUtils.getField(connector, "client")).isNull();
    }

    // The one code-aware call site: a takeover refusal that cannot change
    // under retry surfaces as the typed terminal exception.
    @Test
    void takeoverDeclineMapsToTypedTerminalException() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        DaemonHttpException declined = mock(DaemonHttpException.class);
        when(declined.getStatusCode()).thenReturn(409);
        when(declined.getErrorCode())
                .thenReturn(HostedHarnessRecoveryDeclinedException.CODE);
        when(declined.getBodyField("reason")).thenReturn("shell_in_flight");
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenThrow(declined);
        QwenHostedHarnessConnector connector = connector(client);

        assertThatThrownBy(() -> connector.recoverManagedRuntime("tenant-a",
                SESSION_ID, false))
                .isInstanceOfSatisfying(
                        HostedHarnessRecoveryDeclinedException.class,
                        error -> assertThat(error.getReason())
                                .isEqualTo("shell_in_flight"));
        verify(client, never()).close();
    }

    // #17260: a public-child Session left over from the shell topology
    // cannot be opened by a Harness without public child agents. Both the
    // cancellation takeover and the plain recovery load surface the typed
    // structural decline — never the generic IllegalStateException the
    // coordinator's retry lane used to re-drive once a minute forever —
    // and neither sends a load the daemon can only refuse.
    @Test
    void unsupportedPublicChildRecoveryDeclinesTerminallyWithoutLoading() {
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code",
                null, null, "ACTIVE", BOOT_ID, "epoch-old", 4, 4, 0, 1, 1,
                null, 1, new ContextBinding("tenant-a", "ws-a", 1, "storage-a",
                        ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1),
                "default", "hosted-workspace-shell/1", null, 1);
        var sessions = sessions();
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        // The external-files topology as a real daemon advertises it: the
        // public-child feature token is unconditional, so the absent Shell
        // lifecycle v2 profile is what makes the shape unopenable.
        when(capabilities.getFeatures())
                .thenReturn(List.of("approval-selection/1",
                        "public-child-agents/1", "targeted-cancel/1"));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of());
        var settings = properties();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        var connector = new QwenHostedHarnessConnector(settings, sessions,
                execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);

        assertThatThrownBy(() -> connector.recoverManagedCancellation(
                "tenant-a", SESSION_ID, SUBMIT_PROMPT_ID))
                .isInstanceOfSatisfying(
                        HostedHarnessRecoveryDeclinedException.class,
                        error -> assertThat(error.getReason()).isEqualTo(
                                HostedHarnessRecoveryDeclinedException
                                        .REASON_PUBLIC_CHILD_UNSUPPORTED));
        assertThatThrownBy(() -> connector.recoverManagedRuntime(
                "tenant-a", SESSION_ID, false))
                .isInstanceOfSatisfying(
                        HostedHarnessRecoveryDeclinedException.class,
                        error -> assertThat(error.getReason()).isEqualTo(
                                HostedHarnessRecoveryDeclinedException
                                        .REASON_PUBLIC_CHILD_UNSUPPORTED));
        assertThatThrownBy(() -> connector.createOrLoad(
                "tenant-a", SESSION_ID, true))
                .isInstanceOf(HostedHarnessRecoveryDeclinedException.class);
        verify(client, never()).loadSession(any());
        verify(client, never()).close();
    }

    // The shape every real daemon emits: public-child-agents/1 is advertised
    // unconditionally, so the Shell lifecycle profile is the whole decision.
    // Without this case, dropping that conjunct keeps the suite green while
    // production falls back to the transient refusal — the #17260 loop.
    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-files/1", "hosted-workspace-shell/1"})
    void theShellLifecycleProfileDecidesTheUnsupportedPublicChildDecline(
            String lifecycleProfile) {
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code",
                null, null, "ACTIVE", BOOT_ID, "epoch-old", 4, 4, 0, 1, 1,
                null, 1, new ContextBinding("tenant-a", "ws-a", 1, "storage-a",
                        ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1),
                "default", "hosted-workspace-shell/1", null, 1);
        var sessions = sessions();
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures())
                .thenReturn(List.of("approval-selection/1",
                        "public-child-agents/1", "targeted-cancel/1"));
        when(capabilities.getLifecycleV2Profiles())
                .thenReturn(List.of(lifecycleProfile));
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.loadSession(any())).thenReturn(attached);
        var settings = properties();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        var connector = new QwenHostedHarnessConnector(settings, sessions,
                execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);

        if (WorkspaceToolProfiles.SHELL.equals(lifecycleProfile)) {
            // The Harness can open this shape: the load goes out and its own
            // answer decides, so the probe must not pre-empt it.
            assertThat(connector.createOrLoad("tenant-a", SESSION_ID, true)
                    .bootId()).isEqualTo(BOOT_ID);
            verify(client).loadSession(any());
            return;
        }
        assertThatThrownBy(() -> connector.createOrLoad(
                "tenant-a", SESSION_ID, true))
                .isInstanceOfSatisfying(
                        HostedHarnessRecoveryDeclinedException.class,
                        error -> assertThat(error.getReason()).isEqualTo(
                                HostedHarnessRecoveryDeclinedException
                                        .REASON_PUBLIC_CHILD_UNSUPPORTED));
        verify(client, never()).loadSession(any());
    }

    // The daemon decides this decline from the saved continuation's own
    // profile, which the capability probe never sees, so it arrives on the
    // plain open/load route. Unmapped it degrades to a transient failure
    // that spends the retry budget under a generic code.
    @Test
    void anOpenLoadDeclineMapsToTheTypedTerminalException() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        DaemonHttpException declined = mock(DaemonHttpException.class);
        when(declined.getStatusCode()).thenReturn(409);
        when(declined.getErrorCode())
                .thenReturn(HostedHarnessRecoveryDeclinedException.CODE);
        when(declined.getBodyField("reason")).thenReturn(
                HostedHarnessRecoveryDeclinedException
                        .REASON_PUBLIC_CHILD_UNSUPPORTED);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenThrow(declined);
        QwenHostedHarnessConnector connector = connector(client);

        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID,
                true))
                .isInstanceOfSatisfying(
                        HostedHarnessRecoveryDeclinedException.class,
                        error -> assertThat(error.getReason()).isEqualTo(
                                HostedHarnessRecoveryDeclinedException
                                        .REASON_PUBLIC_CHILD_UNSUPPORTED));
        verify(client, never()).close();
    }

    // The mapping keys on the code, not the status: a bare 409 still means
    // "the Harness already holds the Session" for the attachment fallbacks.
    @Test
    void aBareOpenLoadConflictIsNotADecline() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        DaemonHttpException conflict = mock(DaemonHttpException.class);
        when(conflict.getStatusCode()).thenReturn(409);
        when(conflict.getErrorCode()).thenReturn("managed_session_writer_conflict");
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenThrow(conflict);
        QwenHostedHarnessConnector connector = connector(client);

        assertThatThrownBy(() -> connector.createOrLoad("tenant-a", SESSION_ID,
                true))
                .isNotInstanceOf(HostedHarnessRecoveryDeclinedException.class);
    }

    // The structural decline ends a Turn on its first drive, so an
    // unreachable daemon must NOT produce it: without a completed
    // capabilities read the refusal stays the ordinary transient one and
    // the coordinator retries.
    @Test
    void anUnreachableDaemonKeepsTheUnsupportedPublicChildRefusalTransient() {
        var session = new SessionRecord("tenant-a", SESSION_ID, "qwen-code",
                null, null, "ACTIVE", BOOT_ID, "epoch-old", 4, 4, 0, 1, 1,
                null, 1, new ContextBinding("tenant-a", "ws-a", 1, "storage-a",
                        ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1),
                "default", "hosted-workspace-shell/1", null, 1);
        var sessions = sessions();
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(session);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        var execution = mock(JdbcWorkspaceExecutionStore.class);
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        when(client.capabilities())
                .thenThrow(new IllegalStateException("daemon unreachable"));
        var settings = properties();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        var connector = new QwenHostedHarnessConnector(settings, sessions,
                execution, actions);
        ReflectionTestUtils.setField(connector, "client", client);

        assertThatThrownBy(() -> connector.createOrLoad(
                "tenant-a", SESSION_ID, true))
                .isInstanceOf(IllegalStateException.class)
                .isNotInstanceOf(HostedHarnessRecoveryDeclinedException.class)
                .hasMessageContaining("public child recovery is unsupported");
        verify(client, never()).loadSession(any());
    }

    @Test
    void otherTakeoverConflictsStayOpaqueToErrorCodes() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        DaemonHttpException conflict = mock(DaemonHttpException.class);
        when(conflict.getStatusCode()).thenReturn(409);
        when(conflict.getErrorCode())
                .thenReturn("hosted_turn_recovery_required");
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenThrow(conflict);
        QwenHostedHarnessConnector connector = connector(client);

        assertThatThrownBy(() -> connector.recoverManagedRuntime("tenant-a",
                SESSION_ID, false)).isSameAs(conflict);
        verify(client, never()).close();
    }

    @ParameterizedTest
    @ValueSource(strings = {"recovery", "load", "passive", "message-stop", "automation-stop"})
    void concurrentRecoverySharesTheFirstLoadAndItsParkedSnapshot(String firstPath)
            throws Exception {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        when(ref.getHarnessLastEventId()).thenReturn(42L);
        when(ref.getHarnessEventEpoch()).thenReturn("parked-epoch");
        var recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.getCheckpointId()).thenReturn("parked-checkpoint");
        when(ref.getRuntimeRecovery()).thenReturn(recovery);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var loads = new AtomicInteger();
        when(client.loadSession(any())).thenAnswer(call -> {
            loads.incrementAndGet();
            entered.countDown();
            assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
            return ref;
        });
        var connector = connector(client);
        var workers = java.util.concurrent.Executors.newFixedThreadPool(2);
        try {
            var first = workers.submit(() -> switch (firstPath) {
                case "load" -> connector.createOrLoad("tenant-a", SESSION_ID, true);
                case "passive" -> connector.createOrLoad("tenant-a", SESSION_ID, true, true);
                case "message-stop" -> {
                    connector.runMessageOperation("tenant-a", SESSION_ID, Map.of("kind", "stop"));
                    yield connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
                }
                case "automation-stop" -> {
                    connector.runAutomationOperation("tenant-a", SESSION_ID, Map.of("kind", "cancel_run"));
                    yield connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
                }
                default -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, false);
            });
            assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
            var second = workers.submit(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, false));
            awaitQueuedOrDuplicateLoad(connector, loads);
            assertThat(loads.get()).as("one load while another same-key caller waits").isEqualTo(1);
            release.countDown();
            var initial = first.get(10, TimeUnit.SECONDS);
            var shared = second.get(10, TimeUnit.SECONDS);
            assertThat(shared).isEqualTo(initial);
            assertThat(shared.runtimeRecovery()).isNotNull();
            assertThat(shared.runtimeRecovery().checkpointId()).isEqualTo("parked-checkpoint");
            assertThat(shared.lastEventId()).isEqualTo(42L);
            assertThat(shared.eventEpoch()).isEqualTo("parked-epoch");
            verify(client).loadSession(any());
            assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector, "attachmentLocks")).isEmpty();
        } finally {
            release.countDown();
            workers.shutdownNow();
            assertThat(workers.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void cancellationTakeoverWaitsForRecoveryButStillLoadsItsOriginalPrompt() throws Exception {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of("targeted-cancel/1"));
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var loads = new AtomicInteger();
        when(client.loadSession(any())).thenAnswer(call -> {
            if (loads.incrementAndGet() == 1) {
                entered.countDown();
                assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
            }
            return ref;
        });
        var connector = connector(client);
        var workers = java.util.concurrent.Executors.newFixedThreadPool(2);
        try {
            var first = workers.submit(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, false));
            assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
            var second = workers.submit(() -> connector.recoverManagedCancellation(
                    "tenant-a", SESSION_ID, SUBMIT_PROMPT_ID));
            awaitQueuedOnTheSingleSlot(connector);
            assertThat(loads.get()).isEqualTo(1);
            release.countDown();
            first.get(10, TimeUnit.SECONDS);
            second.get(10, TimeUnit.SECONDS);
            var requests = ArgumentCaptor.forClass(LoadHarnessSession.class);
            verify(client, times(2)).loadSession(requests.capture());
            assertThat(ReflectionTestUtils.<Map<String, Object>>invokeMethod(requests.getAllValues().get(1), "toJson"))
                    .containsEntry("cancellationTakeover", true)
                    .containsEntry("cancellationPromptId", SUBMIT_PROMPT_ID);
            assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector, "attachmentLocks")).isEmpty();
        } finally {
            release.countDown();
            workers.shutdownNow();
            assertThat(workers.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void failedRecoveryKeepsQueuedCallersSerializedAndReclaimsItsSlot() throws Exception {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var loads = new AtomicInteger();
        var failure = new IllegalStateException("first load failed");
        when(client.loadSession(any())).thenAnswer(call -> {
            if (loads.incrementAndGet() == 1) {
                entered.countDown();
                assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
                throw failure;
            }
            return ref;
        });
        var connector = connector(client);
        var workers = java.util.concurrent.Executors.newFixedThreadPool(2);
        try {
            var first = workers.submit(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, false));
            assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
            var second = workers.submit(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, false));
            awaitQueuedOnTheSingleSlot(connector);
            assertThat(loads.get()).isEqualTo(1);
            release.countDown();
            assertThatThrownBy(() -> first.get(10, TimeUnit.SECONDS)).hasCause(failure);
            assertThat(second.get(10, TimeUnit.SECONDS).bootId()).isEqualTo(BOOT_ID);
            verify(client, times(2)).loadSession(any());
            assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector, "attachmentLocks")).isEmpty();
        } finally {
            release.countDown();
            workers.shutdownNow();
            assertThat(workers.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void recoveryOfAnotherTenantDoesNotWaitForTheSameSessionId() throws Exception {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        var ref = mock(HarnessSessionRef.class);
        when(ref.getHarnessBootId()).thenReturn(BOOT_ID);
        var store = sessions();
        when(store.requireSession("tenant-b", SESSION_ID)).thenReturn(
                new SessionRecord("tenant-b", SESSION_ID, "qwen-code", null,
                        "ACTIVE", null, null, 0, 0, 1, 1, null, 1));
        var connector = new QwenHostedHarnessConnector(properties(), store, mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var loads = new AtomicInteger();
        when(client.loadSession(any())).thenAnswer(call -> {
            if (loads.incrementAndGet() == 1) {
                entered.countDown();
                assertThat(release.await(10, TimeUnit.SECONDS)).isTrue();
            }
            return ref;
        });
        var workers = java.util.concurrent.Executors.newFixedThreadPool(2);
        try {
            var first = workers.submit(() -> connector.recoverManagedRuntime("tenant-a", SESSION_ID, false));
            assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
            var second = workers.submit(() -> connector.recoverManagedRuntime("tenant-b", SESSION_ID, false));
            assertThat(second.get(5, TimeUnit.SECONDS).bootId()).isEqualTo(BOOT_ID);
            release.countDown();
            first.get(10, TimeUnit.SECONDS);
            assertThat(loads.get()).isEqualTo(2);
            assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector, "attachmentLocks")).isEmpty();
        } finally {
            release.countDown();
            workers.shutdownNow();
            assertThat(workers.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        }
    }

    private static void awaitQueuedOrDuplicateLoad(QwenHostedHarnessConnector connector,
            AtomicInteger loads) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (System.nanoTime() < deadline) {
            if (loads.get() > 1) {
                return;
            }
            var slots = (Map<?, ?>) ReflectionTestUtils.getField(connector, "attachmentLocks");
            for (var slot : slots.values()) {
                var lock = (ReentrantLock) ReflectionTestUtils.getField(slot, "lock");
                if (lock.hasQueuedThreads()) {
                    return;
                }
            }
            Thread.sleep(10);
        }
        throw new AssertionError("the second caller neither queued nor entered a duplicate load");
    }

    @Test
    void concurrentFirstAttachmentOfOneSessionCreatesItOnce()
            throws Exception {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        CountDownLatch inCreate = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        when(client.createSession(any(CreateHarnessSession.class)))
                .thenAnswer(invocation -> {
                    inCreate.countDown();
                    release.await(30, TimeUnit.SECONDS);
                    HarnessSessionRef created = mock(HarnessSessionRef.class);
                    when(created.getHarnessBootId()).thenReturn(BOOT_ID);
                    return created;
                });
        QwenHostedHarnessConnector connector = connector(client);
        List<Throwable> failures =
                Collections.synchronizedList(new ArrayList<>());
        Runnable caller = () -> {
            try {
                connector.createOrLoad("tenant-a", SESSION_ID, false);
            } catch (RuntimeException error) {
                failures.add(error);
            }
        };

        Thread first = Thread.ofVirtual().start(caller);
        assertThat(inCreate.await(30, TimeUnit.SECONDS)).isTrue();
        Thread second = Thread.ofVirtual().start(caller);
        // The second caller must be queued on the per-key lock when the
        // first create returns, or it never exercises the re-read under
        // the lock and the single-flight half of the connector could
        // regress without this test noticing. Wait for the observable
        // queue state: a wall-clock sleep can lose on a loaded runner and
        // the test would pass without ever exercising the re-read.
        awaitQueuedOnTheSingleSlot(connector);
        release.countDown();
        first.join(30_000);
        second.join(30_000);

        assertThat(failures).isEmpty();
        assertThat(first.isAlive()).isFalse();
        assertThat(second.isAlive()).isFalse();
        verify(client, times(1)).createSession(any(CreateHarnessSession.class));
        // Both holders left the contended slot: the reference count must
        // have drained it.
        assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector,
                "attachmentLocks")).isEmpty();
    }

    @Test
    void attachmentLocksAreReclaimedOnceAttachmentsSettle() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.createSession(any(CreateHarnessSession.class)))
                .thenAnswer(invocation -> {
                    HarnessSessionRef created = mock(HarnessSessionRef.class);
                    when(created.getHarnessBootId()).thenReturn(BOOT_ID);
                    return created;
                });
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession(any(String.class), any(String.class)))
                .thenAnswer(invocation -> new SessionRecord(
                        invocation.getArgument(0), invocation.getArgument(1),
                        "qwen-code", null, "ACTIVE", null, null, 0, 0, 1, 1,
                        null, 1));
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties(), sessions,
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);

        for (int index = 0; index < 8; index++) {
            String sessionId = "00000000-0000-4000-8000-"
                    + String.format("%012d", index);
            connector.createOrLoad("tenant-a", sessionId, false);
            connector.closeSession("tenant-a", sessionId);
        }

        assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector,
                "attachmentLocks")).isEmpty();
        // close() clears the attachment cache, not the lock map: leave one
        // Session attached so the clear is what drains the cache.
        connector.createOrLoad("tenant-a",
                "00000000-0000-4000-8000-000000000008", false);
        connector.close();
        assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector,
                "attachments")).isEmpty();
    }

    @Test
    void failedAttachmentReleasesTheAttachmentLock() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        DaemonHttpException failure = mock(DaemonHttpException.class);
        when(failure.getStatusCode()).thenReturn(500);
        when(client.createSession(any(CreateHarnessSession.class)))
                .thenThrow(failure);
        QwenHostedHarnessConnector connector = connector(client);

        assertThatThrownBy(() -> connector.createOrLoad("tenant-a",
                SESSION_ID, false))
                .isSameAs(failure);
        // The throw escapes the guarded region: the slot's reference count
        // must still drain, or every failed cold attach leaks an entry for
        // the life of the process.
        assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector,
                "attachmentLocks")).isEmpty();
    }

    @Test
    void failedFirstAttachmentKeepsQueuedCallersInASingleFlight()
            throws Exception {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        DaemonHttpException failure = mock(DaemonHttpException.class);
        when(failure.getStatusCode()).thenReturn(500);
        CountDownLatch firstEntered = new CountDownLatch(1);
        CountDownLatch firstRelease = new CountDownLatch(1);
        CountDownLatch secondEntered = new CountDownLatch(1);
        CountDownLatch secondRelease = new CountDownLatch(1);
        AtomicInteger calls = new AtomicInteger();
        AtomicInteger inFlight = new AtomicInteger();
        AtomicInteger maxInFlight = new AtomicInteger();
        when(client.createSession(any(CreateHarnessSession.class)))
                .thenAnswer(invocation -> {
                    int now = inFlight.incrementAndGet();
                    maxInFlight.accumulateAndGet(now, Math::max);
                    try {
                        int call = calls.incrementAndGet();
                        if (call == 1) {
                            firstEntered.countDown();
                            firstRelease.await(30, TimeUnit.SECONDS);
                            throw failure;
                        }
                        if (call == 2) {
                            secondEntered.countDown();
                        }
                        secondRelease.await(30, TimeUnit.SECONDS);
                        HarnessSessionRef created =
                                mock(HarnessSessionRef.class);
                        when(created.getHarnessBootId()).thenReturn(BOOT_ID);
                        return created;
                    } finally {
                        inFlight.decrementAndGet();
                    }
                });
        QwenHostedHarnessConnector connector = connector(client);
        AtomicReference<Throwable> firstError = new AtomicReference<>();
        List<Throwable> failures =
                Collections.synchronizedList(new ArrayList<>());
        Runnable caller = () -> {
            try {
                connector.createOrLoad("tenant-a", SESSION_ID, false);
            } catch (RuntimeException error) {
                failures.add(error);
            }
        };

        Thread first = Thread.ofVirtual().start(() -> {
            try {
                connector.createOrLoad("tenant-a", SESSION_ID, false);
            } catch (RuntimeException error) {
                firstError.set(error);
            }
        });
        assertThat(firstEntered.await(30, TimeUnit.SECONDS)).isTrue();
        Thread second = Thread.ofVirtual().start(caller);
        ReentrantLock slotLock = awaitQueuedOnTheSingleSlot(connector);
        firstRelease.countDown();
        first.join(30_000);
        assertThat(first.isAlive()).isFalse();
        assertThat(firstError.get()).isSameAs(failure);
        assertThat(secondEntered.await(30, TimeUnit.SECONDS)).isTrue();
        Thread third = Thread.ofVirtual().start(caller);
        // The third caller must queue behind the second on the same slot:
        // a release that had dropped the first caller's entry would hand
        // the third a fresh lock and let its create overlap the second's.
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (!slotLock.hasQueuedThreads() && inFlight.get() < 2
                && System.nanoTime() < deadline) {
            Thread.sleep(10);
        }
        assertThat(slotLock.hasQueuedThreads())
                .as("third caller must queue on the original slot")
                .isTrue();
        secondRelease.countDown();
        second.join(30_000);
        third.join(30_000);

        assertThat(failures).isEmpty();
        assertThat(second.isAlive()).isFalse();
        assertThat(third.isAlive()).isFalse();
        assertThat(maxInFlight.get()).isEqualTo(1);
        verify(client, times(2)).createSession(any(CreateHarnessSession.class));
        assertThat((Map<?, ?>) ReflectionTestUtils.getField(connector,
                "attachmentLocks")).isEmpty();
    }

    @Test
    void attachProvisionsTheBindingCredentialAndTheInsecureOptIn() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef session = mock(HarnessSessionRef.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(session);
        when(session.getHarnessBootId()).thenReturn(BOOT_ID);
        ManagedAgentProperties properties = properties();
        properties.getSessionStore().setBindingKey(
                "0123456789abcdef0123456789abcdef");
        properties.getSessionStore().setAllowInsecureHttp(true);
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(
                properties, sessions(), mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);

        connector.createOrLoad("tenant-a", SESSION_ID, true);

        ArgumentCaptor<LoadHarnessSession> load =
                ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(load.capture());
        Map<String, Object> wire = ReflectionTestUtils.invokeMethod(
                load.getValue(), "toJson");
        @SuppressWarnings("unchecked")
        Map<String, Object> store =
                (Map<String, Object>) wire.get("managedSessionStore");
        String expectedToken = new WriterCredentialPolicy(properties)
                .issue("tenant-a", "workspace-a", SESSION_ID);
        assertThat(store)
                .containsEntry("writerToken", expectedToken)
                .containsEntry("allowInsecureHttp", true);
    }

    @Test
    void attachOmitsTheCredentialAndOptInWhenNeitherIsConfigured() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef session = mock(HarnessSessionRef.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenReturn(session);
        when(session.getHarnessBootId()).thenReturn(BOOT_ID);
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(
                properties(), sessions(), mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);

        connector.createOrLoad("tenant-a", SESSION_ID, true);

        ArgumentCaptor<LoadHarnessSession> load =
                ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(load.capture());
        Map<String, Object> wire = ReflectionTestUtils.invokeMethod(
                load.getValue(), "toJson");
        @SuppressWarnings("unchecked")
        Map<String, Object> store =
                (Map<String, Object>) wire.get("managedSessionStore");
        assertThat(store)
                .doesNotContainKey("writerToken")
                .doesNotContainKey("allowInsecureHttp");
    }

    private static ReentrantLock awaitQueuedOnTheSingleSlot(
            QwenHostedHarnessConnector connector) throws InterruptedException {
        Map<?, ?> slots = (Map<?, ?>) ReflectionTestUtils.getField(
                connector, "attachmentLocks");
        assertThat(slots).hasSize(1);
        Object slot = slots.values().iterator().next();
        ReentrantLock lock = (ReentrantLock) ReflectionTestUtils.getField(
                slot, "lock");
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (!lock.hasQueuedThreads() && System.nanoTime() < deadline) {
            Thread.sleep(10);
        }
        assertThat(lock.hasQueuedThreads()).isTrue();
        return lock;
    }

    // A cached reference the Harness no longer holds (another control-plane
    // process reopened the Session under a new client id) answers
    // hosted_session_not_found: the verb re-attaches once and runs again on
    // the fresh reference, which later verbs reuse.
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void vanishedAdmissionPassivelyReattachesOnceAndRetriesTheVerb(boolean vanishesAgain) {
        var client = harnessClient();
        var stale = mock(HarnessSessionRef.class);
        var fresh = mock(HarnessSessionRef.class);
        when(fresh.getHarnessBootId()).thenReturn(BOOT_ID);
        var loads = new java.util.concurrent.atomic.AtomicInteger();
        when(client.loadSession(any())).thenAnswer(call -> {
            LoadHarnessSession load = call.getArgument(0);
            if (loads.getAndIncrement() == 0) {
                return stale;
            }
            if (!Boolean.TRUE.equals(ReflectionTestUtils.getField(load, "passiveManagedRuntimeRecovery"))) {
                throw harnessRefusal(409, "hosted_session_already_attached");
            }
            return fresh;
        });
        var vanished = harnessRefusal(404, "hosted_session_not_found");
        var body = Map.<String, Object>of("kind", "submit_input");
        when(client.runChannelOperation(stale, body)).thenThrow(vanished);
        when(client.runChannelOperation(fresh, body)).thenAnswer(call -> {
            if (vanishesAgain) {
                throw vanished;
            }
            return Map.of("accepted", true);
        });
        var connector = connector(client);
        connector.rename("tenant-a", SESSION_ID, "initial");

        if (vanishesAgain) {
            assertThatThrownBy(() -> connector.runChannelOperation("tenant-a", SESSION_ID, body)).isSameAs(vanished);
        } else {
            assertThat(connector.runChannelOperation("tenant-a", SESSION_ID, body)).containsEntry("accepted", true);
        }
        connector.rename("tenant-a", SESSION_ID, "title");

        verify(client).runChannelOperation(stale, body);
        verify(client).runChannelOperation(fresh, body);
        verify(client, times(2)).loadSession(any());
        verify(client).updateSessionTitle(fresh, "title");
    }

    @ParameterizedTest
    @CsvSource({"404,hosted_extension_operation_not_found", "409,hosted_session_already_attached"})
    void otherRefusalsKeepTheCachedAttachment(int status, String code) {
        var client = harnessClient();
        var cached = mock(HarnessSessionRef.class);
        when(client.loadSession(any())).thenReturn(cached);
        var refusal = harnessRefusal(status, code);
        var body = Map.<String, Object>of("kind", "submit_input");
        when(client.runChannelOperation(cached, body)).thenThrow(refusal);
        var connector = connector(client);
        connector.rename("tenant-a", SESSION_ID, "initial");

        assertThatThrownBy(() -> connector.runChannelOperation("tenant-a", SESSION_ID, body)).isSameAs(refusal);
        connector.rename("tenant-a", SESSION_ID, "next");

        verify(client, times(1)).loadSession(any());
        verify(client).updateSessionTitle(cached, "next");
    }

    @ParameterizedTest
    @ValueSource(strings = {"hosted_session_closing", "workspace_busy", "managed_session_writer_conflict"})
    void aRefusedReattachmentKeepsItsOwnClassification(String code) {
        var client = harnessClient();
        var stale = mock(HarnessSessionRef.class);
        var refusedLoad = harnessRefusal(409, code);
        when(client.loadSession(any())).thenReturn(stale).thenThrow(refusedLoad);
        var vanished = harnessRefusal(404, "hosted_session_not_found");
        var body = Map.<String, Object>of("kind", "submit_input");
        when(client.runChannelOperation(stale, body)).thenThrow(vanished);
        var connector = connector(client);
        connector.rename("tenant-a", SESSION_ID, "initial");

        assertThatThrownBy(() -> connector.runChannelOperation("tenant-a", SESSION_ID, body)).isSameAs(refusedLoad);

        verify(client, times(2)).loadSession(any());
        verify(client).runChannelOperation(stale, body);
    }

    @Test
    void anUnknownReattachmentOutcomeSurfacesAsItself() {
        var client = harnessClient();
        var stale = mock(HarnessSessionRef.class);
        var unknown = mock(MutationOutcomeUnknownException.class);
        when(client.loadSession(any())).thenReturn(stale).thenThrow(unknown);
        var body = Map.<String, Object>of("kind", "submit_input");
        var vanished = harnessRefusal(404, "hosted_session_not_found");
        when(client.runChannelOperation(stale, body)).thenThrow(vanished);
        var connector = connector(client);
        connector.rename("tenant-a", SESSION_ID, "initial");

        assertThatThrownBy(() -> connector.runChannelOperation("tenant-a", SESSION_ID, body)).isSameAs(unknown);
    }

    // The SDK client retires attachments on its own heartbeat; the pool
    // client must carry the connector's notice handler, and a notice for
    // the published reference evicts it together with its recovery marker.
    @Test
    @SuppressWarnings("unchecked")
    void poolClientRetirementNoticeEvictsTheRetiredReferenceAndMarker() {
        var client = harnessClient();
        var connector = connector(client);
        var endpoint = new HarnessDiscovery.Endpoint(
                "instance-a", URI.create("http://127.0.0.1:4101"), true);
        connector.configurePool(endpoint, client, null, null);
        ArgumentCaptor<Consumer<HarnessSessionRef>> captor =
                ArgumentCaptor.forClass(Consumer.class);
        verify(client).onAttachmentRetirement(captor.capture());
        var fresh = mock(HarnessSessionRef.class);
        when(fresh.getHarnessBootId()).thenReturn(BOOT_ID);
        when(fresh.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        when(client.loadSession(any())).thenReturn(fresh);
        var call = new QwenHostedHarnessConnector.PoolCall("tenant-a", SESSION_ID,
                new HostedHarnessPlacement("instance-a", BOOT_ID, 2), "w".repeat(32), false);
        Object key = connector.withPlacement(call, () -> {
            connector.createOrLoad("tenant-a", SESSION_ID, true, true);
            return ReflectionTestUtils.invokeMethod(connector, "attachmentKey", "tenant-a", SESSION_ID);
        });
        Map<Object, HarnessSessionRef> refs =
                (Map<Object, HarnessSessionRef>) ReflectionTestUtils.getField(connector, "attachments");
        Set<Object> markers = (Set<Object>) ReflectionTestUtils.getField(connector, "pendingRecovery");
        assertThat(refs.get(key)).isSameAs(fresh);
        assertThat(markers).contains(key);

        captor.getValue().accept(fresh);

        assertThat(refs).isEmpty();
        assertThat(markers).isEmpty();
    }

    // A notice can arrive after a newer reference replaced the retired one:
    // only the exact reference retires, in both caches, and the newer
    // attachment keeps its recovery marker.
    @Test
    @SuppressWarnings("unchecked")
    void retirementNoticeForAStaleReferenceKeepsTheNewerAttachmentAndMarker() {
        var client = harnessClient();
        var connector = connector(client);
        var stale = mock(HarnessSessionRef.class);
        var fresh = mock(HarnessSessionRef.class);
        Object key = ReflectionTestUtils.invokeMethod(connector, "attachmentKey", "tenant-a", SESSION_ID);
        Map<Object, HarnessSessionRef> ordinary =
                (Map<Object, HarnessSessionRef>) ReflectionTestUtils.getField(connector, "attachments");
        Map<Object, HarnessSessionRef> management =
                (Map<Object, HarnessSessionRef>) ReflectionTestUtils.getField(connector, "mcpManagementAttachments");
        Set<Object> markers = (Set<Object>) ReflectionTestUtils.getField(connector, "pendingRecovery");
        ordinary.put(key, fresh);
        management.put(key, stale);
        markers.add(key);

        ReflectionTestUtils.invokeMethod(connector, "retireNotifiedAttachment", stale);

        assertThat(ordinary.get(key)).isSameAs(fresh);
        assertThat(markers).contains(key);
        assertThat(management).isEmpty();

        ReflectionTestUtils.invokeMethod(connector, "retireNotifiedAttachment", fresh);

        assertThat(ordinary).isEmpty();
        assertThat(markers).isEmpty();
    }

    // The createClient() ownership site carries the same notice handler
    // as configurePool: a regression on its registration line would leave
    // that client's retirements unnotified.
    @Test
    @SuppressWarnings("unchecked")
    void createClientCarriesTheRetirementNoticeHandler() {
        var client = harnessClient();
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(client);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            var connector = new QwenHostedHarnessConnector(properties(), sessions(),
                    mock(JdbcWorkspaceExecutionStore.class));
            assertThat(connector.createClient()).isSameAs(client);
            ArgumentCaptor<Consumer<HarnessSessionRef>> captor =
                    ArgumentCaptor.forClass(Consumer.class);
            verify(client).onAttachmentRetirement(captor.capture());
            var retired = mock(HarnessSessionRef.class);
            Object key = ReflectionTestUtils.invokeMethod(connector, "attachmentKey", "tenant-a", SESSION_ID);
            Map<Object, HarnessSessionRef> refs =
                    (Map<Object, HarnessSessionRef>) ReflectionTestUtils.getField(connector, "attachments");
            refs.put(key, retired);

            captor.getValue().accept(retired);

            assertThat(refs).isEmpty();
        }
    }

    // The wake fence proved no live writer, so a cached reference is stale
    // (a suspended Session's sealed writer leaves one behind): the wake
    // evicts exactly that reference and its marker, then recovery-loads.
    // The management cache holds a distinct reference (a management-only
    // load never publishes into attachments), and it is evicted too.
    @Test
    @SuppressWarnings("unchecked")
    void wakeActivationEvictsAStaleAttachmentAndLoadsUnderTheFence() {
        var client = harnessClient();
        var connector = connector(client);
        var stale = mock(HarnessSessionRef.class);
        var managementStale = mock(HarnessSessionRef.class);
        var fresh = mock(HarnessSessionRef.class);
        when(fresh.getHarnessBootId()).thenReturn(BOOT_ID);
        when(fresh.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        when(client.loadSession(any())).thenReturn(fresh);
        Object key = ReflectionTestUtils.invokeMethod(connector, "attachmentKey", "tenant-a", SESSION_ID);
        Map<Object, HarnessSessionRef> refs =
                (Map<Object, HarnessSessionRef>) ReflectionTestUtils.getField(connector, "attachments");
        Map<Object, HarnessSessionRef> management =
                (Map<Object, HarnessSessionRef>) ReflectionTestUtils.getField(connector, "mcpManagementAttachments");
        Set<Object> markers = (Set<Object>) ReflectionTestUtils.getField(connector, "pendingRecovery");
        refs.put(key, stale);
        management.put(key, managementStale);
        markers.add(key);

        boolean activated = connector.activateForWake("tenant-a", SESSION_ID);

        assertThat(activated).isTrue();
        assertThat(refs.get(key)).isSameAs(fresh);
        assertThat(management).isEmpty();
        assertThat(markers).contains(key);
        verify(client).loadSession(any());
    }

    // A load that publishes a newer attachment while the wake evicts the
    // stale one keeps its reference and marker; the wake reports the
    // Session already attached and loads nothing. The publication happens
    // inside the removal call itself, so the identity guard is asked to
    // remove a stale reference while a newer one is already held — deleting
    // the guard lets the wake evict the live attachment and load over it.
    @Test
    @SuppressWarnings("unchecked")
    void wakeActivationKeepsAConcurrentlyPublishedAttachment() {
        var client = harnessClient();
        var connector = connector(client);
        var stale = mock(HarnessSessionRef.class);
        var fresh = mock(HarnessSessionRef.class);
        var managementStale = mock(HarnessSessionRef.class);
        Object key = ReflectionTestUtils.invokeMethod(connector, "attachmentKey", "tenant-a", SESSION_ID);
        Set<Object> markers = (Set<Object>) ReflectionTestUtils.getField(connector, "pendingRecovery");
        Map<Object, HarnessSessionRef> management =
                (Map<Object, HarnessSessionRef>) ReflectionTestUtils.getField(connector, "mcpManagementAttachments");
        var refs = new ConcurrentHashMap<Object, HarnessSessionRef>() {
            @Override
            public HarnessSessionRef computeIfPresent(Object k,
                    BiFunction<? super Object, ? super HarnessSessionRef, ? extends HarnessSessionRef> update) {
                super.put(k, fresh);
                markers.add(k);
                return super.computeIfPresent(k, update);
            }
        };
        ReflectionTestUtils.setField(connector, "attachments", refs);
        refs.put(key, stale);
        markers.add(key);
        management.put(key, managementStale);

        boolean activated = connector.activateForWake("tenant-a", SESSION_ID);

        assertThat(activated).isFalse();
        assertThat(refs.get(key)).isSameAs(fresh);
        assertThat(markers).contains(key);
        assertThat(management).isEmpty();
        verify(client, never()).loadSession(any());
    }

    // Without a cached reference the wake keeps its existing behavior:
    // new-work admission and the takeover load.
    @Test
    void wakeActivationWithoutACacheLoads() {
        var client = harnessClient();
        var connector = connector(client);
        var fresh = mock(HarnessSessionRef.class);
        when(fresh.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.loadSession(any())).thenReturn(fresh);

        boolean activated = connector.activateForWake("tenant-a", SESSION_ID);

        assertThat(activated).isTrue();
        verify(client).loadSession(any());
    }

    private static HostedHarnessClient harnessClient() {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(capabilities.getFeatures()).thenReturn(List.of());
        return client;
    }

    private static DaemonHttpException harnessRefusal(int status, String code) {
        var refusal = mock(DaemonHttpException.class);
        when(refusal.getStatusCode()).thenReturn(status);
        when(refusal.getErrorCode()).thenReturn(code);
        return refusal;
    }

    private static QwenHostedHarnessConnector connector(
            HostedHarnessClient client) {
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties(), sessions(),
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);
        return connector;
    }

    // The load timeout is env-overridable, so a bad value must fail at
    // construction rather than as an endless transient retry inside client().
    @Test
    void rejectsNonPositiveLoadTimeoutAtConstruction() {
        ManagedAgentProperties properties = properties();
        properties.getHarness().setLoadTimeout(java.time.Duration.ZERO);
        assertThatThrownBy(() ->
                new QwenHostedHarnessConnector(properties,
                        mock(AgentStateStore.class),
                        mock(JdbcWorkspaceExecutionStore.class)))
                .isInstanceOf(IllegalStateException.class);
    }

    // A stale milliseconds-style turn deadline (the pre-sweep spelling
    // of one hour) binds PT1000H under the seconds convention — the
    // binding side is pinned in ManagedAgentPropertiesTest — and the
    // refusal message must name the convention: a millisecond range
    // statement tells the operator the value they wrote is legal.
    @Test
    void turnDeadlineRefusalNamesTheSecondsConvention() {
        ManagedAgentProperties properties = properties();
        properties.getHarness().setTurnDeadline(Duration.ofSeconds(3600000));
        assertThatThrownBy(() ->
                new QwenHostedHarnessConnector(properties,
                        mock(AgentStateStore.class),
                        mock(JdbcWorkspaceExecutionStore.class)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Hosted Harness turn deadline must be between"
                        + " 1ms and about 24.8 days; a suffix-less number"
                        + " binds as seconds, so write 3600s rather than"
                        + " 3600000");
    }

    @Test
    void closesTheLazyClientAndRejectsLateUse() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties(), sessions(),
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);

        connector.close();

        verify(client).close();
        assertThatThrownBy(() -> connector.closeSession("tenant-a",
                SESSION_ID))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("closed");
        verify(client, never()).closeSession(any(String.class));
    }

    @Test
    void closeReleasesTheClientLockBeforeClosingTheClient()
            throws Exception {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        CountDownLatch closing = new CountDownLatch(1);
        CountDownLatch finish = new CountDownLatch(1);
        doAnswer(invocation -> {
            closing.countDown();
            finish.await();
            return null;
        }).when(client).close();
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties(), sessions(),
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);

        Thread shutdown = new Thread(connector::close);
        shutdown.setDaemon(true);
        shutdown.start();
        assertThat(closing.await(10, TimeUnit.SECONDS)).isTrue();

        // The client close awaits its executors for seconds; the clientLock
        // must be free across it, or every client() caller and a repeated
        // close() queue behind the full shutdown wait.
        ReentrantLock lock = (ReentrantLock) ReflectionTestUtils.getField(
                connector, "clientLock");
        try {
            assertThat(lock.tryLock(10, TimeUnit.SECONDS)).isTrue();
            lock.unlock();
        } finally {
            finish.countDown();
        }
        shutdown.join(10_000);
        assertThat(shutdown.isAlive()).isFalse();
        verify(client).close();
    }

    @Test
    void doesNotBuildAClientAfterClose() {
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties(), sessions(),
                        mock(JdbcWorkspaceExecutionStore.class));

        connector.close();

        // A late first call must fail before construction: building here
        // would start executors and a heartbeat nothing ever closes.
        assertThatThrownBy(() -> connector.submit("tenant-a", SESSION_ID,
                "prompt", java.util.List.of(), "digest"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("closed");
    }

    @Test
    void rejectsSchemelessBaseUrlsAtStartup() {
        ManagedAgentProperties schemeless = properties();
        schemeless.getHarness().setBaseUrl("localhost:4170");
        assertThatThrownBy(() -> new QwenHostedHarnessConnector(schemeless,
                mock(AgentStateStore.class),
                mock(JdbcWorkspaceExecutionStore.class)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("base URL");

        ManagedAgentProperties empty = properties();
        empty.getHarness().setBaseUrl("");
        assertThatThrownBy(() -> new QwenHostedHarnessConnector(empty,
                mock(AgentStateStore.class),
                mock(JdbcWorkspaceExecutionStore.class)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("base URL");

        // An ftp URL carries a scheme and a host, so only the scheme
        // allowlist rejects it.
        ManagedAgentProperties ftp = properties();
        ftp.getHarness().setBaseUrl("ftp://host:21");
        assertThatThrownBy(() -> new QwenHostedHarnessConnector(ftp,
                mock(AgentStateStore.class),
                mock(JdbcWorkspaceExecutionStore.class)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("base URL");

        // A hostless http URI parses with a null host, so only the host
        // clause rejects it ("http://" itself is rejected by URI.create).
        ManagedAgentProperties hostless = properties();
        hostless.getHarness().setBaseUrl("http:///path");
        assertThatThrownBy(() -> new QwenHostedHarnessConnector(hostless,
                mock(AgentStateStore.class),
                mock(JdbcWorkspaceExecutionStore.class)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("base URL");

        // Credentials, a query, and a fragment are rejected by the client
        // builder as well, so each fails here instead of lazily inside
        // client() as an endless transient retry.
        ManagedAgentProperties credentialed = properties();
        credentialed.getHarness()
                .setBaseUrl("https://user:token@127.0.0.1:4170");
        assertThatThrownBy(() -> new QwenHostedHarnessConnector(credentialed,
                mock(AgentStateStore.class),
                mock(JdbcWorkspaceExecutionStore.class)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("base URL");

        ManagedAgentProperties queried = properties();
        queried.getHarness().setBaseUrl("http://127.0.0.1:4170/?v=1");
        assertThatThrownBy(() -> new QwenHostedHarnessConnector(queried,
                mock(AgentStateStore.class),
                mock(JdbcWorkspaceExecutionStore.class)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("base URL");

        ManagedAgentProperties fragmented = properties();
        fragmented.getHarness().setBaseUrl("http://127.0.0.1:4170/#frag");
        assertThatThrownBy(() -> new QwenHostedHarnessConnector(fragmented,
                mock(AgentStateStore.class),
                mock(JdbcWorkspaceExecutionStore.class)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("base URL");
    }

    @Test
    void loadsOnceForRepeatedFreeAttachCalls() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(client.loadSession(any())).thenReturn(attached);
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties(), sessions(),
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);

        connector.createOrLoad("tenant-a", SESSION_ID, true);
        connector.createOrLoad("tenant-a", SESSION_ID, true);

        verify(client, times(1)).loadSession(any());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void unknownCreateOutcomeFallsBackToLoadAndPropagatesTheFullAttachment(
            boolean passive) {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        when(recovery.getCheckpointId()).thenReturn("unknown-create-checkpoint");
        when(recovery.getActivationId()).thenReturn("unknown-create-activation");
        var expectedRecovery = new com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery(
                null, "unknown-create-checkpoint", "unknown-create-activation", List.of(), false, false, false);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getRuntimeRecovery()).thenReturn(recovery);
        when(attached.getHarnessLastEventId()).thenReturn(41L);
        when(attached.getHarnessEventEpoch()).thenReturn("epoch-7");
        SessionCreationOutcomeUnknownException unknown =
                mock(SessionCreationOutcomeUnknownException.class);
        // A mock reads getSuppressed() and getStackTrace() as null; if the
        // fallback regresses and the exception escapes to JUnit, surefire's
        // reporter dereferences them and aborts the class report, losing
        // the failing test's name.
        when(unknown.getSuppressed()).thenReturn(new Throwable[0]);
        when(unknown.getStackTrace()).thenReturn(new StackTraceElement[0]);
        when(client.createSession(any())).thenThrow(unknown);
        when(client.loadSession(any())).thenReturn(attached);
        QwenHostedHarnessConnector connector = connector(client);

        HarnessConnector.Attachment admission =
                connector.createOrLoad("tenant-a", SESSION_ID, false, passive);

        // The unknown-outcome create must recover by loading, and every
        // Attachment component the coordinator resumes on must travel.
        assertThat(admission.bootId()).isEqualTo(BOOT_ID);
        assertThat(admission.runtimeRecovery()).isEqualTo(expectedRecovery);
        assertThat(admission.lastEventId()).isEqualTo(41L);
        assertThat(admission.eventEpoch()).isEqualTo("epoch-7");
        ArgumentCaptor<LoadHarnessSession> load =
                ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(load.capture());
        // Recovery preserves the attachment mode requested by the caller.
        assertThat(ReflectionTestUtils.getField(load.getValue(),
                "passiveManagedRuntimeRecovery")).isEqualTo(passive);
    }

    @Test
    void loadPathAlsoPropagatesTheFullAttachment() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        HarnessSessionRef attached = mock(HarnessSessionRef.class);
        HarnessRuntimeRecovery recovery = mock(HarnessRuntimeRecovery.class);
        HarnessRuntimeExecutionRecovery execution = mock(HarnessRuntimeExecutionRecovery.class);
        when(execution.getFunctionCallId()).thenReturn("function-call");
        when(execution.getToolName()).thenReturn("shell");
        when(execution.getExecutionCallId()).thenReturn("execution-call");
        when(execution.getRuntimeSessionId()).thenReturn("runtime-session");
        when(execution.getProgressCursor()).thenReturn("cursor");
        when(execution.getOutcome()).thenReturn("known");
        when(execution.getStatus()).thenReturn(Map.of("state", "settled"));
        when(recovery.getPhase()).thenReturn("results_ready");
        when(recovery.getCheckpointId()).thenReturn("checkpoint");
        when(recovery.getActivationId()).thenReturn("activation");
        when(recovery.getExecutions()).thenReturn(List.of(execution));
        when(recovery.isContinuationReady()).thenReturn(true);
        when(recovery.isCancellationReady()).thenReturn(true);
        var expectedRecovery = new com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery(
                "results_ready", "checkpoint", "activation",
                List.of(new com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRuntimeRecovery.Execution(
                        "function-call", "shell", "execution-call", "runtime-session", "cursor", "known",
                        Map.of("state", "settled"))), false, true, true);
        when(attached.getHarnessBootId()).thenReturn(BOOT_ID);
        when(attached.getRuntimeRecovery()).thenReturn(recovery);
        when(attached.getHarnessLastEventId()).thenReturn(23L);
        when(attached.getHarnessEventEpoch()).thenReturn("epoch-3");
        when(client.loadSession(any())).thenReturn(attached);
        QwenHostedHarnessConnector connector = connector(client);

        HarnessConnector.Attachment admission =
                connector.createOrLoad("tenant-a", SESSION_ID, true);

        assertThat(admission.bootId()).isEqualTo(BOOT_ID);
        assertThat(admission.runtimeRecovery()).isEqualTo(expectedRecovery);
        assertThat(admission.lastEventId()).isEqualTo(23L);
        assertThat(admission.eventEpoch()).isEqualTo("epoch-3");
    }

    @Test
    void rethrowsANonConflictDaemonErrorWithoutLoading() {
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        when(client.capabilities()).thenReturn(capabilities);
        DaemonHttpException failure = mock(DaemonHttpException.class);
        when(failure.getStatusCode()).thenReturn(500);
        when(client.createSession(any())).thenThrow(failure);
        QwenHostedHarnessConnector connector = connector(client);

        // Widening the 409 fallback to any daemon error would mask a real
        // daemon bug as an attach to an unrelated session.
        assertThatThrownBy(
                () -> connector.createOrLoad("tenant-a", SESSION_ID, false))
                .isSameAs(failure);
        verify(client, never()).loadSession(any());
    }

    @Test
    void forwardsPinnedExtensionsAndPublishesSkillsOnlyOnCreate() {
        SessionRecord session = new SessionRecord("tenant-a", SESSION_ID,
                "agent_00112233445566778899aabbccddeeff", "2", null, "ACTIVE",
                null, null, 0, 0, 0, 1, 1, null, 1,
                new ContextBinding("tenant-a", "workspace-a", 1, "storage", ".", "config", 1),
                "default", "hosted-workspace-mcp/1", "a".repeat(64));
        List<Map<String, Object>> skills = List.of(Map.of("name", "review", "description", "Review", "body", "Read the diff."));
        JdbcManagedAgentDefinitionStore definitions = mock(JdbcManagedAgentDefinitionStore.class);
        when(definitions.pinnedContent(session)).thenReturn(Map.of(
                "model", Map.of("id", "configured"),
                "instructions", "Review carefully.", "skills", skills,
                "mcp_servers", List.of(Map.of("server_id", "docs", "server_revision", 1, "definition_digest", "b".repeat(64))),
                "hook_catalog", Map.of("catalog_id", "review", "catalog_revision", 2, "definition_digest", "c".repeat(64))));
        JdbcManagedSessionStore resources = mock(JdbcManagedSessionStore.class);
        when(resources.publishAgentInstructions("tenant-a", "workspace-a", SESSION_ID, "Review carefully."))
                .thenReturn(new ToolResultResourceRef("instructions", "managed-agent-instructions", 1, 100, "e".repeat(64)));
        when(resources.publishAgentSkills("tenant-a", "workspace-a", SESSION_ID, skills))
                .thenReturn(new ToolResultResourceRef("skills", "managed-agent-skills", 1, 100, "d".repeat(64)));
        JdbcManagedActionStore actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant-a", SESSION_ID)).thenReturn("default");
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(BOOT_ID);
        QwenHostedHarnessConnector connector = new QwenHostedHarnessConnector(properties(), sessions(),
                mock(JdbcWorkspaceExecutionStore.class), actions, definitions, resources);
        ReflectionTestUtils.setField(connector, "client", client);
        ReflectionTestUtils.invokeMethod(connector, "create", session, false, false);
        ReflectionTestUtils.invokeMethod(connector, "load", session, false, false, false);
        ArgumentCaptor<CreateHarnessSession> creates = ArgumentCaptor.forClass(CreateHarnessSession.class);
        verify(client).createSession(creates.capture());
        ArgumentCaptor<LoadHarnessSession> loads = ArgumentCaptor.forClass(LoadHarnessSession.class);
        verify(client).loadSession(loads.capture());
        Map<String, Object> created = ReflectionTestUtils.invokeMethod(creates.getValue(), "toJson");
        Map<String, Object> loaded = ReflectionTestUtils.invokeMethod(loads.getValue(), "toJson");
        Map<String, Object> identity = Map.of("agentId", session.agentId(), "revision", "2", "digest", "a".repeat(64));
        assertThat(loaded).containsEntry("agentDefinition", identity);
        assertThat(created).containsEntry("mcpServers", List.of(Map.of("serverId", "docs", "serverRevision", 1L,
                "definitionDigest", "b".repeat(64)))).containsEntry("hookCatalog", Map.of("catalogId", "review",
                        "catalogRevision", 2L, "definitionDigest", "c".repeat(64)));
        assertThat(loaded).containsEntry("mcpServers", created.get("mcpServers"))
                .containsEntry("hookCatalog", created.get("hookCatalog"));
        assertThat(new ObjectMapper().valueToTree(created).at("/agentDefinition/skillsRef/kind").asText())
                .isEqualTo("managed-agent-skills");
        assertThat(new ObjectMapper().valueToTree(created).at("/agentDefinition/model/id").asText())
                .isEqualTo("configured");
        assertThat(new ObjectMapper().valueToTree(created).at("/agentDefinition/instructionsRef/kind").asText())
                .isEqualTo("managed-agent-instructions");
        verify(resources, times(1)).publishAgentInstructions("tenant-a", "workspace-a", SESSION_ID, "Review carefully.");
        verify(resources, times(1)).publishAgentSkills("tenant-a", "workspace-a", SESSION_ID, skills);
        verify(definitions, times(2)).pinnedContent(session);
    }

    private static ManagedAgentProperties properties() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest("sha256:"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        properties.getSessionStore().setWorkspaceId("workspace-a");
        properties.getSessionStore().setWriterLeaseDuration(
                Duration.ofSeconds(60));
        return properties;
    }

    private static AgentStateStore sessions() {
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", SESSION_ID)).thenReturn(
                new SessionRecord("tenant-a", SESSION_ID, "qwen-code", null,
                        "ACTIVE", null, null, 0, 0, 1, 1, null, 1));
        return sessions;
    }
}
