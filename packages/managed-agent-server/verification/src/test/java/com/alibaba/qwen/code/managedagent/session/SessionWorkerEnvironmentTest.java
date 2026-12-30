package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkerEnvironmentRouting;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.support.StaticListableBeanFactory;

import java.util.Map;
import java.util.concurrent.CompletableFuture;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class SessionWorkerEnvironmentTest {
    private final RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
    private final RuntimeBindingRecord binding = mock(RuntimeBindingRecord.class);
    private final RuntimeLease lease = mock(RuntimeLease.class);
    private final StaticListableBeanFactory beans = new StaticListableBeanFactory();
    private final WorkerEnvironmentRouting routing = new WorkerEnvironmentRouting(
            beans.getBeanProvider(RuntimeBrokerOperations.class), beans.getBeanProvider(WorkerEnvironmentRouting.Source.class));
    private final SessionRecord session = mock(SessionRecord.class);

    SessionWorkerEnvironmentTest() {
        beans.addBean("broker", broker);
        when(session.tenantId()).thenReturn("tenant");
        when(session.sessionId()).thenReturn("child");
        when(session.status()).thenReturn("ACTIVE");
        when(session.deletedAt()).thenReturn(null);
        when(session.workspace()).thenReturn(new ContextBinding("tenant", "workspace", 3,
                "storage-fixture", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1));
        var scope = new RuntimeScope("tenant", "workspace", "3", "/workspace",
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST, "session");
        when(binding.getRequest()).thenReturn(
                new RuntimeProvisionRequest(scope, "child", RuntimeProviderKinds.LOCAL_PROCESS, "storage-fixture"));
        when(binding.getState()).thenReturn(RuntimeBindingRecord.State.READY);
        when(binding.getLease()).thenReturn(lease);
        when(binding.sameIdentity(binding)).thenReturn(true);
        when(binding.hasSameLease(lease)).thenReturn(true);
        when(broker.findBindingForHarnessSession("tenant", "child")).thenReturn(CompletableFuture.completedFuture(binding));
    }

    @Test
    void noReceiverDoesNotQueryBroker() {
        assertThat(routing.detail(session)).isEmpty();
        assertThat(routing.warmed("child", binding)).isEmpty();
        verifyNoInteractions(broker);
    }

    @Test
    void exportOnlyObservedLabelsAndNeverReuseAfterDisconnect() {
        beans.addBean("source", (WorkerEnvironmentRouting.Source) owner -> Map.of(
                "platform", "linux", "arch", "arm64", "shell", "/home/private/bin/bash", "token", "secret",
                "osVersion", "Linux 6.8.1", "executionEnvironment", "container", "capabilities", Map.of("git", true)));
        var expected = Map.of("platform", "linux", "arch", "arm64", "osVersion", "Linux 6.8.1", "executionEnvironment", "container");
        assertThat(routing.detail(session)).isEqualTo(expected);
        assertThat(routing.warmed("child", binding)).isEqualTo(expected);
        assertThat(routing.warmed("foreign", binding)).isEmpty();
        when(binding.isDrainRequested()).thenReturn(true);
        assertThat(routing.detail(session)).isEmpty();
        when(binding.isDrainRequested()).thenReturn(false);
        when(binding.hasSameLease(lease)).thenReturn(false);
        assertThat(routing.detail(session)).isEmpty();
    }

    @Test
    void preserveDarwinReleaseWithOneSpaceInWarmAndDetail() {
        var labels = Map.of("platform", "darwin", "arch", "arm64", "osVersion", "Darwin 25.1.0");
        beans.addBean("source", (WorkerEnvironmentRouting.Source) owner -> labels);
        assertThat(routing.warmed("child", binding)).isEqualTo(labels);
        assertThat(routing.detail(session)).isEqualTo(labels);
    }

    @Test
    void omitMalformedReleaseWithoutDroppingPlatformAndArch() {
        var expected = Map.of("platform", "darwin", "arch", "arm64");
        for (String version : new String[] {"Darwin25.1.0", "Darwin  25.1.0", "Darwin\t25.1.0", "Darwin 25.1.0 private"}) {
            beans.addBean("source", (WorkerEnvironmentRouting.Source) owner ->
                    Map.of("platform", "darwin", "arch", "arm64", "osVersion", version));
            assertThat(routing.warmed("child", binding)).isEqualTo(expected);
            assertThat(routing.detail(session)).isEqualTo(expected);
        }
    }

    @Test
    void rejectChangedBindingDuringObservation() {
        beans.addBean("source", (WorkerEnvironmentRouting.Source) owner -> {
            var replacement = mock(RuntimeBindingRecord.class);
            when(replacement.getState()).thenReturn(RuntimeBindingRecord.State.READY);
            when(replacement.getLease()).thenReturn(lease);
            when(broker.findBindingForHarnessSession("tenant", "child")).thenReturn(CompletableFuture.completedFuture(replacement));
            return Map.of("platform", "linux", "arch", "arm64");
        });
        assertThat(routing.detail(session)).isEmpty();
    }

    @Test
    void rejectPartialAndOfflineObservations() {
        beans.addBean("source", (WorkerEnvironmentRouting.Source) owner -> Map.of("platform", "linux"));
        assertThat(routing.detail(session)).isEmpty();
        beans.addBean("source", (WorkerEnvironmentRouting.Source) owner -> null);
        assertThat(routing.detail(session)).isEmpty();
    }
}
