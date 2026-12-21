package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.PersonalWorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * Verifies Thread #2: when an external primary provider supplies a custom
 * {@link WorkspacePhysicalTransport} alongside companion Personal NAT Worker,
 * synthetic {@code *.personal-worker.invalid} leases route to the personal
 * transport while external leases continue routing to the primary transport.
 */
class RoutingWorkspacePhysicalTransportTest {
    @Test
    void routesPersonalLeasesToPersonalTransportAndExternalLeasesToPrimary() throws Exception {
        WorkspacePhysicalTransport primary = mock(WorkspacePhysicalTransport.class);
        WorkspacePhysicalTransport personal = mock(WorkspacePhysicalTransport.class);
        when(primary.attest(any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(mock(RuntimeAttestation.class)));
        when(personal.attest(any(), any(), any()))
                .thenReturn(CompletableFuture.completedFuture(mock(RuntimeAttestation.class)));

        RoutingWorkspacePhysicalTransport router =
                new RoutingWorkspacePhysicalTransport(primary, personal);

        RuntimeScope scope =
                new RuntimeScope(
                        "t1",
                        "ws1",
                        "1",
                        "/work",
                        WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                        "session");
        RuntimeProvisionRequest req =
                new RuntimeProvisionRequest(
                        scope, "h1", RuntimeProviderKinds.PERSONAL_WORKER, "s1");
        RuntimeProvisionSeed seed =
                new RuntimeProvisionSeed("p1", "rt-1", "inc-1", "l1", 1L, "tok");

        RuntimeLease personalLease =
                new RuntimeLease(
                        "rt-1",
                        PersonalWorkerHttpAdapter.syntheticOrigin("rt-1"),
                        "tok",
                        "l1",
                        1L);
        RuntimeLease externalLease =
                new RuntimeLease("rt-ext", URI.create("http://10.0.0.5:9000"), "tok", "l2", 1L);

        router.attest(personalLease, req, seed).toCompletableFuture().get(5, TimeUnit.SECONDS);
        verify(personal).attest(personalLease, req, seed);
        verify(primary, never()).attest(personalLease, req, seed);

        router.attest(externalLease, req, seed).toCompletableFuture().get(5, TimeUnit.SECONDS);
        verify(primary).attest(externalLease, req, seed);
        verify(personal, never()).attest(externalLease, req, seed);
    }
}
