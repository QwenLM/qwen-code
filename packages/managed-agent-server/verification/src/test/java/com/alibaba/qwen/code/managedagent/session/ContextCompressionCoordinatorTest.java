package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessClaimWait;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Arrays;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ExecutorService;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ContextCompressionCoordinatorTest {
    @Test
    void submittedWithoutNativeEvidenceNeverResends() {
        var fixture = new Fixture("HARNESS_SUBMITTED");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.harness, never()).prepareContextCompression(anyString(), anyString(), any());
        verify(fixture.submission, never()).submit();
        verify(fixture.store).awaitContextCompression(eq(fixture.operation), anyString(), eq(false), eq(null), anyLong());
    }

    @Test
    void acceptedWorkIsResumedByReadAndSettlesOnlyFromItsNativeOutcome() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var json = new ObjectMapper();
        var candidate = json.readTree("{\"phase\":\"candidate\"}");
        var terminal = json.readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\",\"compactionRevision\":42,\"failureCode\":null}");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(candidate), Optional.of(terminal));
        when(fixture.harness.readContextCompression("tenant", "session", "operation"))
                .thenReturn(Map.of("status", "failed", "failureCode", "untrusted_reply"));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.harness, never()).prepareContextCompression(anyString(), anyString(), any());
        verify(fixture.submission, never()).submit();
        verify(fixture.harness).readContextCompression("tenant", "session", "operation");
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(), eq("compressed"), eq(42L), eq(null), eq(null));
    }

    @Test
    void settledCompressionRecordsContextCompactionFromCandidateInfo() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var json = new ObjectMapper();
        var terminal = json.readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\","
                + "\"compactionRevision\":42,\"failureCode\":null,"
                + "\"candidateRef\":{\"resourceId\":\"candidate-42\"}}");
        byte[] candidate = ("{\"info\":{\"originalTokenCount\":200,"
                + "\"newTokenCount\":80,\"originalTokenCountIsEstimated\":false,"
                + "\"newTokenCountIsEstimated\":true,\"warning\":\"shortened\"}}")
                .getBytes(StandardCharsets.UTF_8);
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(terminal));
        when(fixture.records.readCommittedResource(eq("tenant"), eq("session"), any()))
                .thenReturn(new StoredResource("candidate-42", "managed-message", 1, candidate.length, "d", candidate));
        when(fixture.store.settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq(42L), eq(null), any())).thenReturn(true);
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.records, never()).readRecordResource(anyString(), anyString(), any());
        ArgumentCaptor<Map<String, Object>> meta = ArgumentCaptor.forClass(Map.class);
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq(42L), eq(null), meta.capture());
        assertThat(meta.getValue())
                .containsEntry("phase", "done")
                .containsEntry("originalTokenCount", 200L)
                .containsEntry("newTokenCount", 80L)
                .containsEntry("originalTokenCountIsEstimated", false)
                .containsEntry("newTokenCountIsEstimated", true)
                .containsEntry("warning", "shortened");
    }

    @Test
    void settledCompressionReadsAChunkedCandidateManifest() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var json = new ObjectMapper();
        var terminal = json.readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\","
                + "\"compactionRevision\":43,\"failureCode\":null,"
                + "\"candidateRef\":{\"resourceId\":\"candidate-chunks\"}}");
        byte[] candidate = ("{\"info\":{\"originalTokenCount\":200,"
                + "\"newTokenCount\":80,\"originalTokenCountIsEstimated\":false,"
                + "\"newTokenCountIsEstimated\":true,\"warning\":\"shortened\"}}")
                .getBytes(StandardCharsets.UTF_8);
        int split = candidate.length / 2;
        byte[] first = java.util.Arrays.copyOfRange(candidate, 0, split);
        byte[] second = java.util.Arrays.copyOfRange(candidate, split, candidate.length);
        byte[] manifest = ("{\"parts\":["
                + "{\"resourceId\":\"part-1\",\"kind\":\"managed-message-part\"},"
                + "{\"resourceId\":\"part-2\",\"kind\":\"managed-message-part\"}]}")
                .getBytes(StandardCharsets.UTF_8);
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(terminal));
        when(fixture.records.readCommittedResource(eq("tenant"), eq("session"), any()))
                .thenAnswer(invocation -> {
                    JsonNode ref = invocation.getArgument(2);
                    String id = ref.path("resourceId").asText();
                    return switch (id) {
                        case "candidate-chunks" -> new StoredResource(id, "managed-message-chunks",
                                1, manifest.length, "d", manifest);
                        case "part-1" -> new StoredResource(id, "managed-message-part",
                                1, first.length, "d", first);
                        case "part-2" -> new StoredResource(id, "managed-message-part",
                                1, second.length, "d", second);
                        default -> throw new IllegalStateException("unexpected resource " + id);
                    };
                });
        when(fixture.store.settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq(43L), eq(null), any())).thenReturn(true);
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.records, never()).readRecordResource(anyString(), anyString(), any());
        ArgumentCaptor<Map<String, Object>> meta = ArgumentCaptor.forClass(Map.class);
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq(43L), eq(null), meta.capture());
        assertThat(meta.getValue())
                .containsEntry("phase", "done")
                .containsEntry("originalTokenCount", 200L)
                .containsEntry("newTokenCount", 80L)
                .containsEntry("originalTokenCountIsEstimated", false)
                .containsEntry("newTokenCountIsEstimated", true)
                .containsEntry("warning", "shortened");
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "{\"info\":{\"originalTokenCount\":-1,\"newTokenCount\":80}}",
            "{\"info\":{\"originalTokenCount\":200,\"newTokenCount\":-1}}",
            "{\"info\":{\"originalTokenCount\":200.5,\"newTokenCount\":80}}",
            "{\"info\":{\"originalTokenCount\":200}}"
    })
    void settledCompressionWithMalformedCandidateInfoSettlesWithoutCompactionMarker(String infoJson) throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var json = new ObjectMapper();
        var terminal = json.readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\","
                + "\"compactionRevision\":42,\"failureCode\":null,"
                + "\"candidateRef\":{\"resourceId\":\"candidate-42\"}}");
        byte[] candidate = infoJson.getBytes(StandardCharsets.UTF_8);
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(terminal));
        when(fixture.records.readCommittedResource(eq("tenant"), eq("session"), any()))
                .thenReturn(new StoredResource("candidate-42", "managed-message", 1, candidate.length, "d", candidate));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq(42L), eq(null), eq(null));
    }

    @Test
    void unreadableCandidateResourceStillSettlesWithoutCompactionMarker() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var terminal = new ObjectMapper().readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\","
                + "\"compactionRevision\":42,\"failureCode\":null,"
                + "\"candidateRef\":{\"resourceId\":\"candidate-42\"}}");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(terminal));
        when(fixture.records.readCommittedResource(eq("tenant"), eq("session"), any()))
                .thenThrow(new IllegalStateException("journal unavailable"));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq(42L), eq(null), eq(null));
    }

    @Test
    void manifestWithANonPartEntrySettlesWithoutCompactionMarker() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var json = new ObjectMapper();
        var terminal = json.readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\","
                + "\"compactionRevision\":42,\"failureCode\":null,"
                + "\"candidateRef\":{\"resourceId\":\"candidate-chunks\"}}");
        byte[] manifest = ("{\"parts\":["
                + "{\"resourceId\":\"part-1\",\"kind\":\"managed-message\"}]}")
                .getBytes(StandardCharsets.UTF_8);
        byte[] part = "{\"info\":{\"originalTokenCount\":200,\"newTokenCount\":80}}"
                .getBytes(StandardCharsets.UTF_8);
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(terminal));
        when(fixture.records.readCommittedResource(eq("tenant"), eq("session"), any()))
                .thenAnswer(invocation -> {
                    String id = ((JsonNode) invocation.getArgument(2)).path("resourceId").asText();
                    return "part-1".equals(id)
                            ? new StoredResource(id, "managed-message-part", 1, part.length, "d", part)
                            : new StoredResource(id, "managed-message-chunks", 1,
                                    manifest.length, "d", manifest);
                });
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.records, never()).readRecordResource(anyString(), anyString(), any());
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq(42L), eq(null), eq(null));
    }

    @Test
    void nonIntegralCompactionRevisionSettlesWithoutRevisionOrMarker() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var terminal = new ObjectMapper().readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\","
                + "\"compactionRevision\":42.5,\"failureCode\":null,"
                + "\"candidateRef\":{\"resourceId\":\"candidate-42\"}}");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(terminal));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.records, never()).readCommittedResource(anyString(), anyString(), any());
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq((Long) null), eq((String) null), eq(null));
    }

    @Test
    void unsupportedCandidateKindSettlesWithoutCompactionMarker() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var terminal = new ObjectMapper().readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\","
                + "\"compactionRevision\":42,\"failureCode\":null,"
                + "\"candidateRef\":{\"resourceId\":\"candidate-42\"}}");
        byte[] candidate = "{\"info\":{\"originalTokenCount\":200,\"newTokenCount\":80}}"
                .getBytes(StandardCharsets.UTF_8);
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(terminal));
        when(fixture.records.readCommittedResource(eq("tenant"), eq("session"), any()))
                .thenReturn(new StoredResource("candidate-42", "managed-hook-input", 1,
                        candidate.length, "d", candidate));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq(42L), eq(null), eq(null));
    }

    @Test
    void manifestWithTooManyPartsSettlesWithoutCompactionMarker() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var json = new ObjectMapper();
        var terminal = json.readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\","
                + "\"compactionRevision\":42,\"failureCode\":null,"
                + "\"candidateRef\":{\"resourceId\":\"candidate-chunks\"}}");
        var manifest = json.createObjectNode();
        var parts = manifest.putArray("parts");
        for (int index = 0; index <= 1024; index++) {
            parts.addObject().put("resourceId", "part-" + index).put("kind", "managed-message-part");
        }
        byte[] manifestBytes = json.writeValueAsBytes(manifest);
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(terminal));
        when(fixture.records.readCommittedResource(eq("tenant"), eq("session"), any()))
                .thenReturn(new StoredResource("candidate-chunks", "managed-message-chunks", 1,
                        manifestBytes.length, "d", manifestBytes));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq(42L), eq(null), eq(null));
    }

    @Test
    void manifestPastTheReassembledMessageByteCapSettlesWithoutCompactionMarker() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var json = new ObjectMapper();
        var terminal = json.readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\","
                + "\"compactionRevision\":42,\"failureCode\":null,"
                + "\"candidateRef\":{\"resourceId\":\"candidate-chunks\"}}");
        var manifest = json.createObjectNode();
        var parts = manifest.putArray("parts");
        for (int index = 0; index < 513; index++) {
            parts.addObject().put("resourceId", "part-" + index).put("kind", "managed-message-part");
        }
        byte[] manifestBytes = json.writeValueAsBytes(manifest);
        byte[] blank = new byte[64 * 1024];
        Arrays.fill(blank, (byte) ' ');
        byte[] first = blank.clone();
        byte[] candidate = ("{\"info\":{\"originalTokenCount\":200,\"newTokenCount\":80}}")
                .getBytes(StandardCharsets.UTF_8);
        System.arraycopy(candidate, 0, first, 0, candidate.length);
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(terminal));
        when(fixture.records.readCommittedResource(eq("tenant"), eq("session"), any()))
                .thenAnswer(invocation -> {
                    String id = ((JsonNode) invocation.getArgument(2)).path("resourceId").asText();
                    if ("candidate-chunks".equals(id)) {
                        return new StoredResource(id, "managed-message-chunks", 1,
                                manifestBytes.length, "d", manifestBytes);
                    }
                    byte[] bytes = "part-0".equals(id) ? first : blank;
                    return new StoredResource(id, "managed-message-part", 1,
                            bytes.length, "d", bytes);
                });
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(),
                eq("compressed"), eq(42L), eq(null), eq(null));
    }

    @Test
    void localPreparationFailureDoesNotBecomeUnknownWireAcceptance() {
        var fixture = new Fixture("JAVA_DURABLE");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(fixture.harness.prepareContextCompression(anyString(), anyString(), any()))
                .thenThrow(new IllegalStateException("attachment temporarily unavailable"));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store, never()).markContextCompressionSubmitted(any(), anyString());
        verify(fixture.submission, never()).submit();
        verify(fixture.store).retryContextCompressionPreparation(eq(fixture.operation), anyString(), anyLong());
    }

    @ParameterizedTest
    @CsvSource({"409,harness_placement_released,false", "503,harness_pool_unavailable,true",
            "409,session_scope_conflict,true"})
    void aReleasedSessionAwaitingItsClaimRetriesWhileOtherRefusalsFail(int status, String code, boolean fails) {
        var fixture = new Fixture("JAVA_DURABLE");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(fixture.harness.prepareContextCompression(anyString(), anyString(), any()))
                .thenThrow(new ManagedAgentException(status, code, "refused"));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        if (fails) {
            verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(), eq("failed"),
                    eq(null), eq(code));
            verify(fixture.store, never()).retryContextCompressionPreparation(any(), anyString(), anyLong());
        } else {
            verify(fixture.store).retryContextCompressionPreparation(eq(fixture.operation), anyString(), anyLong());
            verify(fixture.store, never()).settleContextCompression(any(), anyString(), anyString(), any(), any());
        }
    }

    @Test
    void nativeRecoveryBlockRemainsVisibleAsAcceptedRecoveryBlocked() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var blocked = new ObjectMapper().readTree("{\"phase\":\"candidate\",\"run\":{\"state\":\"recovery_blocked\"}}");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(blocked));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store).awaitContextCompression(eq(fixture.operation), anyString(), eq(true),
                eq("context_compression_recovery_blocked"), anyLong());
    }

    @Test
    void aDefinitiveBusyRefusalFailsTheOperationAndReleasesItsBarrier() {
        var fixture = new Fixture("JAVA_DURABLE");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(fixture.store.markContextCompressionSubmitted(eq(fixture.operation), anyString())).thenReturn(true);
        when(fixture.store.contextCompressionRequest("tenant", "session", "operation")).thenReturn(Map.of());
        var refusal = mock(com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure.class);
        when(refusal.getStatusCode()).thenReturn(409);
        when(refusal.getErrorCode()).thenReturn("session_context_busy");
        when(fixture.submission.submit()).thenThrow(refusal);
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(), eq("failed"),
                eq(null), eq("session_context_busy"));
        verify(fixture.store, never()).awaitContextCompression(any(), anyString(), anyBoolean(), any(), anyLong());
    }

    @Test
    void freshDispatchPersistsSubmissionBeforeTheWireSend() {
        var fixture = new Fixture("JAVA_DURABLE");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(fixture.store.markContextCompressionSubmitted(eq(fixture.operation), anyString())).thenReturn(true);
        when(fixture.store.contextCompressionRequest("tenant", "session", "operation"))
                .thenReturn(Map.of("operationId", "operation", "expectedCompactionRevision", 0));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        var order = org.mockito.Mockito.inOrder(fixture.harness, fixture.store, fixture.submission);
        order.verify(fixture.harness).prepareContextCompression(eq("tenant"), eq("session"), any());
        order.verify(fixture.store).markContextCompressionSubmitted(eq(fixture.operation), anyString());
        order.verify(fixture.submission).submit();
        var accepted = ArgumentCaptor.forClass(Boolean.class);
        verify(fixture.store).awaitContextCompression(eq(fixture.operation), anyString(), accepted.capture(), eq(null), anyLong());
        assertThat(accepted.getValue()).isFalse();
    }

    @Test
    void claimWaitRetriesBeforeDeadlineAndFailsWithCapacityUnavailableOnceExhausted() {
        Clock clock = Clock.fixed(Instant.ofEpochMilli(100_000L), ZoneOffset.UTC);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setClaimDeadline(Duration.ofSeconds(30));

        var waiting = new Fixture("JAVA_DURABLE", clock, properties, 95_000L);
        when(waiting.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(waiting.harness.prepareContextCompression(anyString(), anyString(), any()))
                .thenThrow(new HarnessClaimWait(20_000L));
        waiting.coordinator.dispatch("tenant", "session", "operation");
        verify(waiting.store).retryContextCompressionPreparation(eq(waiting.operation), anyString(), eq(101_000L));
        verify(waiting.store, never()).settleContextCompression(any(), anyString(), anyString(), any(), any());

        // Stale prior demand older than operation.createdAt() does not shorten this operation's wait.
        var staleDemand = new Fixture("JAVA_DURABLE", clock, properties, 95_000L);
        when(staleDemand.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(staleDemand.harness.prepareContextCompression(anyString(), anyString(), any()))
                .thenThrow(new HarnessClaimWait(60_000L));
        staleDemand.coordinator.dispatch("tenant", "session", "operation");
        verify(staleDemand.store).retryContextCompressionPreparation(eq(staleDemand.operation), anyString(), eq(101_000L));
        verify(staleDemand.store, never()).settleContextCompression(any(), anyString(), anyString(), any(), any());

        // Once both operation age and demand age reach claimDeadline, settle terminally with actionable code.
        var exhausted = new Fixture("JAVA_DURABLE", clock, properties, 60_000L);
        when(exhausted.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(exhausted.harness.prepareContextCompression(anyString(), anyString(), any()))
                .thenThrow(new HarnessClaimWait(30_000L));
        exhausted.coordinator.dispatch("tenant", "session", "operation");
        verify(exhausted.store).settleContextCompression(eq(exhausted.operation), anyString(), eq("failed"),
                eq(null), eq("hosted_harness_capacity_unavailable"));
        verify(exhausted.store, never()).retryContextCompressionPreparation(any(), anyString(), anyLong());
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "harness_placement_quiescing", "harness_placement_changed", "harness_owner_still_live",
            "hosted_session_suspending", "hosted_harness_quiescing", "hosted_session_not_found"
    })
    void transientPlacementAndSuspensionHandoffsRetryBeforeDeadlineAndFailPastIt(String code) {
        Clock clock = Clock.fixed(Instant.ofEpochMilli(100_000L), ZoneOffset.UTC);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setClaimDeadline(Duration.ofSeconds(30));
        RuntimeException failure;
        if (code.startsWith("harness_")) {
            failure = new ManagedAgentException(409, code, "transient handoff");
        } else {
            var http = mock(HarnessHttpFailure.class);
            when(http.getStatusCode()).thenReturn("hosted_session_not_found".equals(code) ? 404 : 409);
            when(http.getErrorCode()).thenReturn(code);
            failure = http;
        }

        var before = new Fixture("JAVA_DURABLE", clock, properties, 90_000L);
        when(before.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(before.harness.prepareContextCompression(anyString(), anyString(), any())).thenThrow(failure);
        before.coordinator.dispatch("tenant", "session", "operation");
        verify(before.store).retryContextCompressionPreparation(eq(before.operation), anyString(), eq(101_000L));

        var past = new Fixture("JAVA_DURABLE", clock, properties, 60_000L);
        when(past.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(past.harness.prepareContextCompression(anyString(), anyString(), any())).thenThrow(failure);
        past.coordinator.dispatch("tenant", "session", "operation");
        verify(past.store).settleContextCompression(eq(past.operation), anyString(), eq("failed"),
                eq(null), eq("hosted_harness_capacity_unavailable"));
    }

    @Test
    void provenPreExecutionAttachmentLossOnSubmitRetriesWithinDeadlineInsteadOfStranding() {
        Clock clock = Clock.fixed(Instant.ofEpochMilli(100_000L), ZoneOffset.UTC);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setClaimDeadline(Duration.ofSeconds(30));

        var retryable = new Fixture("JAVA_DURABLE", clock, properties, 95_000L);
        when(retryable.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(retryable.store.markContextCompressionSubmitted(eq(retryable.operation), anyString())).thenReturn(true);
        when(retryable.submission.submit()).thenThrow(new HarnessAttachmentLostFailure(new RuntimeException("404")));
        retryable.coordinator.dispatch("tenant", "session", "operation");
        verify(retryable.store).retryContextCompressionPreparation(eq(retryable.operation), anyString(), eq(101_000L));
        verify(retryable.store, never()).awaitContextCompression(any(), anyString(), anyBoolean(), any(), anyLong());

        var unknown = new Fixture("JAVA_DURABLE", clock, properties, 95_000L);
        when(unknown.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(unknown.store.markContextCompressionSubmitted(eq(unknown.operation), anyString())).thenReturn(true);
        when(unknown.submission.submit()).thenThrow(new IllegalStateException("socket timeout"));
        unknown.coordinator.dispatch("tenant", "session", "operation");
        verify(unknown.store).awaitContextCompression(eq(unknown.operation), anyString(), eq(false), eq(null), anyLong());
        verify(unknown.store, never()).retryContextCompressionPreparation(any(), anyString(), anyLong());
    }

    @Test
    void recoveryDeclineBeforeSubmitFailsImmediately() {
        var fixture = new Fixture("JAVA_DURABLE");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(fixture.harness.prepareContextCompression(anyString(), anyString(), any()))
                .thenThrow(new HostedHarnessRecoveryDeclinedException("public_child_recovery_unsupported"));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(), eq("failed"),
                eq(null), eq(HostedHarnessRecoveryDeclinedException.CODE));
    }

    private static final class Fixture {
        private final AgentStateStore store = mock(AgentStateStore.class);
        private final JdbcManagedExtensionRecordStore records = mock(JdbcManagedExtensionRecordStore.class);
        private final HarnessConnector harness = mock(HarnessConnector.class);
        private final HarnessConnector.ContextCompressionSubmission submission =
                mock(HarnessConnector.ContextCompressionSubmission.class);
        private final OperationRecord operation;
        private final ContextCompressionCoordinator coordinator;

        Fixture(String stage) {
            this(stage, Clock.systemUTC(), new ManagedAgentProperties(), 0L);
        }

        Fixture(String stage, Clock clock, ManagedAgentProperties properties, long createdAt) {
            operation = new OperationRecord("tenant", "session", "operation", OperationKind.CONTEXT_COMPRESSION,
                    "digest", "RUNNING", stage, "LEASED", "ACTIVE", null, "owner", 1, 1,
                    null, null, null, null, 0, 0, null, null, null, createdAt);
            when(store.claimContextCompression(anyString(), anyString(), anyString(), anyString(), any()))
                    .thenReturn(Optional.of(operation));
            when(harness.prepareContextCompression(anyString(), anyString(), any())).thenReturn(submission);
            ExecutorService executor = mock(ExecutorService.class);
            doAnswer(invocation -> {
                invocation.<Runnable>getArgument(0).run();
                return null;
            }).when(executor).execute(any());
            coordinator = new ContextCompressionCoordinator(store, records, harness, executor, clock, properties);
        }
    }
}
