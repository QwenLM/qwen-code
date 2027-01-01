package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import java.nio.file.Path;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Routes physical transport calls between the primary backend transport and an
 * injected companion {@code external-workspace} transport when both backends
 * are active concurrently.
 */
final class RoutingWorkspacePhysicalTransport implements WorkspacePhysicalTransport {
    private final WorkspacePhysicalTransport primary;
    private final WorkspacePhysicalTransport external;
    private final Set<String> externalLeases = ConcurrentHashMap.newKeySet();

    RoutingWorkspacePhysicalTransport(WorkspacePhysicalTransport primary,
            WorkspacePhysicalTransport external) {
        this.primary = Objects.requireNonNull(primary, "primary");
        this.external = Objects.requireNonNull(external, "external");
    }

    void registerExternal(RuntimeLease lease) {
        if (lease != null) {
            externalLeases.add(leaseKey(lease));
        }
    }

    void forget(RuntimeLease lease) {
        if (lease != null) {
            externalLeases.remove(leaseKey(lease));
        }
    }

    private WorkspacePhysicalTransport delegate(RuntimeLease lease) {
        return lease != null && externalLeases.contains(leaseKey(lease)) ? external : primary;
    }

    private WorkspacePhysicalTransport delegate(RuntimeBindingRecord runtime) {
        if (runtime != null && runtime.getRequest() != null
                && RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(runtime.getRequest().getProvisionerKind())) {
            return external;
        }
        return delegate(runtime == null ? null : runtime.getLease());
    }

    private WorkspacePhysicalTransport delegate(RuntimeProvisionRequest request, RuntimeLease lease) {
        if (request != null && RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(request.getProvisionerKind())) {
            return external;
        }
        return delegate(lease);
    }

    private static String leaseKey(RuntimeLease lease) {
        return lease.getRuntimeInstanceId() + "\u0000" + lease.getLeaseId() + "\u0000" + lease.getEpoch();
    }

    @Override
    public CompletionStage<Map<String, String>> observeWorkerEnvironment(RuntimeBindingRecord runtime) {
        return delegate(runtime).observeWorkerEnvironment(runtime);
    }

    @Override
    public void configureExtensionPreparation(ExtensionPreparation preparation) {
        primary.configureExtensionPreparation(preparation);
        external.configureExtensionPreparation(preparation);
    }

    @Override
    public CompletionStage<Map<String, Object>> installExtensionPackage(
            RuntimeBindingRecord runtime, String digest, Path archive) {
        return delegate(runtime).installExtensionPackage(runtime, digest, archive);
    }

    @Override
    public CompletionStage<Set<String>> probeExtensionPackages(
            RuntimeBindingRecord runtime, Collection<String> digests, boolean prematerialize) {
        return delegate(runtime).probeExtensionPackages(runtime, digests, prematerialize);
    }

    @Override
    public CompletionStage<Map<String, Object>> extensionControl(RuntimeBindingRecord runtime,
            String harnessSessionId, ContextBinding binding, Map<String, Object> operation) {
        return delegate(runtime).extensionControl(runtime, harnessSessionId, binding, operation);
    }

    @Override
    public CompletionStage<Map<String, Object>> extensionControl(RuntimeBindingRecord runtime,
            String harnessSessionId, Map<String, Object> operation) {
        return delegate(runtime).extensionControl(runtime, harnessSessionId, operation);
    }

    @Override
    public CompletionStage<Void> activateWorkspace(RuntimeBindingRecord runtime,
            RuntimeSessionRecord sessionRecord, ContextBinding binding, boolean active) {
        return delegate(runtime).activateWorkspace(runtime, sessionRecord, binding, active);
    }

    @Override
    public CompletionStage<Map<String, Object>> installPublisherV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> publisher, Long writerGeneration) {
        return delegate(lease).installPublisherV3(lease, session, publisher, writerGeneration);
    }

    @Override
    public CompletionStage<Void> detachPublisherV3(
            RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
        return delegate(lease).detachPublisherV3(lease, session, writerGeneration);
    }

    @Override
    public CompletionStage<Map<String, Object>> pullObservationsV3(
            RuntimeLease lease, String executionCallId, long afterSeq,
            long ackThrough, int waitMs, int maxEntries) {
        return delegate(lease).pullObservationsV3(
                lease, executionCallId, afterSeq, ackThrough, waitMs, maxEntries);
    }

    @Override
    public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference, Map<String, Object> capture) {
        return delegate(lease).executeV3(lease, session, reference, capture);
    }

    @Override
    public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> payload, Map<String, Object> capture) {
        return delegate(lease).executeV3(lease, session, reference, payload, capture);
    }

    @Override
    public CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference, long afterSequence) {
        return delegate(lease).statusV3(lease, session, reference, afterSequence);
    }

    @Override
    public boolean supportsBackgroundWork(RuntimeLease lease) {
        return delegate(lease).supportsBackgroundWork(lease);
    }

    @Override
    public CompletionStage<String> fence(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        return delegate(lease).fence(lease, session, reference);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancelV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        return delegate(lease).cancelV3(lease, session, reference);
    }

    @Override
    public CompletionStage<Map<String, Object>> acknowledgeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference, Map<String, Object> receipt) {
        return delegate(lease).acknowledgeV3(lease, session, reference, receipt);
    }

    @Override
    public CompletionStage<Map<String, Object>> executeV4(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> payload, Map<String, Object> capture) {
        return delegate(lease).executeV4(lease, session, reference, payload, capture);
    }

    @Override
    public CompletionStage<Map<String, Object>> statusV4(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference, long afterSequence) {
        return delegate(lease).statusV4(lease, session, reference, afterSequence);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancelV4(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        return delegate(lease).cancelV4(lease, session, reference);
    }

    @Override
    public CompletionStage<Void> acknowledgeV4(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference, Map<String, Object> result, Map<String, Object> receipt) {
        return delegate(lease).acknowledgeV4(lease, session, reference, result, receipt);
    }

    @Override
    public CompletionStage<Void> reclaimMcp(RuntimeLease lease, RuntimeSession session) {
        return delegate(lease).reclaimMcp(lease, session);
    }

    @Override
    public CompletionStage<List<Map<String, Object>>> mcpDefinitions(RuntimeBindingRecord runtime) {
        return delegate(runtime).mcpDefinitions(runtime);
    }

    @Override
    public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return delegate(request, lease).attest(lease, request, seed);
    }

    @Override
    public CompletionStage<Map<String, Object>> installContext(RuntimeBindingRecord runtime,
            RuntimeSessionRecord session, String operationId, ContextBinding binding) {
        return delegate(runtime).installContext(runtime, session, operationId, binding);
    }

    @Override
    public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
        return delegate(lease).acquire(lease, session);
    }

    @Override
    public CompletionStage<Map<String, Object>> installPublisher(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> publisher, Long writerGeneration) {
        return delegate(lease).installPublisher(lease, session, publisher, writerGeneration);
    }

    @Override
    public CompletionStage<Map<String, Object>> acknowledge(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference, Map<String, Object> receipt) {
        return delegate(lease).acknowledge(lease, session, reference, receipt);
    }

    @Override
    public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> operation) {
        return delegate(lease).control(lease, session, operation);
    }

    @Override
    public CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        return delegate(lease).execute(lease, session, reference);
    }

    @Override
    public CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference, Map<String, Object> payload) {
        return delegate(lease).execute(lease, session, reference, payload);
    }

    @Override
    public CompletionStage<Void> acknowledgeV2(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference) {
        return delegate(lease).acknowledgeV2(lease, session, reference);
    }

    @Override
    public CompletionStage<Void> detachPublisher(RuntimeLease lease, RuntimeSession session,
            Long writerGeneration) {
        return delegate(lease).detachPublisher(lease, session, writerGeneration);
    }

    @Override
    public CompletionStage<Map<String, Object>> pullObservations(RuntimeLease lease,
            String executionCallId, long afterSeq, long ackThrough, int waitMs, int maxEntries) {
        return delegate(lease).pullObservations(
                lease, executionCallId, afterSeq, ackThrough, waitMs, maxEntries);
    }

    @Override
    public CompletionStage<Void> installPublication(RuntimeLease lease, RuntimeSession session,
            RuntimePublicationGrant grant) {
        return delegate(lease).installPublication(lease, session, grant);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference) {
        return delegate(lease).cancel(lease, session, reference);
    }

    @Override
    public CompletionStage<Map<String, Object>> status(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference, long afterSequence) {
        return delegate(lease).status(lease, session, reference, afterSequence);
    }

    @Override
    public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
        return delegate(lease).release(lease, session);
    }

    @Override
    public CompletionStage<String> externalPublicationBegin(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            Map<String, Object> reference, Map<String, Object> capture, long expiresAt, String captureId) {
        return delegate(request, lease).externalPublicationBegin(
                lease, request, seed, registrationRevision, reference, capture, expiresAt, captureId);
    }

    @Override
    public CompletionStage<Void> externalPublicationRenew(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String channelId, long expiresAt) {
        return delegate(request, lease).externalPublicationRenew(
                lease, request, seed, registrationRevision, channelId, expiresAt);
    }

    @Override
    public CompletionStage<Void> externalPublicationDiscard(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String executionCallId) {
        return delegate(request, lease).externalPublicationDiscard(
                lease, request, seed, registrationRevision, executionCallId);
    }

    @Override
    public CompletionStage<Map<String, Object>> externalPublicationRead(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String channelId, String streamId, long sequence, long acknowledgedSequence) {
        return delegate(request, lease).externalPublicationRead(
                lease, request, seed, registrationRevision, channelId, streamId, sequence, acknowledgedSequence);
    }

    @Override
    public CompletionStage<Void> externalPublicationAck(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision,
            String channelId, long stdoutSequence, long stderrSequence) {
        return delegate(request, lease).externalPublicationAck(
                lease, request, seed, registrationRevision, channelId, stdoutSequence, stderrSequence);
    }

    @Override
    public CompletionStage<Boolean> externalPublicationReady(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision) {
        return delegate(request, lease).externalPublicationReady(
                lease, request, seed, registrationRevision);
    }

    @Override
    public CompletionStage<Boolean> recoverExternalFileDrain(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision) {
        return delegate(request, lease).recoverExternalFileDrain(lease, request, seed, registrationRevision);
    }

    @Override
    public CompletionStage<Void> stopExternalWorkspaceDrained(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed, long registrationRevision) {
        return delegate(request, lease).stopExternalWorkspaceDrained(
                lease, request, seed, registrationRevision);
    }

    @Override
    public void requireExecutionAdmission(RuntimeLease lease, RuntimeSession session) {
        delegate(lease).requireExecutionAdmission(lease, session);
    }

    @Override
    public CompletionStage<Boolean> releaseMount(RuntimeLease lease, RuntimeSession session) {
        return delegate(lease).releaseMount(lease, session);
    }

    @Override
    public CompletionStage<Boolean> releaseRetired(RuntimeLease lease, RuntimeSession session) {
        return delegate(lease).releaseRetired(lease, session);
    }

    @Override
    public CompletionStage<Void> reclaimMount(RuntimeLease lease, RuntimeSession session) {
        return delegate(lease).reclaimMount(lease, session);
    }

    @Override
    public CompletionStage<Void> reclaimRecoveryMount(RuntimeLease lease, RuntimeSession session) {
        return delegate(lease).reclaimRecoveryMount(lease, session);
    }
}
