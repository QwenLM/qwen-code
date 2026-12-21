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
import com.alibaba.qwen.code.runtimebroker.adapter.PersonalWorkerHttpAdapter;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.net.URI;
import java.nio.file.Path;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletionStage;

/**
 * Dispatches physical Runtime transport calls between a primary external
 * transport and the personal-worker relay transport based on whether the lease
 * targets a synthetic {@code *.personal-worker.invalid} origin.
 */
final class RoutingWorkspacePhysicalTransport implements WorkspacePhysicalTransport {
    private final WorkspacePhysicalTransport primary;
    private final WorkspacePhysicalTransport personal;

    RoutingWorkspacePhysicalTransport(
            WorkspacePhysicalTransport primary, WorkspacePhysicalTransport personal) {
        this.primary = Objects.requireNonNull(primary, "primary");
        this.personal = Objects.requireNonNull(personal, "personal");
    }

    private WorkspacePhysicalTransport select(RuntimeLease lease) {
        return isPersonal(lease) ? personal : primary;
    }

    private WorkspacePhysicalTransport select(RuntimeBindingRecord runtime) {
        return runtime != null && isPersonal(runtime.getLease()) ? personal : primary;
    }

    private static boolean isPersonal(RuntimeLease lease) {
        URI endpoint = lease == null ? null : lease.getEndpoint();
        String host = endpoint == null ? null : endpoint.getHost();
        return host != null
                && host.toLowerCase(Locale.ROOT).endsWith(PersonalWorkerHttpAdapter.HOST_SUFFIX);
    }

    @Override
    public void configureExtensionPreparation(ExtensionPreparation preparation) {
        primary.configureExtensionPreparation(preparation);
        personal.configureExtensionPreparation(preparation);
    }

    @Override
    public CompletionStage<Map<String, Object>> installExtensionPackage(
            RuntimeBindingRecord runtime, String digest, Path archive) {
        return select(runtime).installExtensionPackage(runtime, digest, archive);
    }

    @Override
    public CompletionStage<Set<String>> probeExtensionPackages(
            RuntimeBindingRecord runtime, Collection<String> digests, boolean prematerialize) {
        return select(runtime).probeExtensionPackages(runtime, digests, prematerialize);
    }

    @Override
    public CompletionStage<Map<String, Object>> extensionControl(
            RuntimeBindingRecord runtime,
            String harnessSessionId,
            ContextBinding binding,
            Map<String, Object> operation) {
        return select(runtime).extensionControl(runtime, harnessSessionId, binding, operation);
    }

    @Override
    public CompletionStage<Void> activateWorkspace(
            RuntimeBindingRecord runtime,
            RuntimeSessionRecord sessionRecord,
            ContextBinding binding,
            boolean active) {
        return select(runtime).activateWorkspace(runtime, sessionRecord, binding, active);
    }

    @Override
    public CompletionStage<Map<String, Object>> installPublisherV3(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> publisher,
            Long writerGeneration) {
        return select(lease).installPublisherV3(lease, session, publisher, writerGeneration);
    }

    @Override
    public CompletionStage<Void> detachPublisherV3(
            RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
        return select(lease).detachPublisherV3(lease, session, writerGeneration);
    }

    @Override
    public CompletionStage<Map<String, Object>> pullObservationsV3(
            RuntimeLease lease,
            String executionCallId,
            long afterSeq,
            long ackThrough,
            int waitMs,
            int maxEntries) {
        return select(lease)
                .pullObservationsV3(
                        lease, executionCallId, afterSeq, ackThrough, waitMs, maxEntries);
    }

    @Override
    public CompletionStage<Map<String, Object>> executeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> payload,
            Map<String, Object> capture) {
        return select(lease).executeV4(lease, session, reference, payload, capture);
    }

    @Override
    public CompletionStage<Map<String, Object>> statusV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            long afterSequence) {
        return select(lease).statusV4(lease, session, reference, afterSequence);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancelV4(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
        return select(lease).cancelV4(lease, session, reference);
    }

    @Override
    public CompletionStage<Void> acknowledgeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> result,
            Map<String, Object> receipt) {
        return select(lease).acknowledgeV4(lease, session, reference, result, receipt);
    }

    @Override
    public CompletionStage<Map<String, Object>> extensionControl(
            RuntimeBindingRecord runtime,
            String harnessSessionId,
            Map<String, Object> operation) {
        return select(runtime).extensionControl(runtime, harnessSessionId, operation);
    }

    @Override
    public CompletionStage<Void> reclaimMcp(RuntimeLease lease, RuntimeSession session) {
        return select(lease).reclaimMcp(lease, session);
    }

    @Override
    public CompletionStage<List<Map<String, Object>>> mcpDefinitions(
            RuntimeBindingRecord runtime) {
        return select(runtime).mcpDefinitions(runtime);
    }

    @Override
    public CompletionStage<RuntimeAttestation> attest(
            RuntimeLease lease, RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return select(lease).attest(lease, request, seed);
    }

    @Override
    public CompletionStage<Map<String, Object>> installContext(
            RuntimeBindingRecord runtime,
            RuntimeSessionRecord session,
            String operationId,
            ContextBinding binding) {
        return select(runtime).installContext(runtime, session, operationId, binding);
    }

    @Override
    public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
        return select(lease).acquire(lease, session);
    }

    @Override
    public CompletionStage<Map<String, Object>> installPublisher(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> publisher,
            Long writerGeneration) {
        return select(lease).installPublisher(lease, session, publisher, writerGeneration);
    }

    @Override
    public CompletionStage<Map<String, Object>> acknowledge(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> receipt) {
        return select(lease).acknowledge(lease, session, reference, receipt);
    }

    @Override
    public CompletionStage<Object> control(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> operation) {
        return select(lease).control(lease, session, operation);
    }

    @Override
    public CompletionStage<Map<String, Object>> execute(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
        return select(lease).execute(lease, session, reference);
    }

    @Override
    public CompletionStage<Map<String, Object>> execute(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> payload) {
        return select(lease).execute(lease, session, reference, payload);
    }

    @Override
    public CompletionStage<Void> acknowledgeV2(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
        return select(lease).acknowledgeV2(lease, session, reference);
    }

    @Override
    public CompletionStage<Void> detachPublisher(
            RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
        return select(lease).detachPublisher(lease, session, writerGeneration);
    }

    @Override
    public CompletionStage<Map<String, Object>> pullObservations(
            RuntimeLease lease,
            String executionCallId,
            long afterSeq,
            long ackThrough,
            int waitMs,
            int maxEntries) {
        return select(lease)
                .pullObservations(lease, executionCallId, afterSeq, ackThrough, waitMs, maxEntries);
    }

    @Override
    public CompletionStage<Void> installPublication(
            RuntimeLease lease, RuntimeSession session, RuntimePublicationGrant grant) {
        return select(lease).installPublication(lease, session, grant);
    }

    @Override
    public CompletionStage<Map<String, Object>> executeV3(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> capture) {
        return select(lease).executeV3(lease, session, reference, capture);
    }

    @Override
    public CompletionStage<Map<String, Object>> executeV3(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> payload,
            Map<String, Object> capture) {
        return select(lease).executeV3(lease, session, reference, payload, capture);
    }

    @Override
    public CompletionStage<Map<String, Object>> statusV3(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            long afterSequence) {
        return select(lease).statusV3(lease, session, reference, afterSequence);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancelV3(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
        return select(lease).cancelV3(lease, session, reference);
    }

    @Override
    public CompletionStage<Map<String, Object>> acknowledgeV3(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> receipt) {
        return select(lease).acknowledgeV3(lease, session, reference, receipt);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancel(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
        return select(lease).cancel(lease, session, reference);
    }

    @Override
    public CompletionStage<Map<String, Object>> status(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            long afterSequence) {
        return select(lease).status(lease, session, reference, afterSequence);
    }

    @Override
    public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
        return select(lease).release(lease, session);
    }

    @Override
    public CompletionStage<String> externalPublicationBegin(
            RuntimeLease lease,
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed,
            long registrationRevision,
            Map<String, Object> reference,
            Map<String, Object> capture,
            long expiresAt,
            String captureId) {
        return select(lease)
                .externalPublicationBegin(
                        lease,
                        request,
                        seed,
                        registrationRevision,
                        reference,
                        capture,
                        expiresAt,
                        captureId);
    }

    @Override
    public CompletionStage<Void> externalPublicationRenew(
            RuntimeLease lease,
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed,
            long registrationRevision,
            String channelId,
            long expiresAt) {
        return select(lease)
                .externalPublicationRenew(
                        lease, request, seed, registrationRevision, channelId, expiresAt);
    }

    @Override
    public CompletionStage<Map<String, Object>> externalPublicationRead(
            RuntimeLease lease,
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed,
            long registrationRevision,
            String channelId,
            String streamId,
            long sequence,
            long acknowledgedSequence) {
        return select(lease)
                .externalPublicationRead(
                        lease,
                        request,
                        seed,
                        registrationRevision,
                        channelId,
                        streamId,
                        sequence,
                        acknowledgedSequence);
    }

    @Override
    public CompletionStage<Void> externalPublicationAck(
            RuntimeLease lease,
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed,
            long registrationRevision,
            String channelId,
            long stdoutSequence,
            long stderrSequence) {
        return select(lease)
                .externalPublicationAck(
                        lease,
                        request,
                        seed,
                        registrationRevision,
                        channelId,
                        stdoutSequence,
                        stderrSequence);
    }

    @Override
    public CompletionStage<Boolean> externalPublicationReady(
            RuntimeLease lease,
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed,
            long registrationRevision) {
        return select(lease)
                .externalPublicationReady(lease, request, seed, registrationRevision);
    }

    @Override
    public CompletionStage<Void> stopExternalWorkspaceDrained(
            RuntimeLease lease,
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed,
            long registrationRevision) {
        return select(lease)
                .stopExternalWorkspaceDrained(lease, request, seed, registrationRevision);
    }

    @Override
    public void requireExecutionAdmission(RuntimeLease lease, RuntimeSession session) {
        select(lease).requireExecutionAdmission(lease, session);
    }

    @Override
    public CompletionStage<Boolean> releaseMount(RuntimeLease lease, RuntimeSession session) {
        return select(lease).releaseMount(lease, session);
    }

    @Override
    public CompletionStage<Boolean> releaseRetired(RuntimeLease lease, RuntimeSession session) {
        return select(lease).releaseRetired(lease, session);
    }

    @Override
    public CompletionStage<Void> reclaimMount(RuntimeLease lease, RuntimeSession session) {
        return select(lease).reclaimMount(lease, session);
    }

    @Override
    public CompletionStage<Void> reclaimRecoveryMount(RuntimeLease lease, RuntimeSession session) {
        return select(lease).reclaimRecoveryMount(lease, session);
    }
}
