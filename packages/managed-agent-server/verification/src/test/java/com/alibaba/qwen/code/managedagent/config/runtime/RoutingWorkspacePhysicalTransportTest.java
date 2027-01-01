package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.util.concurrent.CompletableFuture;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class RoutingWorkspacePhysicalTransportTest {
    @Test
    void routesExternalPublicationDiscardByProvisionerKind() {
        var primary = mock(WorkspacePhysicalTransport.class);
        var external = mock(WorkspacePhysicalTransport.class);
        var routing = new RoutingWorkspacePhysicalTransport(primary, external);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                "sha256:" + "a".repeat(64), "session");
        var externalRequest = new RuntimeProvisionRequest(scope, "isolation",
                RuntimeProviderKinds.EXTERNAL_WORKSPACE, "storage");
        var primaryRequest = new RuntimeProvisionRequest(scope, "isolation",
                RuntimeProviderKinds.LOCAL_PROCESS, null);
        var lease = new RuntimeLease("runtime", URI.create("http://127.0.0.1:4000"),
                "token", "lease", 1);
        var seed = mock(RuntimeProvisionSeed.class);
        when(external.externalPublicationDiscard(lease, externalRequest, seed, 7L, "execution"))
                .thenReturn(CompletableFuture.completedFuture(null));
        when(primary.externalPublicationDiscard(lease, primaryRequest, seed, 7L, "execution"))
                .thenReturn(CompletableFuture.completedFuture(null));

        assertDoesNotThrow(() -> routing.externalPublicationDiscard(
                lease, externalRequest, seed, 7L, "execution").toCompletableFuture().join());
        verify(external).externalPublicationDiscard(lease, externalRequest, seed, 7L, "execution");
        verifyNoInteractions(primary);

        assertDoesNotThrow(() -> routing.externalPublicationDiscard(
                lease, primaryRequest, seed, 7L, "execution").toCompletableFuture().join());
        verify(primary).externalPublicationDiscard(lease, primaryRequest, seed, 7L, "execution");
    }
}
