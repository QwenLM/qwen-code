package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.URI;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.InstanceOfAssertFactories.MAP;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class WorkspaceRuntimeTransportGrepTest {
    private static final Map<String, Object> GREP = Map.of(
            "sessionId", "runtime-session-a",
            "promptId", "prompt-1",
            "callId", "call-1",
            "argsDigest", "sha256:" + "a".repeat(64),
            "toolName", "grep_search",
            "input", Map.of("pattern", "needle"));

    @ParameterizedTest
    @ValueSource(strings = {
            WorkspaceExecutionProfile.CAPABILITY_DIGEST,
            WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST,
            ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
    })
    void externalGrepSearchFailsClosedBeforeNetworkWhenCapabilityIsAbsentOrRevoked(String digest) {
        var fixture = externalFixture(digest, false);

        var refused = fixture.transport().execute(fixture.lease(), fixture.session(), GREP)
                .toCompletableFuture().join();
        assertThat(refused).containsEntry("executionStatus", "not_started").doesNotContainKey("capture");
        assertThat(refused).containsEntry(ToolExecutionRecord.REFUSED_BEFORE_DISPATCH, true);
        assertThat(refused.get("error")).asInstanceOf(MAP).containsEntry("type", "workspace_tool_unsupported");
        verifyNoInteractions(fixture.http());
    }

    @ParameterizedTest
    @ValueSource(strings = {
            WorkspaceExecutionProfile.CAPABILITY_DIGEST,
            WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST,
            ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
    })
    void externalGrepSearchForwardsWhenCapabilityIsTrueAndReChecksOnDowngrade(String digest) {
        var fixture = externalFixture(digest, true);
        Map<String, Object> ok = Map.of("executionStatus", "success", "responseParts", java.util.List.of());
        when(fixture.http().execute(eq(fixture.lease()), eq(fixture.session()), eq(GREP)))
                .thenReturn(CompletableFuture.completedFuture(ok));

        var answered = fixture.transport().execute(fixture.lease(), fixture.session(), GREP)
                .toCompletableFuture().join();
        assertThat(answered).isEqualTo(ok);
        verify(fixture.http()).execute(fixture.lease(), fixture.session(), GREP);

        // Capability downgraded on a later read -> next dispatch fails closed before network.
        when(fixture.resolver().resolve(fixture.session().getHarnessSessionId(), null))
                .thenReturn(new WorkspaceRuntimeResolver.Resolved(fixture.context(), fixture.session().getScope(), false));
        var downgraded = fixture.transport().execute(fixture.lease(), fixture.session(), GREP)
                .toCompletableFuture().join();
        assertThat(downgraded).containsEntry("executionStatus", "not_started");
        assertThat(downgraded.get("error")).asInstanceOf(MAP).containsEntry("type", "workspace_tool_unsupported");
        verify(fixture.http()).execute(fixture.lease(), fixture.session(), GREP);
    }

    @Test
    void externalFilesRejectsUnknownToolsAndProtocolV3EvenWhenGrepIsSupported() {
        var fixture = externalFixture(WorkspaceExecutionProfile.CAPABILITY_DIGEST, true);

        Map<String, Object> unknown = new LinkedHashMap<>(GREP);
        unknown.put("toolName", "delete_file");
        var unknownResult = fixture.transport().execute(fixture.lease(), fixture.session(), unknown)
                .toCompletableFuture().join();
        assertThat(unknownResult).containsEntry("executionStatus", "not_started");
        assertThat(unknownResult.get("error")).asInstanceOf(MAP).containsEntry("type", "workspace_unavailable");

        Map<String, Object> v3Grep = new LinkedHashMap<>(GREP);
        v3Grep.put("runtimeProtocol", 3);
        var v3Result = fixture.transport().execute(fixture.lease(), fixture.session(), v3Grep)
                .toCompletableFuture().join();
        assertThat(v3Result).containsEntry("executionStatus", "not_started").containsEntry("capture", null);
        assertThat(v3Result.get("error")).asInstanceOf(MAP).containsEntry("type", "workspace_unavailable");
        verifyNoInteractions(fixture.http());
    }

    @Test
    void externalShellRejectsProtocolV3GrepSearchBeforeNetwork() {
        var fixture = externalFixture(WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, true);
        Map<String, Object> v3Grep = new LinkedHashMap<>(GREP);
        v3Grep.put("runtimeProtocol", 3);

        var v3Result = fixture.transport().execute(fixture.lease(), fixture.session(), v3Grep)
                .toCompletableFuture().join();
        assertThat(v3Result).containsEntry("executionStatus", "not_started").containsEntry("capture", null);
        assertThat(v3Result.get("error")).asInstanceOf(MAP).containsEntry("type", "workspace_unavailable");
        verifyNoInteractions(fixture.http());
    }

    private static Fixture externalFixture(String digest, boolean grepSupported) {
        var scope = new RuntimeScope("tenant-a", "workspace-a", "7", "/runtime/workspaces/workspace-a",
                digest, "session");
        var session = new RuntimeSession("session-a", "runtime-session-a", "continuation", scope);
        var seed = new RuntimeProvisionSeed("provision-01", "runtime-01", "boot-01", "lease-01", 4, "fixture-token");
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:1"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var request = new RuntimeProvisionRequest(scope, session.getHarnessSessionId(),
                "external-workspace", scope.getWorkspaceId());
        var context = new ContextBinding(scope.getTenantId(), scope.getWorkspaceId(), 7,
                scope.getWorkspaceId(), ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var runtime = new RuntimeBindingRecord("binding-a", request, seed, 9, RuntimeBindingRecord.State.READY,
                lease, new RuntimeResourceHandle("external-workspace", 1, Map.of("component-only", true)),
                3, false, null, null, 0, 1, null, Instant.now(), Instant.now());
        var record = new RuntimeSessionRecord(session, runtime.getBindingId(), runtime.getGeneration(),
                RuntimeSessionRecord.State.READY, 1, Instant.now());
        var resolver = mock(WorkspaceRuntimeResolver.class);
        when(resolver.savedBinding(session.getHarnessSessionId())).thenReturn(context);
        when(resolver.resolve(session.getHarnessSessionId(), null))
                .thenReturn(new WorkspaceRuntimeResolver.Resolved(context, scope, grepSupported));
        var bindings = mock(RuntimeBindingRepository.class);
        when(bindings.findById(runtime.getBindingId())).thenReturn(runtime);
        var sessions = mock(RuntimeSessionRepository.class);
        when(sessions.findById(scope, session.getRuntimeSessionId())).thenReturn(record);
        var ownership = mock(JdbcWorkspaceExecutionStore.class);
        var http = mock(HttpRuntimeTransport.class);
        var transport = new WorkspaceRuntimeTransport(http, resolver, ownership, bindings, sessions,
                ignored -> CompletableFuture.completedFuture(null));
        return new Fixture(transport, http, resolver, context, lease, session);
    }

    private record Fixture(
            WorkspaceRuntimeTransport transport,
            HttpRuntimeTransport http,
            WorkspaceRuntimeResolver resolver,
            ContextBinding context,
            RuntimeLease lease,
            RuntimeSession session) {
    }
}
