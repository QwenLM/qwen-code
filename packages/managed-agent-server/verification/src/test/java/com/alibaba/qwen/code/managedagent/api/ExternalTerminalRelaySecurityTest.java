package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceTerminalRelayService;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Field;
import java.net.URI;
import java.net.http.HttpClient;
import java.time.Instant;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Verifies strict origin validation, redirect-never outbound HTTP client policy,
 * and complete separation between {@code web-terminal} and
 * {@code external-web-terminal}.
 */
class ExternalTerminalRelaySecurityTest {
    @Test
    void workerUriRequiresStrictOriginWithoutPathOrCredentials() {
        assertThat(TerminalRelayHandler.workerUri(
                URI.create("http://127.0.0.1:9443"), "sess-1", "term-1").toString())
                .isEqualTo("ws://127.0.0.1:9443/internal/managed-runtime/v3/terminal?terminalId=term-1&cwd=sess-1&replay=1");
        assertThat(TerminalRelayHandler.workerUri(
                URI.create("https://gw.internal.example:8443"), "sess-1", "term-1").toString())
                .isEqualTo("wss://gw.internal.example:8443/internal/managed-runtime/v3/terminal?terminalId=term-1&cwd=sess-1&replay=1");

        for (String bad : new String[] {
                "http://127.0.0.1:9443/proxy/binding-1",
                "https://user:pass@gw.internal.example:8443",
                "http://127.0.0.1:9443?foo=bar",
                "http://127.0.0.1:9443#frag",
                "ftp://127.0.0.1:9443"
        }) {
            assertThatThrownBy(() -> TerminalRelayHandler.workerUri(
                    URI.create(bad), "sess-1", "term-1"))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }

    @Test
    void defaultRelayHttpClientNeverFollowsRedirects() throws Exception {
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);
        try (TerminalRelayHandler handler = new TerminalRelayHandler(broker)) {
            Field clientField = TerminalRelayHandler.class.getDeclaredField("client");
            clientField.setAccessible(true);
            HttpClient client = (HttpClient) clientField.get(handler);
            assertThat(client.followRedirects()).isEqualTo(HttpClient.Redirect.NEVER);
        }
    }

    @Test
    void externalWebTerminalAndLocalWebTerminalAreMutuallyIsolated() {
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        RuntimeBrokerOperations broker = mock(RuntimeBrokerOperations.class);

        RuntimeBindingRecord externalShellBinding = readyBinding(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
        RuntimeBindingRecord externalLegacyShellBinding = readyBinding(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST);
        RuntimeBindingRecord externalFilesBinding = readyBinding(
                RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        RuntimeBindingRecord localTerminalBinding = readyBinding(
                RuntimeProviderKinds.LOCAL_PROCESS,
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST);

        // external-web-terminal=true, web-terminal=false: admits external shell only, rejects local & files-only.
        ManagedAgentProperties externalOnly = new ManagedAgentProperties();
        externalOnly.getRuntimeBroker().setEnabled(true);
        externalOnly.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.LOCAL_PROCESS);
        externalOnly.getRuntimeBroker().setExternalWorkspaceCompanionEnabled(true);
        externalOnly.getRuntimeBroker().setWebTerminal(false);
        externalOnly.getRuntimeBroker().setExternalWebTerminal(true);
        WorkspaceTerminalRelayService externalRelay = new WorkspaceTerminalRelayService(
                sessions, broker, externalOnly);

        when(broker.findLatestBindingByHarnessSession("t1", "s-ext-dev")).thenReturn(externalShellBinding);
        assertThat(externalRelay.admit("t1", "alice", "s-ext-dev")).isSameAs(externalShellBinding);

        when(broker.findLatestBindingByHarnessSession("t1", "s-ext-sh")).thenReturn(externalLegacyShellBinding);
        assertThat(externalRelay.admit("t1", "alice", "s-ext-sh")).isSameAs(externalLegacyShellBinding);

        when(broker.findLatestBindingByHarnessSession("t1", "s-ext-files")).thenReturn(externalFilesBinding);
        assertThatThrownBy(() -> externalRelay.admit("t1", "alice", "s-ext-files"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(ex -> assertThat(((ManagedAgentException) ex).getStatus()).isEqualTo(409));

        when(broker.findLatestBindingByHarnessSession("t1", "s-local")).thenReturn(localTerminalBinding);
        assertThatThrownBy(() -> externalRelay.admit("t1", "alice", "s-local"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(ex -> assertThat(((ManagedAgentException) ex).getStatus()).isEqualTo(409));

        // web-terminal=true, external-web-terminal=false: admits local only, rejects external shell.
        ManagedAgentProperties localOnly = new ManagedAgentProperties();
        localOnly.getRuntimeBroker().setEnabled(true);
        localOnly.getRuntimeBroker().setProvisioner(RuntimeProviderKinds.LOCAL_PROCESS);
        localOnly.getRuntimeBroker().setExternalWorkspaceCompanionEnabled(true);
        localOnly.getRuntimeBroker().setWebTerminal(true);
        localOnly.getRuntimeBroker().setExternalWebTerminal(false);
        WorkspaceTerminalRelayService localRelay = new WorkspaceTerminalRelayService(
                sessions, broker, localOnly);

        assertThat(localRelay.admit("t1", "alice", "s-local")).isSameAs(localTerminalBinding);
        assertThatThrownBy(() -> localRelay.admit("t1", "alice", "s-ext-dev"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(ex -> assertThat(((ManagedAgentException) ex).getStatus()).isEqualTo(409));
    }

    private static RuntimeBindingRecord readyBinding(String provisionerKind, String capabilityDigest) {
        RuntimeScope scope = new RuntimeScope(
                "t1", "ws-1", "1", "/personal/ws-1", capabilityDigest, "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope, "s-1", provisionerKind, "ws-1");
        RuntimeProvisionSeed seed = new RuntimeProvisionSeed(
                "prov-1", "rt-1", "inc-1", "lease-1", 1L, "tok-1234567890abcdef");
        RuntimeLease lease = new RuntimeLease(
                "rt-1", URI.create("http://127.0.0.1:9443"), "tok-1234567890abcdef", "lease-1", 1L);
        com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle handle =
                new com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle(
                        provisionerKind, 1, java.util.Map.of("handleId", "h-1"));
        Instant now = Instant.parse("2026-12-21T00:00:00Z");
        return new RuntimeBindingRecord(
                "bind-" + provisionerKind, request, seed, 1L,
                RuntimeBindingRecord.State.PROVISIONING, null, null, 0L,
                false, null, null, 0L, 1L, null, null, now, null, null, null)
                .withAttestation(lease, handle, now, now);
    }
}
