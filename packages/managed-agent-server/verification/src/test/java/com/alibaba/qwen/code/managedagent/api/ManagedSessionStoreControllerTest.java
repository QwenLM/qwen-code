package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitBatchRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.contracts.session.TurnSettings;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionResourceObjects;
import com.alibaba.qwen.code.managedagent.persistence.JdbcShellEnvironmentStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTurnSettingsStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedNativeJournalSnapshots;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Message;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.dao.DeadlockLoserDataAccessException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.sql.SQLException;
import java.time.Duration;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedSessionStoreControllerTest {
    private final JdbcManagedSessionStore store = mock(JdbcManagedSessionStore.class);
    private final JdbcManagedUserMessageStore userMessages = mock(JdbcManagedUserMessageStore.class);
    private final JdbcSessionResourceObjects resourceObjects = mock(JdbcSessionResourceObjects.class);
    private final JdbcShellEnvironmentStore shellEnvironments = mock(JdbcShellEnvironmentStore.class);
    private final JdbcTurnSettingsStore turnSettings = mock(JdbcTurnSettingsStore.class);
    private final ManagedSessionStoreController controller = new ManagedSessionStoreController(
            store, userMessages,
            mock(ManagedNativeJournalSnapshots.class), resourceObjects);

    // Both writer endpoints advertise: the Harness client replaces its grant
    // capabilities on every renewal.
    @Test
    void advertisesIndependentCapabilitiesOnAcquireAndRenew() {
        WriterGrant grant = new WriterGrant(1, 2, 3, 4, null, 0, false);
        when(store.acquireWriter(any(), any(), any(), any(), any())).thenReturn(grant);
        when(store.renewWriter(any(), any(), any(), any(), any())).thenReturn(grant);
        ReflectionTestUtils.setField(controller, "wakeDispatch", true);
        ReflectionTestUtils.setField(controller, "runtimeObservation", true);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getActionParking().setEnabled(true);
        properties.getActionParking().setIdleDelay(Duration.ofSeconds(30));
        controller.configureProperties(properties);
        TenantContext tenant = new TenantContext("tenant", "actor");

        for (WriterGrant advertised : List.of(
                controller.acquire(tenant, "session", "token", null, new HttpHeaders()),
                controller.renew(tenant, "session", "token", null, new HttpHeaders()))) {
            assertThat(advertised.wakeDispatch()).isTrue();
            assertThat(advertised.runtimeObservation()).isTrue();
            assertThat(advertised.actionParking()).isTrue();
            assertThat(advertised.backgroundActionParking()).isTrue();
            assertThat(advertised.wakeActionParking()).isTrue();
            assertThat(advertised.suspensionPlacementRelease()).isTrue();
            assertThat(advertised.stepHandOver()).isTrue();
            assertThat(advertised.ephemeralTextDeltas()).isTrue();
            assertThat(advertised.commitBatches()).isTrue();
            assertThat(advertised.extendedCommitBatches()).isTrue();
            assertThat(advertised.actionParkIdleMs()).isEqualTo(30_000L);
        }
        properties.getActionParking().setEnabled(false);
        WriterGrant withoutParking = controller.acquire(tenant, "session", "token", null, new HttpHeaders());
        assertThat(withoutParking.actionParking()).isFalse();
        assertThat(withoutParking.actionParkIdleMs()).isNull();
        ReflectionTestUtils.setField(controller, "wakeDispatch", false);
        WriterGrant withoutWakes = controller.acquire(tenant, "session", "token", null, new HttpHeaders());
        assertThat(withoutWakes.suspensionPlacementRelease()).isFalse();
        assertThat(withoutWakes.stepHandOver()).isFalse();
        assertThat(grant.wakeDispatch()).isFalse();
        assertThat(grant.runtimeObservation()).isFalse();
        assertThat(grant.actionParking()).isFalse();
        assertThat(grant.backgroundActionParking()).isFalse();
        assertThat(grant.wakeActionParking()).isFalse();
        assertThat(grant.suspensionPlacementRelease()).isFalse();
        assertThat(grant.ephemeralTextDeltas()).isFalse();
        assertThat(grant.commitBatches()).isFalse();
        assertThat(grant.extendedCommitBatches()).isFalse();
        assertThat(grant.actionParkIdleMs()).isNull();
        assertThat(grant.bootLease()).isFalse();

        // The store sets the boot lease per writer; every capability the controller adds keeps it.
        properties.getActionParking().setEnabled(true);
        ReflectionTestUtils.setField(controller, "wakeDispatch", true);
        when(store.renewWriter(any(), any(), any(), any(), any())).thenReturn(grant.withBootLease());
        assertThat(controller.renew(tenant, "session", "token", null, new HttpHeaders()).bootLease()).isTrue();
        assertThat(controller.acquire(tenant, "session", "token", null, new HttpHeaders()).bootLease()).isFalse();

        assertThat(controller.acquire(tenant, "session", "token", null, new HttpHeaders())
                .sessionResourceObjects()).isFalse();
        when(resourceObjects.isEnabled()).thenReturn(true);
        for (WriterGrant advertised : List.of(
                controller.acquire(tenant, "session", "token", null, new HttpHeaders()),
                controller.renew(tenant, "session", "token", null, new HttpHeaders()))) {
            assertThat(advertised.sessionResourceObjects()).isTrue();
        }
        assertThat(grant.sessionResourceObjects()).isFalse();

        ReflectionTestUtils.setField(controller, "shellEnvironments", shellEnvironments);
        assertThat(controller.renew(tenant, "session", "token", null, new HttpHeaders()).shellEnvironment()).isFalse();
        when(shellEnvironments.enabled()).thenReturn(true);
        assertThat(controller.renew(tenant, "session", "token", null, new HttpHeaders()).shellEnvironment()).isTrue();
        ReflectionTestUtils.setField(controller, "turnSettings", turnSettings);
        var withoutHostSettings = controller.renew(tenant, "session", "token", null, new HttpHeaders());
        assertThat(withoutHostSettings.turnSettings()).isFalse();
        assertThat(withoutHostSettings.wakeModelSelection()).isTrue();
        when(turnSettings.enabled()).thenReturn(true);
        assertThat(controller.renew(tenant, "session", "token", null, new HttpHeaders()).turnSettings()).isTrue();
    }

    @Test
    void theShellEnvironmentOfAWakeNeedsTheCurrentWriter() throws Exception {
        ReflectionTestUtils.setField(controller, "shellEnvironments", shellEnvironments);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller)
                .setCustomArgumentResolvers(new TenantContextArgumentResolver()).build();
        Function<String, MockHttpServletRequestBuilder> query = content ->
                post("/internal/managed-session-store/v1/sessions/session/shell-environment:query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor"))
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, "token")
                        .contentType(MediaType.APPLICATION_JSON).content(content);
        String body = "{\"workspaceId\":\"ws\",\"writerId\":\"writer\",\"writerGeneration\":3,\"inputId\":\"loop:1\"}";
        when(shellEnvironments.bindWake(eq("tenant"), eq("session"), eq("loop:1"), any())).thenAnswer(call -> {
            call.<Runnable>getArgument(3).run();
            return Map.of("PROJECT_ID", "alpha");
        });
        mvc.perform(query.apply(body)).andExpect(status().isOk())
                .andExpect(jsonPath("$.PROJECT_ID").value("alpha"));
        var owner = ArgumentCaptor.forClass(AuthorizeLifecycleRequest.class);
        verify(store).authorizeOrdinary(eq("tenant"), eq("session"), eq("token"), owner.capture());
        assertThat(owner.getValue().writerId()).isEqualTo("writer");
        assertThat(owner.getValue().writerGeneration()).isEqualTo(3);

        for (String invalid : List.of(body.replace("loop:1", ""), body.replace(":3", ":0"))) {
            mvc.perform(query.apply(invalid)).andExpect(status().isBadRequest());
        }
    }

    @Test
    void theSettingsOfAWakeNeedTheCurrentWriterAndLeaveOutWhatIsNotSet() throws Exception {
        ReflectionTestUtils.setField(controller, "turnSettings", turnSettings);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller)
                .setCustomArgumentResolvers(new TenantContextArgumentResolver()).build();
        Function<String, MockHttpServletRequestBuilder> query = content ->
                post("/internal/managed-session-store/v1/sessions/session/turn-settings:query")
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor"))
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, "token")
                        .contentType(MediaType.APPLICATION_JSON).content(content);
        String body = "{\"workspaceId\":\"ws\",\"writerId\":\"writer\",\"writerGeneration\":3,\"inputId\":\"loop:1\"}";
        when(turnSettings.bindWake(eq("tenant"), eq("session"), eq("loop:1"), eq(false), any())).thenAnswer(call -> {
            call.<Runnable>getArgument(4).run();
            return new TurnSettings(Collections.singletonMap("REGION", null), null, List.of("export"), null, null);
        }).thenReturn(new TurnSettings(null, new ToolResultResourceRef("host-instructions-a",
                "managed-host-instructions", 1, 5, "a".repeat(64)), null, null, null));
        // A null value removes the variable from the child, so it must reach the Harness.
        mvc.perform(query.apply(body)).andExpect(status().isOk())
                .andExpect(content().json("{\"shellEnvironment\":{\"REGION\":null},\"disabledSkills\":[\"export\"]}", true));
        var owner = ArgumentCaptor.forClass(AuthorizeLifecycleRequest.class);
        verify(store).authorizeOrdinary(eq("tenant"), eq("session"), eq("token"), owner.capture());
        assertThat(owner.getValue().writerId()).isEqualTo("writer");
        assertThat(owner.getValue().writerGeneration()).isEqualTo(3);
        mvc.perform(query.apply(body)).andExpect(status().isOk())
                .andExpect(content().json("{\"hostInstructionsRef\":{\"resourceId\":\"host-instructions-a\","
                        + "\"kind\":\"managed-host-instructions\",\"schemaVersion\":1,\"byteLength\":5,"
                        + "\"digest\":\"" + "a".repeat(64) + "\"}}", true));
        when(turnSettings.bindWake(eq("tenant"), eq("session"), eq("loop:1"), eq(true), any())).thenReturn(
                new TurnSettings(null, null, null, Map.of("modelId", "model-b", "revision", 2), null),
                new TurnSettings(null, null, null, null, true));
        String withModel = body.replace("}", ",\"modelSelection\":true}");
        mvc.perform(query.apply(withModel)).andExpect(status().isOk())
                .andExpect(content().json("{\"modelSelection\":{\"modelId\":\"model-b\",\"revision\":2}}", true));
        mvc.perform(query.apply(withModel)).andExpect(status().isOk())
                .andExpect(content().json("{\"modelUnavailable\":true}", true));

        for (String invalid : List.of(body.replace("loop:1", ""), body.replace(":3", ":0"))) {
            mvc.perform(query.apply(invalid)).andExpect(status().isBadRequest());
        }
    }

    @Test
    void commitRetriesDeadlockVictimsOutsideTransaction() {
        var receipt = new CommitReceipt(2, "tx-1", "cmd-1", "commitMessage", 1, 1, 1, "a".repeat(64), false);
        var deadlock = new DeadlockLoserDataAccessException("deadlock", new SQLException("deadlock", "40001", 1213));
        when(store.commit(any(), any(), any(), any(), any()))
                .thenThrow(deadlock)
                .thenThrow(deadlock)
                .thenReturn(receipt);

        var actual = controller.commit(new TenantContext("tenant", "actor"), "session", "token", null, new HttpHeaders());

        assertThat(actual).isSameAs(receipt);
        verify(store, times(3)).commit(any(), any(), any(), any(), any());
    }

    @Test
    void commitBatchRetriesDeadlockVictimsAndRefusesLifecycleAuthority() {
        var receipt = new CommitReceipt(2, "tx-1", "cmd-1", "commitMessage", 1, 1, 1, "a".repeat(64), false);
        var deadlock = new DeadlockLoserDataAccessException("deadlock", new SQLException("deadlock", "40001", 1213));
        when(store.commitBatch(any(), any(), any(), any()))
                .thenThrow(deadlock)
                .thenReturn(List.of(receipt));
        var request = new CommitBatchRequest(List.of(sampleCommitTransaction()));

        assertThat(controller.commitBatch(new TenantContext("tenant", "actor"), "session", "token", request,
                new HttpHeaders())).containsExactly(receipt);
        verify(store, times(2)).commitBatch(any(), any(), any(), any());

        var lifecycle = new HttpHeaders();
        lifecycle.add(RuntimeLifecycleAuthority.OPERATION_HEADER, "operation-1");
        lifecycle.add(RuntimeLifecycleAuthority.GENERATION_HEADER, "1");
        assertThatThrownBy(() -> controller.commitBatch(new TenantContext("tenant", "actor"), "session", "token",
                request, lifecycle))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        verify(store, times(2)).commitBatch(any(), any(), any(), any());
    }

    @Test
    void commitBatchWebValidationAcceptsSingleTransactionAndRejectsEmptyOrOversizedBatches() throws Exception {
        var receipt = new CommitReceipt(2, "tx-1", "cmd-1", "commitMessage", 1, 1, 1, "a".repeat(64), false);
        var entry = sampleCommitTransaction();
        when(store.commitBatch(eq("tenant"), eq("session"), eq("token"), eq(List.of(entry))))
                .thenReturn(List.of(receipt));
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller)
                .setControllerAdvice(new ApiExceptionHandler())
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .build();
        ObjectMapper json = new ObjectMapper();
        String url = "/internal/managed-session-store/v1/sessions/session/transactions:commit-batch";

        mvc.perform(post(url)
                        .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor"))
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, "token")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsString(new CommitBatchRequest(List.of(entry)))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].journalRevision").value(2))
                .andExpect(jsonPath("$[0].transactionId").value("tx-1"));
        verify(store, times(1)).commitBatch("tenant", "session", "token", List.of(entry));

        for (List<CommitTransactionRequest> invalid : List.of(
                List.<CommitTransactionRequest>of(),
                Collections.nCopies(ManagedSessionStoreModels.MAX_BATCH_TRANSACTIONS + 1, entry))) {
            mvc.perform(post(url)
                            .requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", "actor"))
                            .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, "token")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(json.writeValueAsString(new CommitBatchRequest(invalid))))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        }
        verify(store, times(1)).commitBatch(any(), any(), any(), any());
    }

    private static CommitTransactionRequest sampleCommitTransaction() {
        String digest = "a".repeat(64);
        return new CommitTransactionRequest("workspace", "writer", 1, 1, 0,
                "tx-1", "commitMessage", "cmd-1", digest, 1, 1, 1, digest, digest, digest,
                1, null, 1, "e30=", digest, List.of());
    }

    @Test
    void commitBoundsDeadlockRetriesAndPropagatesNonDeadlockLockFailures() {
        var deadlock = new DeadlockLoserDataAccessException("deadlock", new SQLException("deadlock", "40001", 1213));
        when(store.commit(any(), any(), any(), any(), any())).thenThrow(deadlock);

        assertThatThrownBy(() -> controller.commit(new TenantContext("tenant", "actor"), "session", "token", null, new HttpHeaders()))
                .isSameAs(deadlock);
        verify(store, times(3)).commit(any(), any(), any(), any(), any());

        var lockWait = new CannotAcquireLockException("lock wait", new SQLException("lock wait", "HY000", 1205));
        doThrow(lockWait).when(store).commit(any(), any(), any(), any(), any());
        assertThatThrownBy(() -> controller.commit(new TenantContext("tenant", "actor"), "session", "token", null, new HttpHeaders()))
                .isSameAs(lockWait);
        verify(store, times(4)).commit(any(), any(), any(), any(), any());
    }

    @Test
    void commitDoesNotRetryDeadlocksInsideAnActiveTransaction() {
        var deadlock = new DeadlockLoserDataAccessException("deadlock", new SQLException("deadlock", "40001", 1213));
        when(store.commit(any(), any(), any(), any(), any())).thenThrow(deadlock);

        TransactionSynchronizationManager.setActualTransactionActive(true);
        try {
            assertThatThrownBy(() -> controller.commit(new TenantContext("tenant", "actor"), "session", "token", null, new HttpHeaders()))
                    .isSameAs(deadlock);
        } finally {
            TransactionSynchronizationManager.setActualTransactionActive(false);
        }
        verify(store, times(1)).commit(any(), any(), any(), any(), any());
    }

    @Test
    void publishToolResultRetriesDeadlockVictimsOutsideTransaction() {
        var ref = new ToolResultResourceRef("res-1", "managed-tool-result-content", 1, 10, "a".repeat(64));
        var deadlock = new DeadlockLoserDataAccessException("deadlock", new SQLException("deadlock", "40001", 1213));
        when(store.publishToolResult(any(), any(), any(), any(), any()))
                .thenThrow(deadlock)
                .thenReturn(ref);

        var actual = controller.publishToolResult(new TenantContext("tenant", "actor"), "session", "token", null, new HttpHeaders());

        assertThat(actual).isSameAs(ref);
        verify(store, times(2)).publishToolResult(any(), any(), any(), any(), any());
    }

    @Test
    void authorizeOrdinaryRoutesNullKindToLockFreeReadOnlyAndKeepsExplicitKindsLocked() {
        var tenant = new TenantContext("tenant", "actor");
        var plain = new AuthorizeLifecycleRequest("workspace", "writer", 1, null);
        var legacyClose = new AuthorizeLifecycleRequest("workspace", "writer", 1, "legacy-close");
        var configuration = new AuthorizeLifecycleRequest("workspace", "writer", 1,
                "configuration:11111111-2222-4333-8444-555555555555");

        assertThat(controller.authorizeOrdinary(tenant, "session", "token", plain))
                .containsEntry("authorized", true);
        verify(store).authorizeOrdinaryReadOnly("tenant", "session", "token", plain);

        assertThat(controller.authorizeOrdinary(tenant, "session", "token", legacyClose))
                .containsEntry("authorized", true);
        verify(store).authorizeOrdinary("tenant", "session", "token", legacyClose);

        assertThat(controller.authorizeOrdinary(tenant, "session", "token", configuration))
                .containsEntry("authorized", true);
        verify(store).authorizeOrdinary("tenant", "session", "token", configuration);
    }

    @Test
    void claimAnswersAnEmptyQueueFromTheLockFreeCheckAndOtherwiseTakesTheLockedClaim() {
        var tenant = new TenantContext("tenant", "actor");
        var owner = new AuthorizeLifecycleRequest("workspace", "writer", 1, null);
        var request = new ManagedSessionStoreController.QueueClaim("workspace", "writer", 1, "prompt", false);
        when(store.ordinaryClaimFindsNothing("tenant", "session", "token", owner)).thenReturn(true);
        assertThat(controller.claimUserMessages(tenant, "session", "token", request)).isEqualTo(List.of());
        verifyNoInteractions(userMessages);

        when(store.ordinaryClaimFindsNothing("tenant", "session", "token", owner)).thenReturn(false);
        when(store.authorizeOrdinaryStatus("tenant", "session", "token", owner)).thenReturn("ACTIVE");
        var claimed = new Message("message", 1, 1, "claimed", List.of(), null);
        when(userMessages.claimAuthorized(eq("tenant"), eq("session"), any(), eq("prompt"), eq(false)))
                .thenAnswer(call -> {
                    assertThat(call.<Supplier<String>>getArgument(2).get()).isEqualTo("ACTIVE");
                    return List.of(claimed);
                });
        assertThat(controller.claimUserMessages(tenant, "session", "token", request)).isEqualTo(List.of(claimed));
        verify(userMessages).claimAuthorized(eq("tenant"), eq("session"), any(), eq("prompt"), eq(false));
        verify(store).authorizeOrdinaryStatus("tenant", "session", "token", owner);
    }

    @Test
    void claimRouteOpensNoTransactionOfItsOwn() throws Exception {
        var route = ManagedSessionStoreController.class.getMethod("claimUserMessages", TenantContext.class,
                String.class, String.class, ManagedSessionStoreController.QueueClaim.class);
        assertThat(new AnnotationTransactionAttributeSource()
                .getTransactionAttribute(route, ManagedSessionStoreController.class)).isNull();
    }
}
