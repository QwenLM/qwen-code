package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.channel.ManagedChannelService;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ResendResponse;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.ChannelDeliveryBatchRetryResult;
import com.alibaba.qwen.code.managedagent.contracts.status.ManagedStatusModels.ChannelDeliveryRetryResult;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.ChannelDeliveryRow;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.ChannelTargetRow;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.DeliveryRetryReceipt;
import com.alibaba.qwen.code.managedagent.contracts.status.StatusQueryStore.ReadableWorkspaceRow;
import com.alibaba.qwen.code.managedagent.contracts.status.TenantQuotaStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.ObjectProvider;

import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedStatusRetryReceiptTest {
    @Test
    void reusesTheSameResendKeyWhenReceiptCompletionFailsAfterResend() {
        String tenantId = "tenant-retry";
        String actorId = "operator-retry";
        String channelId = "ch-retry";
        String deliveryId = "delivery-retry";
        String workspaceId = "ws-retry";
        String idempotencyKey = "retry-key-1";

        StatusQueryStore store = mock(StatusQueryStore.class);
        when(store.listReadableWorkspaces(tenantId, actorId, workspaceId))
                .thenReturn(List.of(new ReadableWorkspaceRow(
                        workspaceId, "Retry WS", "ACTIVE", "LOCAL", "REGISTERED",
                        WorkspaceAccess.OPERATOR)));
        when(store.findChannelTarget(tenantId, channelId))
                .thenReturn(Optional.of(new ChannelTargetRow(channelId, workspaceId, "CONNECTED")));
        when(store.findChannelDelivery(tenantId, channelId, deliveryId))
                .thenReturn(Optional.of(new ChannelDeliveryRow(
                        channelId, deliveryId, "sess-retry", "seg-0", 0, 1,
                        "rejected", "{}", 123L)));
        when(store.isSessionHiddenByOwnerOnly(tenantId, "sess-retry", actorId))
                .thenReturn(false);
        String requestDigest = ManagedSchemaKeys.key(
                "status-delivery-retry", tenantId, channelId, deliveryId);
        when(store.findDeliveryRetryReceipt(tenantId, channelId, idempotencyKey))
                .thenReturn(
                        Optional.empty(),
                        Optional.of(new DeliveryRetryReceipt(
                                requestDigest, null, "PENDING", actorId)));
        when(store.tryReserveDeliveryRetryReceipt(
                eq(tenantId), eq(actorId), eq(channelId), eq(idempotencyKey),
                anyString(), isNull(), anyLong())).thenReturn(true);
        doThrow(new RuntimeException("receipt update failed"))
                .doNothing()
                .when(store).completeDeliveryRetryReceipt(
                        eq(tenantId), eq(channelId), eq(idempotencyKey),
                        anyString(), anyLong());

        ManagedChannelService channelService = mock(ManagedChannelService.class);
        when(channelService.resend(eq(tenantId), eq(channelId), eq(deliveryId), anyString()))
                .thenAnswer(invocation -> {
                    String key = invocation.getArgument(3);
                    return new ResendResponse(
                            deliveryId + ":stable-" + key, deliveryId, true, null);
                });
        ManagedAgentSettings settings = mock(ManagedAgentSettings.class);
        ManagedAgentSettings.Harness harness = mock(ManagedAgentSettings.Harness.class);
        when(settings.getHarness()).thenReturn(harness);
        when(harness.isEnabled()).thenReturn(true);
        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedChannelService> provider = mock(ObjectProvider.class);
        when(provider.getIfAvailable()).thenReturn(channelService);

        ManagedStatusService service = new ManagedStatusService(
                store, mock(TenantQuotaStore.class), settings, provider);

        assertThatThrownBy(() -> service.retryChannelDelivery(
                new TenantContext(tenantId, actorId), channelId, deliveryId, idempotencyKey))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(500);
                    assertThat(ex.getCode()).isEqualTo("delivery_retry_failed");
                });

        var second = service.retryChannelDelivery(
                new TenantContext(tenantId, actorId), channelId, deliveryId, idempotencyKey);
        assertThat(second.deliveryId()).isEqualTo(deliveryId);
        assertThat(second.resentDeliveryId()).isEqualTo(deliveryId + ":stable-" + idempotencyKey);

        ArgumentCaptor<String> resendKeys = ArgumentCaptor.forClass(String.class);
        verify(channelService, times(2)).resend(
                eq(tenantId), eq(channelId), eq(deliveryId), resendKeys.capture());
        assertThat(resendKeys.getAllValues()).containsExactly(idempotencyKey, idempotencyKey);
        ArgumentCaptor<String> resultJsons = ArgumentCaptor.forClass(String.class);
        verify(store, times(2)).completeDeliveryRetryReceipt(
                eq(tenantId), eq(channelId), eq(idempotencyKey),
                resultJsons.capture(), anyLong());
        for (String resultJson : resultJsons.getAllValues()) {
            assertThat(resultJson).contains(
                    "\"channelId\":\"ch-retry\"",
                    "\"deliveryId\":\"delivery-retry\"",
                    "\"resentDeliveryId\":\"delivery-retry:stable-retry-key-1\"",
                    "\"state\":\"planned\"",
                    "\"replayed\":false");
        }
        verify(store, times(1)).tryReserveDeliveryRetryReceipt(
                eq(tenantId), eq(actorId), eq(channelId), eq(idempotencyKey),
                anyString(), isNull(), anyLong());
        verify(store, never()).deletePendingDeliveryRetryReceipt(
                anyString(), anyString(), anyString());
    }

    @Test
    void replaysCompletedReceiptByParsingStoredResultJson() {
        String tenantId = "tenant-replay";
        String actorId = "operator-replay";
        String channelId = "ch-replay";
        String deliveryId = "delivery-replay";
        String workspaceId = "ws-replay";
        String idempotencyKey = "retry-replay";
        String requestDigest = ManagedSchemaKeys.key(
                "status-delivery-retry", tenantId, channelId, deliveryId);
        String storedResult = "{\"channelId\":\"ch-replay\",\"deliveryId\":\"delivery-replay\","
                + "\"resentDeliveryId\":\"delivery-replay:resent\","
                + "\"state\":\"resending\",\"replayed\":false}";

        StatusQueryStore store = mock(StatusQueryStore.class);
        when(store.listReadableWorkspaces(tenantId, actorId, workspaceId))
                .thenReturn(List.of(new ReadableWorkspaceRow(
                        workspaceId, "Replay WS", "ACTIVE", "LOCAL", "REGISTERED",
                        WorkspaceAccess.OPERATOR)));
        when(store.findChannelTarget(tenantId, channelId))
                .thenReturn(Optional.of(new ChannelTargetRow(channelId, workspaceId, "CONNECTED")));
        when(store.findChannelDelivery(tenantId, channelId, deliveryId))
                .thenReturn(Optional.of(new ChannelDeliveryRow(
                        channelId, deliveryId, "sess-replay", "seg-0", 0, 1,
                        "rejected", "{}", 123L)));
        when(store.isSessionHiddenByOwnerOnly(tenantId, "sess-replay", actorId))
                .thenReturn(false);
        when(store.findDeliveryRetryReceipt(tenantId, channelId, idempotencyKey))
                .thenReturn(Optional.of(new DeliveryRetryReceipt(
                        requestDigest, storedResult, "COMPLETED", actorId)));

        ManagedAgentSettings settings = mock(ManagedAgentSettings.class);
        ManagedAgentSettings.Harness harness = mock(ManagedAgentSettings.Harness.class);
        when(settings.getHarness()).thenReturn(harness);
        when(harness.isEnabled()).thenReturn(true);
        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedChannelService> provider = mock(ObjectProvider.class);
        ManagedChannelService channelService = mock(ManagedChannelService.class);
        when(provider.getIfAvailable()).thenReturn(channelService);

        ManagedStatusService service = new ManagedStatusService(
                store, mock(TenantQuotaStore.class), settings, provider);

        ChannelDeliveryRetryResult replayed = service.retryChannelDelivery(
                new TenantContext(tenantId, actorId), channelId, deliveryId, idempotencyKey);
        assertThat(replayed.channelId()).isEqualTo(channelId);
        assertThat(replayed.deliveryId()).isEqualTo(deliveryId);
        assertThat(replayed.resentDeliveryId()).isEqualTo("delivery-replay:resent");
        assertThat(replayed.state()).isEqualTo("resending");
        assertThat(replayed.replayed()).isTrue();
        verify(channelService, never()).resend(anyString(), anyString(), anyString(), anyString());
        verify(store, never()).completeDeliveryRetryReceipt(
                anyString(), anyString(), anyString(), anyString(), anyLong());
    }

    @Test
    void replaysCompletedReceiptStoredWithSnakeCaseNames() {
        String tenantId = "tenant-snake";
        String actorId = "operator-snake";
        String channelId = "ch-snake";
        String deliveryId = "delivery-snake";
        String workspaceId = "ws-snake";
        String idempotencyKey = "retry-snake";
        String requestDigest = ManagedSchemaKeys.key(
                "status-delivery-retry", tenantId, channelId, deliveryId);
        String storedResult = "{\"channel_id\":\"ch-snake\",\"delivery_id\":\"delivery-snake\","
                + "\"resent_delivery_id\":\"delivery-snake:resent\","
                + "\"state\":\"resending\",\"replayed\":false,"
                + "\"legacyField\":\"ignored\"}";

        StatusQueryStore store = mock(StatusQueryStore.class);
        when(store.listReadableWorkspaces(tenantId, actorId, workspaceId))
                .thenReturn(List.of(new ReadableWorkspaceRow(
                        workspaceId, "Snake WS", "ACTIVE", "LOCAL", "REGISTERED",
                        WorkspaceAccess.OPERATOR)));
        when(store.findChannelTarget(tenantId, channelId))
                .thenReturn(Optional.of(new ChannelTargetRow(channelId, workspaceId, "CONNECTED")));
        when(store.findChannelDelivery(tenantId, channelId, deliveryId))
                .thenReturn(Optional.of(new ChannelDeliveryRow(
                        channelId, deliveryId, "sess-snake", "seg-0", 0, 1,
                        "rejected", "{}", 123L)));
        when(store.isSessionHiddenByOwnerOnly(tenantId, "sess-snake", actorId))
                .thenReturn(false);
        when(store.findDeliveryRetryReceipt(tenantId, channelId, idempotencyKey))
                .thenReturn(Optional.of(new DeliveryRetryReceipt(
                        requestDigest, storedResult, "COMPLETED", actorId)));

        ManagedAgentSettings settings = mock(ManagedAgentSettings.class);
        ManagedAgentSettings.Harness harness = mock(ManagedAgentSettings.Harness.class);
        when(settings.getHarness()).thenReturn(harness);
        when(harness.isEnabled()).thenReturn(true);
        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedChannelService> provider = mock(ObjectProvider.class);
        ManagedChannelService channelService = mock(ManagedChannelService.class);
        when(provider.getIfAvailable()).thenReturn(channelService);

        ManagedStatusService service = new ManagedStatusService(
                store, mock(TenantQuotaStore.class), settings, provider);

        ChannelDeliveryRetryResult replayed = service.retryChannelDelivery(
                new TenantContext(tenantId, actorId), channelId, deliveryId, idempotencyKey);
        assertThat(replayed.channelId()).isEqualTo(channelId);
        assertThat(replayed.deliveryId()).isEqualTo(deliveryId);
        assertThat(replayed.resentDeliveryId()).isEqualTo("delivery-snake:resent");
        assertThat(replayed.state()).isEqualTo("resending");
        assertThat(replayed.replayed()).isTrue();
        verify(channelService, never()).resend(anyString(), anyString(), anyString(), anyString());
    }

    @Test
    void replaysCompletedBatchReceiptStoredWithSnakeCaseNames() {
        String tenantId = "tenant-bsnake";
        String actorId = "operator-bsnake";
        String channelId = "ch-bsnake";
        String deliveryId = "delivery-bsnake";
        String workspaceId = "ws-bsnake";
        String idempotencyKey = "batch-snake";
        String requestDigest = ManagedSchemaKeys.key(
                "status-channel-batch-retry", tenantId, channelId, deliveryId);
        String storedResult = "{\"result\":{\"channel_id\":\"ch-bsnake\","
                + "\"delivery_id\":\"delivery-bsnake\","
                + "\"resent_delivery_id\":\"delivery-bsnake:resent\","
                + "\"state\":\"resending\",\"accepted_count\":1,"
                + "\"skipped_count\":1,\"replayed\":false,"
                + "\"legacy_field\":\"ignored\"},"
                + "\"target_delivery_ids\":[\"delivery-bsnake\"]}";

        StatusQueryStore store = mock(StatusQueryStore.class);
        when(store.listReadableWorkspaces(tenantId, actorId, workspaceId))
                .thenReturn(List.of(new ReadableWorkspaceRow(
                        workspaceId, "Batch Snake WS", "ACTIVE", "LOCAL", "REGISTERED",
                        WorkspaceAccess.OPERATOR)));
        when(store.findChannelTarget(tenantId, channelId))
                .thenReturn(Optional.of(new ChannelTargetRow(channelId, workspaceId, "CONNECTED")));
        when(store.findChannelDelivery(tenantId, channelId, deliveryId))
                .thenReturn(Optional.of(new ChannelDeliveryRow(
                        channelId, deliveryId, "sess-bsnake", "seg-0", 0, 1,
                        "rejected", "{}", 123L)));
        when(store.isSessionHiddenByOwnerOnly(tenantId, "sess-bsnake", actorId))
                .thenReturn(false);
        when(store.findDeliveryRetryReceipt(tenantId, channelId, idempotencyKey))
                .thenReturn(Optional.of(new DeliveryRetryReceipt(
                        requestDigest, storedResult, "COMPLETED", actorId)));

        ManagedAgentSettings settings = mock(ManagedAgentSettings.class);
        ManagedAgentSettings.Harness harness = mock(ManagedAgentSettings.Harness.class);
        when(settings.getHarness()).thenReturn(harness);
        when(harness.isEnabled()).thenReturn(true);
        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedChannelService> provider = mock(ObjectProvider.class);
        ManagedChannelService channelService = mock(ManagedChannelService.class);
        when(provider.getIfAvailable()).thenReturn(channelService);

        ManagedStatusService service = new ManagedStatusService(
                store, mock(TenantQuotaStore.class), settings, provider);

        ChannelDeliveryBatchRetryResult replayed = service.retryChannelDeliveries(
                new TenantContext(tenantId, actorId), channelId,
                List.of(deliveryId), idempotencyKey);
        assertThat(replayed.channelId()).isEqualTo(channelId);
        assertThat(replayed.deliveryId()).isEqualTo(deliveryId);
        assertThat(replayed.resentDeliveryId()).isEqualTo("delivery-bsnake:resent");
        assertThat(replayed.state()).isEqualTo("resending");
        assertThat(replayed.acceptedCount()).isEqualTo(1);
        assertThat(replayed.skippedCount()).isEqualTo(1);
        assertThat(replayed.replayed()).isTrue();
        verify(store).isSessionHiddenByOwnerOnly(tenantId, "sess-bsnake", actorId);
        verify(channelService, never()).resend(anyString(), anyString(), anyString(), anyString());
        verify(store, never()).completeDeliveryRetryReceipt(
                anyString(), anyString(), anyString(), anyString(), anyLong());
    }

    @Test
    void legacySnakeBatchReplayRejectsATargetWhoseSessionIsNowHidden() {
        String tenantId = "tenant-bhidden";
        String actorId = "operator-bhidden";
        String channelId = "ch-bhidden";
        String deliveryId = "delivery-bhidden";
        String workspaceId = "ws-bhidden";
        String idempotencyKey = "batch-hidden";
        String requestDigest = ManagedSchemaKeys.key(
                "status-channel-batch-retry", tenantId, channelId, deliveryId);
        String storedResult = "{\"result\":{\"channel_id\":\"ch-bhidden\","
                + "\"delivery_id\":\"delivery-bhidden\","
                + "\"resent_delivery_id\":\"delivery-bhidden:resent\","
                + "\"state\":\"resending\",\"accepted_count\":1,"
                + "\"skipped_count\":0,\"replayed\":false},"
                + "\"target_delivery_ids\":[\"delivery-bhidden\"]}";

        StatusQueryStore store = mock(StatusQueryStore.class);
        when(store.listReadableWorkspaces(tenantId, actorId, workspaceId))
                .thenReturn(List.of(new ReadableWorkspaceRow(
                        workspaceId, "Hidden Batch WS", "ACTIVE", "LOCAL", "REGISTERED",
                        WorkspaceAccess.OPERATOR)));
        when(store.findChannelTarget(tenantId, channelId))
                .thenReturn(Optional.of(new ChannelTargetRow(channelId, workspaceId, "CONNECTED")));
        when(store.findDeliveryRetryReceipt(tenantId, channelId, idempotencyKey))
                .thenReturn(Optional.of(new DeliveryRetryReceipt(
                        requestDigest, storedResult, "COMPLETED", actorId)));
        when(store.findChannelDelivery(tenantId, channelId, deliveryId))
                .thenReturn(Optional.of(new ChannelDeliveryRow(
                        channelId, deliveryId, "sess-bhidden", "seg-0", 0, 1,
                        "rejected", "{}", 123L)));
        when(store.isSessionHiddenByOwnerOnly(tenantId, "sess-bhidden", actorId))
                .thenReturn(true);

        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedChannelService> provider = mock(ObjectProvider.class);
        ManagedStatusService service = new ManagedStatusService(
                store, mock(TenantQuotaStore.class), mock(ManagedAgentSettings.class),
                provider);

        assertThatThrownBy(() -> service.retryChannelDeliveries(
                new TenantContext(tenantId, actorId), channelId,
                List.of(deliveryId), idempotencyKey))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    ManagedAgentException ex = (ManagedAgentException) error;
                    assertThat(ex.getStatus()).isEqualTo(404);
                    assertThat(ex.getCode()).isEqualTo("delivery_not_found");
                });
        verify(store).isSessionHiddenByOwnerOnly(tenantId, "sess-bhidden", actorId);
    }

    @Test
    void legacySnakePendingBatchPlanResumesStoredTargets() {
        String tenantId = "tenant-bpending";
        String actorId = "operator-bpending";
        String channelId = "ch-bpending";
        String deliveryId = "delivery-bpending";
        String workspaceId = "ws-bpending";
        String idempotencyKey = "batch-pending";
        String requestDigest = ManagedSchemaKeys.key(
                "status-channel-batch-retry", tenantId, channelId, deliveryId);
        String storedPlan = "{\"result\":null,"
                + "\"target_delivery_ids\":[\"delivery-bpending\"]}";

        StatusQueryStore store = mock(StatusQueryStore.class);
        when(store.listReadableWorkspaces(tenantId, actorId, workspaceId))
                .thenReturn(List.of(new ReadableWorkspaceRow(
                        workspaceId, "Pending Batch WS", "ACTIVE", "LOCAL", "REGISTERED",
                        WorkspaceAccess.OPERATOR)));
        when(store.findChannelTarget(tenantId, channelId))
                .thenReturn(Optional.of(new ChannelTargetRow(channelId, workspaceId, "CONNECTED")));
        when(store.findChannelDelivery(tenantId, channelId, deliveryId))
                .thenReturn(Optional.of(new ChannelDeliveryRow(
                        channelId, deliveryId, "sess-bpending", "seg-0", 0, 1,
                        "rejected", "{}", 123L)));
        when(store.isSessionHiddenByOwnerOnly(tenantId, "sess-bpending", actorId))
                .thenReturn(false);
        when(store.findDeliveryRetryReceipt(tenantId, channelId, idempotencyKey))
                .thenReturn(Optional.of(new DeliveryRetryReceipt(
                        requestDigest, storedPlan, "PENDING", actorId)));
        when(store.tryReserveDeliveryRetryReceipt(
                eq(tenantId), eq(actorId), eq(channelId), anyString(),
                anyString(), isNull(), anyLong())).thenReturn(true);

        ManagedAgentSettings settings = mock(ManagedAgentSettings.class);
        ManagedAgentSettings.Harness harness = mock(ManagedAgentSettings.Harness.class);
        when(settings.getHarness()).thenReturn(harness);
        when(harness.isEnabled()).thenReturn(true);
        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedChannelService> provider = mock(ObjectProvider.class);
        ManagedChannelService channelService = mock(ManagedChannelService.class);
        when(channelService.resend(eq(tenantId), eq(channelId), eq(deliveryId), anyString()))
                .thenAnswer(invocation -> new ResendResponse(
                        deliveryId + ":resent", deliveryId, true, null));
        when(provider.getIfAvailable()).thenReturn(channelService);

        ManagedStatusService service = new ManagedStatusService(
                store, mock(TenantQuotaStore.class), settings, provider);

        ChannelDeliveryBatchRetryResult resumed = service.retryChannelDeliveries(
                new TenantContext(tenantId, actorId), channelId,
                List.of(deliveryId), idempotencyKey);
        assertThat(resumed.channelId()).isEqualTo(channelId);
        assertThat(resumed.deliveryId()).isEqualTo(deliveryId);
        assertThat(resumed.resentDeliveryId()).isEqualTo(deliveryId + ":resent");
        assertThat(resumed.state()).isEqualTo("planned");
        assertThat(resumed.acceptedCount()).isEqualTo(1);
        assertThat(resumed.skippedCount()).isEqualTo(0);
        assertThat(resumed.replayed()).isFalse();
        verify(channelService, times(1)).resend(
                eq(tenantId), eq(channelId), eq(deliveryId), anyString());
    }

    @Test
    void keepsPendingReceiptForUncertainHostedFailureAndRecoversAfterLateDelivery() {
        String tenantId = "tenant-uncertain";
        String actorId = "operator-uncertain";
        String channelId = "ch-uncertain";
        String deliveryId = "delivery-uncertain";
        String workspaceId = "ws-uncertain";
        String idempotencyKey = "retry-uncertain";
        String requestDigest = ManagedSchemaKeys.key(
                "status-delivery-retry", tenantId, channelId, deliveryId);
        ChannelDeliveryRow unknownRow = new ChannelDeliveryRow(
                channelId, deliveryId, "sess-uncertain", "seg-0", 0, 1,
                "unknown", "{}", 123L);
        ChannelDeliveryRow deliveredRow = new ChannelDeliveryRow(
                channelId, deliveryId, "sess-uncertain", "seg-0", 0, 1,
                "delivered", "{}", 123L);

        StatusQueryStore store = mock(StatusQueryStore.class);
        when(store.listReadableWorkspaces(tenantId, actorId, workspaceId))
                .thenReturn(List.of(new ReadableWorkspaceRow(
                        workspaceId, "Uncertain WS", "ACTIVE", "LOCAL", "REGISTERED",
                        WorkspaceAccess.OPERATOR)));
        when(store.findChannelTarget(tenantId, channelId))
                .thenReturn(Optional.of(new ChannelTargetRow(channelId, workspaceId, "CONNECTED")));
        when(store.findChannelDelivery(tenantId, channelId, deliveryId))
                .thenReturn(Optional.of(unknownRow), Optional.of(deliveredRow));
        when(store.isSessionHiddenByOwnerOnly(tenantId, "sess-uncertain", actorId))
                .thenReturn(false);
        when(store.findDeliveryRetryReceipt(tenantId, channelId, idempotencyKey))
                .thenReturn(
                        Optional.empty(),
                        Optional.of(new DeliveryRetryReceipt(
                                requestDigest, null, "PENDING", actorId)));
        when(store.tryReserveDeliveryRetryReceipt(
                eq(tenantId), eq(actorId), eq(channelId), eq(idempotencyKey),
                anyString(), isNull(), anyLong())).thenReturn(true);

        ManagedChannelService channelService = mock(ManagedChannelService.class);
        when(channelService.resend(eq(tenantId), eq(channelId), eq(deliveryId), anyString()))
                .thenThrow(new ManagedAgentException(
                        503, "channel_operation_failed", "Harness connection dropped."))
                .thenReturn(new ResendResponse(
                        deliveryId + ":stable-" + idempotencyKey, deliveryId, true, null));
        ManagedAgentSettings settings = mock(ManagedAgentSettings.class);
        ManagedAgentSettings.Harness harness = mock(ManagedAgentSettings.Harness.class);
        when(settings.getHarness()).thenReturn(harness);
        when(harness.isEnabled()).thenReturn(true);
        @SuppressWarnings("unchecked")
        ObjectProvider<ManagedChannelService> provider = mock(ObjectProvider.class);
        when(provider.getIfAvailable()).thenReturn(channelService);

        ManagedStatusService service = new ManagedStatusService(
                store, mock(TenantQuotaStore.class), settings, provider);

        assertThatThrownBy(() -> service.retryChannelDelivery(
                new TenantContext(tenantId, actorId), channelId, deliveryId, idempotencyKey))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getStatus())
                        .isEqualTo(503));
        verify(store, never()).deletePendingDeliveryRetryReceipt(
                anyString(), anyString(), anyString());
        verify(store, never()).completeDeliveryRetryReceipt(
                anyString(), anyString(), anyString(), anyString(), anyLong());

        ChannelDeliveryRetryResult recovered = service.retryChannelDelivery(
                new TenantContext(tenantId, actorId), channelId, deliveryId, idempotencyKey);
        assertThat(recovered.resentDeliveryId())
                .isEqualTo(deliveryId + ":stable-" + idempotencyKey);
        assertThat(recovered.replayed()).isFalse();
        ArgumentCaptor<String> resendKeys = ArgumentCaptor.forClass(String.class);
        verify(channelService, times(2)).resend(
                eq(tenantId), eq(channelId), eq(deliveryId), resendKeys.capture());
        assertThat(resendKeys.getAllValues()).containsExactly(idempotencyKey, idempotencyKey);
        verify(store, times(1)).completeDeliveryRetryReceipt(
                eq(tenantId), eq(channelId), eq(idempotencyKey), anyString(), anyLong());
        verify(store, never()).deletePendingDeliveryRetryReceipt(
                anyString(), anyString(), anyString());
    }
}
