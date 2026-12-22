package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.DaemonProtocolException;
import com.alibaba.qwen.code.daemon.DaemonTransportException;
import com.alibaba.qwen.code.daemon.HostedHarnessGenerationException;
import com.alibaba.qwen.code.daemon.HostedHarnessStreamIdleException;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessGenerationFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessProtocolFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessStreamIdleFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessTransportFailure;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.CompletionException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class HarnessSdkValuesTest {
    @Test
    void attachmentRecoverySignalSurvivesTheSdkBoundary() throws Exception {
        var refused = sdk(DaemonHttpException.class, new Class<?>[] {String.class, int.class, String.class},
                "submit", 404, "{\"code\":\"hosted_session_not_found\"}");
        var lost = new HarnessAttachmentLostFailure(HarnessSdkValues.runtime(refused));
        var delegate = mock(HarnessConnector.class);
        when(delegate.submit("tenant", "session", "prompt", java.util.List.of(), "digest")).thenThrow(lost);
        assertThatThrownBy(() -> new SdkHarnessBoundary(delegate).submit("tenant", "session", "prompt",
                java.util.List.of(), "digest")).isSameAs(lost)
                .hasCauseInstanceOf(HarnessHttpFailure.class);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void boundaryForwardsModelConfigurationCapability(boolean supported) {
        var delegate = mock(HarnessConnector.class);
        when(delegate.supportsModelConfiguration()).thenReturn(supported);
        assertThat(new SdkHarnessBoundary(delegate).supportsModelConfiguration()).isEqualTo(supported);
        verify(delegate).supportsModelConfiguration();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void boundaryForwardsReasoningEffortCapability(boolean supported) {
        var delegate = mock(HarnessConnector.class);
        when(delegate.supportsReasoningEffort()).thenReturn(supported);
        assertThat(new SdkHarnessBoundary(delegate).supportsReasoningEffort()).isEqualTo(supported);
        verify(delegate).supportsReasoningEffort();
    }

    @Test
    void boundaryForwardsSideQueriesAndConvertsTheTargetsFailures() throws Exception {
        var delegate = mock(HarnessConnector.class);
        var target = mock(HarnessConnector.SideQueryTarget.class);
        when(delegate.supportsSideQueries()).thenReturn(true);
        when(delegate.prepareSideQuery("tenant", "session")).thenReturn(target);
        when(target.instanceId()).thenReturn("pod-a");
        when(target.submit(Map.of("queryId", "q"))).thenReturn(Map.of("queryId", "q", "active", true));
        var transport = sdk(DaemonTransportException.class, new Class<?>[] {String.class}, "reset");
        when(target.status("q", Map.of())).thenThrow(transport);

        var boundary = new SdkHarnessBoundary(delegate);
        assertThat(boundary.supportsSideQueries()).isTrue();
        var prepared = boundary.prepareSideQuery("tenant", "session");
        assertThat(prepared.instanceId()).isEqualTo("pod-a");
        assertThat(prepared.submit(Map.of("queryId", "q"))).containsEntry("active", true);
        assertThatThrownBy(() -> prepared.status("q", Map.of())).isInstanceOf(HarnessTransportFailure.class);
        prepared.cancel("q", Map.of());
        prepared.close();
        verify(target).cancel("q", Map.of());
        verify(target).close();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void boundaryForwardsPersonalMemoryCapability(boolean supported) {
        var delegate = mock(HarnessConnector.class);
        when(delegate.supportsPersonalMemory()).thenReturn(supported);
        assertThat(new SdkHarnessBoundary(delegate).supportsPersonalMemory()).isEqualTo(supported);
        verify(delegate).supportsPersonalMemory();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void boundaryForwardsSavedLifecycleCapability(boolean supported) {
        var delegate = mock(HarnessConnector.class);
        when(delegate.supportsSavedLifecycle("hosted-workspace-external-files/1")).thenReturn(supported);
        assertThat(new SdkHarnessBoundary(delegate).supportsSavedLifecycle("hosted-workspace-external-files/1"))
                .isEqualTo(supported);
        verify(delegate).supportsSavedLifecycle("hosted-workspace-external-files/1");
    }

    @Test
    void httpStatusBodyFieldsAndTransportCauseSurviveTheBoundary() throws Exception {
        var cause = new IOException("disconnected");
        var http = sdk(DaemonHttpException.class, new Class<?>[] {String.class, int.class, String.class},
                "create", 409, "{\"code\":\"generation_changed\",\"detail\":\"stale\"}");
        http.initCause(cause);
        var mapped = (HarnessHttpFailure) HarnessSdkValues.failure(http);
        assertThat(mapped.getStatusCode()).isEqualTo(409);
        assertThat(mapped.getResponseBody()).isEqualTo(http.getResponseBody());
        assertThat(mapped.getErrorCode()).isEqualTo("generation_changed");
        assertThat(mapped.getBodyField("detail")).isEqualTo("stale");
        assertThat(mapped).hasMessage(http.getMessage()).hasCause(cause);
    }

    @Test
    void deferredFailuresAndSuppressedSdkFailuresAreConverted() throws Exception {
        var protocol = sdk(DaemonProtocolException.class, new Class<?>[] {String.class}, "malformed");
        var transport = sdk(DaemonTransportException.class, new Class<?>[] {String.class}, "disconnected");
        var deferred = new CompletionException(protocol);
        deferred.addSuppressed(transport);
        Throwable mapped = HarnessSdkValues.failure(deferred);
        assertThat(mapped).isInstanceOf(CompletionException.class).hasCauseInstanceOf(HarnessProtocolFailure.class);
        assertThat(mapped.getSuppressed()).hasSize(1);
        assertThat(mapped.getSuppressed()[0]).isInstanceOf(HarnessTransportFailure.class);
        assertThat(HarnessSdkValues.failure(new IllegalStateException("outer", protocol)))
                .isInstanceOf(HarnessFailure.class).hasCauseInstanceOf(HarnessProtocolFailure.class);
    }

    @Test
    void generationIdentityAndUnrelatedFailuresKeepTheirMeaning() throws Exception {
        var generation = sdk(HostedHarnessGenerationException.class,
                new Class<?>[] {String.class, String.class}, "before", "after");
        var mapped = (HarnessGenerationFailure) HarnessSdkValues.failure(generation);
        assertThat(mapped.getExpectedBootId()).isEqualTo("before");
        assertThat(mapped.getActualBootId()).isEqualTo("after");
        assertThat(mapped.getCode()).isEqualTo(generation.getCode());
        var unrelated = new IllegalArgumentException("invalid");
        assertThat(HarnessSdkValues.failure(unrelated)).isSameAs(unrelated);
        assertThat(HarnessSdkValues.recovery(null)).isNull();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void streamIdleFailuresKeepTheirTypedReasonAndBoundOnDeferredReads(boolean observe) throws Exception {
        var idle = sdk(HostedHarnessStreamIdleException.class,
                new Class<?>[] {Duration.class, Throwable.class}, Duration.ofSeconds(45),
                new IOException("silent stream"));
        var delegate = mock(HarnessConnector.class);
        var source = mock(HarnessConnector.SourceStream.class);
        if (observe) {
            when(delegate.observeStream("tenant", "session", "boot", 7L, "epoch")).thenReturn(source);
        } else {
            when(delegate.stream("tenant", "session", 7L, "epoch")).thenReturn(source);
        }
        when(source.next()).thenThrow(idle);
        var boundary = new SdkHarnessBoundary(delegate);
        var stream = observe ? boundary.observeStream("tenant", "session", "boot", 7L, "epoch")
                : boundary.stream("tenant", "session", 7L, "epoch");

        assertThatThrownBy(stream::next).isInstanceOfSatisfying(HarnessStreamIdleFailure.class, failure -> {
            assertThat(failure).isInstanceOf(HarnessTransportFailure.class)
                    .hasMessage(idle.getMessage()).hasCause(idle.getCause());
            assertThat(failure.getIdleTimeout()).isEqualTo(Duration.ofSeconds(45));
        });
    }

    @Test
    void boundaryPreservesResultsAndMapsImmediateFailures() throws Exception {
        var delegate = mock(HarnessConnector.class);
        var boundary = new SdkHarnessBoundary(delegate);
        Map<String, Object> body = Map.of("message", "hello");
        Map<String, Object> result = Map.of("state", "done");
        when(delegate.runMessageOperation("tenant", "session", body)).thenReturn(result);
        assertThat(boundary.runMessageOperation("tenant", "session", body)).isSameAs(result);
        verify(delegate).runMessageOperation("tenant", "session", body);

        var http = sdk(DaemonHttpException.class, new Class<?>[] {String.class, int.class, String.class},
                "close", 503, "{\"code\":\"unavailable\"}");
        when(delegate.closeSession("tenant", "session")).thenThrow(http);
        assertThatThrownBy(() -> boundary.closeSession("tenant", "session"))
                .isInstanceOfSatisfying(HarnessHttpFailure.class, failure -> {
                    assertThat(failure.getStatusCode()).isEqualTo(503);
                    assertThat(failure.getErrorCode()).isEqualTo("unavailable");
                });
        var transport = sdk(DaemonTransportException.class, new Class<?>[] {String.class}, "disconnected");
        doThrow(transport).when(delegate).cancel("tenant", "session");
        assertThatThrownBy(() -> boundary.cancel("tenant", "session"))
                .isInstanceOf(HarnessTransportFailure.class).hasMessage("disconnected");
        verify(delegate).cancel("tenant", "session");
    }

    @Test
    void compressionSubmissionStaysDeferredAndMapsLaterFailures() throws Exception {
        var delegate = mock(HarnessConnector.class);
        var submission = mock(HarnessConnector.ContextCompressionSubmission.class);
        Map<String, Object> body = Map.of("operationId", "operation");
        when(delegate.prepareContextCompression("tenant", "session", body)).thenReturn(submission);
        var prepared = new SdkHarnessBoundary(delegate).prepareContextCompression("tenant", "session", body);
        verifyNoInteractions(submission);
        var transport = sdk(DaemonTransportException.class, new Class<?>[] {String.class}, "disconnected");
        when(submission.submit()).thenThrow(new CompletionException(transport));
        assertThatThrownBy(prepared::submit).isInstanceOf(CompletionException.class)
                .hasCauseInstanceOf(HarnessTransportFailure.class);
        verify(submission).submit();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void streamReadsAndCloseMapFailuresAfterCreation(boolean observe) throws Exception {
        var delegate = mock(HarnessConnector.class);
        var source = mock(HarnessConnector.SourceStream.class);
        if (observe) {
            when(delegate.observeStream("tenant", "session", "boot", 7L, "epoch")).thenReturn(source);
        } else {
            when(delegate.stream("tenant", "session", 7L, "epoch")).thenReturn(source);
        }
        var boundary = new SdkHarnessBoundary(delegate);
        var stream = observe ? boundary.observeStream("tenant", "session", "boot", 7L, "epoch")
                : boundary.stream("tenant", "session", 7L, "epoch");
        verifyNoInteractions(source);
        var event = new HarnessConnector.SourceEvent(8L, "message", "hello", "prompt", Map.of());
        var transport = sdk(DaemonTransportException.class, new Class<?>[] {String.class}, "disconnected");
        when(source.next()).thenReturn(event).thenThrow(transport);
        when(source.eventEpoch()).thenReturn("epoch").thenThrow(transport);
        when(source.recoveryBlocked(7L)).thenReturn(true).thenThrow(transport);
        doThrow(transport).when(source).close();
        assertThat(stream.next()).isSameAs(event);
        assertThat(stream.eventEpoch()).isEqualTo("epoch");
        assertThat(stream.recoveryBlocked(7L)).isTrue();
        assertThatThrownBy(stream::next).isInstanceOf(HarnessTransportFailure.class);
        assertThatThrownBy(stream::eventEpoch).isInstanceOf(HarnessTransportFailure.class);
        assertThatThrownBy(() -> stream.recoveryBlocked(7L)).isInstanceOf(HarnessTransportFailure.class);
        assertThatThrownBy(stream::close).isInstanceOf(HarnessTransportFailure.class);
        verify(source).close();
    }

    @Test
    void boundaryKeepsUnrelatedFailuresAndErrorsUnchanged() {
        var delegate = mock(HarnessConnector.class);
        var boundary = new SdkHarnessBoundary(delegate);
        var invalid = new IllegalArgumentException("invalid");
        var fatal = new AssertionError("fatal");
        when(delegate.isAvailable()).thenThrow(invalid).thenThrow(fatal);
        assertThatThrownBy(boundary::isAvailable).isSameAs(invalid);
        assertThatThrownBy(boundary::isAvailable).isSameAs(fatal);
    }

    @Test
    void boundaryForwardsUnclaimedDemandAge() {
        var delegate = mock(HarnessConnector.class);
        when(delegate.unclaimedDemandAgeMillis("tenant", "session")).thenReturn(15_000L);
        assertThat(new SdkHarnessBoundary(delegate).unclaimedDemandAgeMillis("tenant", "session"))
                .isEqualTo(15_000L);
    }

    @Test
    void boundaryForwardsPackagePreparationDeadline() {
        var delegate = mock(HarnessConnector.class);
        var deadline = Instant.now().plusSeconds(5);
        var metadata = Map.<String, Object>of("tenantId", "tenant");
        var source = new ByteArrayInputStream(new byte[1]);
        var expected = new HarnessConnector.PreparedPackage(
                Map.of("packageDigest", "a".repeat(64)), InputStream.nullInputStream());
        when(delegate.preparePackage(metadata, source, deadline)).thenReturn(expected);
        assertThat(new SdkHarnessBoundary(delegate).preparePackage(metadata, source, deadline)).isSameAs(expected);
        verify(delegate).preparePackage(metadata, source, deadline);
    }

    private static <T extends Throwable> T sdk(Class<T> type, Class<?>[] parameters, Object... arguments) throws Exception {
        var constructor = type.getDeclaredConstructor(parameters);
        constructor.setAccessible(true);
        return constructor.newInstance(arguments);
    }
}
