package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceAcquisitionVerifier;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoverySupport;

import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;

/**
 * Workspace-shared workers whose Workspace is either registered durable
 * storage or an ephemeral directory owned by the original Sandbox.
 *
 * <p>This is internal provisioning, acquisition proof and drain plumbing, not
 * a public Hosted profile. It mints the shipped {@code managed-context/1} boot
 * plus the admitted {@code storage} member. Acquisition additionally requires
 * positive current storage continuity and independent original-worker attestation.
 * Public profile activation is separately gated by the control plane. The guarded
 * drain primitive is not blanket close support: {@link #supportsDrainedStop()}
 * stays {@code false}; kind eligibility never substitutes for saved-binding proof.
 *
 * <p>Trust boundary: the request only names a tenant-bound alias. Provider
 * identity, physical key, registration revision, alias path and mount root come
 * from {@link ExternalStorageRegistry}, never from the request, the provider
 * reply or the boot document. Any disagreement is a permanent refusal.
 */
public final class ExternalWorkspaceProvisioner extends ExternalRuntimeProvisioner
        implements ExternalWorkspaceAcquisitionVerifier, ExternalWorkspaceRecoverySupport {
    public static final String KIND = "external-workspace";
    private static final List<String> CONTINUITY = List.of("confirms", "denies", "unknown");
    /**
     * The evidence members this profile verifies. The design's wider set also
     * names {@code mountNonce}; the persisted registration cannot carry it yet
     * (S2), so it is refused rather than ignored and this tuple is the one both
     * documents state.
     */
    private static final Set<String> EVIDENCE_KEYS =
            Set.of("storageRef", "mountRoot", "continuity");
    private static final Set<String> TERMINATION_KEYS =
            Set.of("provisionRequestId", "runtimeIncarnation", "terminationId");
    private static final int MAX_TERMINATION_ID = 128;
    private final ExternalStorageRegistry registry;
    private final ExternalRuntimeClient client;
    private final String provider;
    private final String extensionCacheDirectory;

    public ExternalWorkspaceProvisioner(ExternalRuntimeClient client, ExternalStorageRegistry registry,
            String providerId, Duration startupTimeout) {
        this(client, registry, providerId, startupTimeout, new HttpRuntimeTransport(), null, null, true);
    }

    public ExternalWorkspaceProvisioner(ExternalRuntimeClient client, ExternalStorageRegistry registry,
            String providerId, Duration startupTimeout, String extensionCacheDirectory) {
        this(client, registry, providerId, startupTimeout, new HttpRuntimeTransport(), extensionCacheDirectory, null, true);
    }

    ExternalWorkspaceProvisioner(ExternalRuntimeClient client, ExternalStorageRegistry registry,
            String providerId, Duration startupTimeout, RuntimeTransport transport, String extensionCacheDirectory,
            RuntimeBindingRepository bindings) {
        this(client, registry, providerId, startupTimeout, transport, extensionCacheDirectory, bindings, false);
    }

    ExternalWorkspaceProvisioner(ExternalRuntimeClient client, ExternalStorageRegistry registry,
            String providerId, Duration startupTimeout, RuntimeTransport transport, String extensionCacheDirectory,
            RuntimeBindingRepository bindings, boolean ownsTransport) {
        this(client, registry, providerId, startupTimeout, transport, extensionCacheDirectory,
                bindings, false, ownsTransport);
    }

    ExternalWorkspaceProvisioner(ExternalRuntimeClient client, ExternalStorageRegistry registry,
            String providerId, Duration startupTimeout, RuntimeTransport transport, String extensionCacheDirectory,
            RuntimeBindingRepository bindings, boolean ownsClient, boolean ownsTransport) {
        super(client, providerId, startupTimeout, transport, bindings, ownsClient, ownsTransport);
        this.registry = Objects.requireNonNull(registry, "registry");
        this.client = client;
        this.provider = providerId;
        this.extensionCacheDirectory = extensionCacheDirectory;
        if (extensionCacheDirectory != null) {
            if (!(transport instanceof HttpRuntimeTransport http)) {
                throw new IllegalStateException("External extension execution requires HTTP Runtime transport");
            }
            http.withManagedExtensionCacheDirectory(extensionCacheDirectory, null);
        }
    }

    private static boolean executable(RuntimeProvisionRequest request) {
        return ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
                .equals(request.getScope().getCapabilityDigest());
    }

    private Map<String, Object> extensionConfiguration(RuntimeProvisionRequest request) {
        return executable(request) ? ManagedExtensionExecutionProfile.configuration(
                request.getScope().getCapabilityDigest(), extensionCacheDirectory, null) : null;
    }

    @Override
    protected Map<String, Object> handleConfiguration(RuntimeProvisionRequest request) {
        return executable(request)
                ? Map.of("managedExtensions", extensionConfiguration(request)) : Map.of();
    }

    @Override
    public String kind() {
        return KIND;
    }

    /** Structural selection only; not acquisition or execution authority. */
    public static boolean isWorkspaceRequest(RuntimeProvisionRequest request) {
        return WorkspaceExecutionProfile.isExternalWorkspaceRequest(request);
    }

    /** The external foreground-Shell placement carries its own handle version. */
    @Override
    protected int handleVersion(RuntimeProvisionRequest request) {
        return WorkspaceExecutionProfile.isExternalShellRequest(request)
                ? WorkspaceExecutionProfile.EXTERNAL_SHELL_HANDLE_VERSION : HANDLE_VERSION;
    }

    /**
     * Startup recovery sees only the handle, so both external Workspace
     * versions are recoverable; the per-request check still refuses a files
     * handle for a Shell request and the reverse.
     */
    @Override
    protected boolean admitsHandleVersion(int version) {
        return version == HANDLE_VERSION
                || version == WorkspaceExecutionProfile.EXTERNAL_SHELL_HANDLE_VERSION;
    }

    @Override
    protected boolean supportsReattach(RuntimeProvisionRequest request) {
        // Only the resident Workspace profile reattaches (design:
        // managed-external-reattach). The session-isolated arm keeps the
        // provision/observe shape: a provider without a reattach endpoint
        // would turn its UNKNOWN observation into a permanent conflict.
        return isWorkspaceRequest(request)
                && "workspace".equals(request.getScope().getIsolationClass());
    }

    /** Verifies the saved original for acquisition; never provisions a replacement. */
    public CompletionStage<Void> verifyAcquisition(RuntimeBindingRecord binding) {
        try {
            if (binding == null || !isWorkspaceRequest(binding.getRequest())
                    || binding.getState() != RuntimeBindingRecord.State.READY || binding.isDrainRequested()
                    || binding.getAttestationGeneration() <= 0) {
                throw refuse("external_workspace_acquisition_unverified", "Original Workspace binding is not ready.");
            }
            validatedSavedBoot(binding);
            var request = binding.getRequest();
            var seed = binding.getProvisionSeed();
            var handle = binding.getResourceHandle();
            var lease = binding.getLease();
            // Reconcile only the saved original. Unlike provision-only observation,
            // this same response must also positively confirm storage continuity.
            Executor inCaller = tracer().inCurrentContext();
            return client.observe(Map.of("protocolVersion", 1,
                    "provisionRequestId", seed.getProvisionRequestId(),
                    "identity", handle.getValue().get("identity"),
                    "handle", handle.getValue().get("provider"))).thenComposeAsync(response -> {
                        if (response == null || !Long.valueOf(1).equals(
                                BrokerValues.exactLong(response.get("protocolVersion")))) {
                            throw refuse("external_workspace_acquisition_unverified", "Original provider response is invalid.");
                        }
                        // This path brings the saved original up or repairs it,
                        // so the establishing probe runs — the same contract the
                        // base class documents for this flag.
                        ExternalStorageRegistry.RegisteredExternalStorage registered = binding(request);
                        requireOriginalReady(binding,
                                observation(request, seed, handle, response, true, registered));
                        if (!(response.get("storage") instanceof Map<?, ?> evidence)
                                || !(registered.ephemeral()
                                        ? "same-runtime"
                                        : "confirms").equals(
                                                evidence.get("continuity"))) {
                            throw new RuntimeBrokerException(503, "runtime_external_unavailable",
                                "External Workspace continuity is not confirmed.", true);
                        }
                        return transport.attest(lease, request, seed);
                    }, inCaller).thenAccept(attestation -> {
                        if (attestation == null
                                || !lease.getRuntimeInstanceId().equals(attestation.getRuntimeInstanceId())
                                || !seed.getGatewayIncarnation().equals(attestation.getRuntimeIncarnation())
                                || !lease.getLeaseId().equals(attestation.getLeaseId())
                                || lease.getEpoch() != attestation.getEpoch()
                                || !request.getScope().equals(attestation.getScope())
                                || !request.getStorageId().equals(attestation.getStorageId())
                                || !seed.getProvisionRequestId().equals(attestation.getProvisionRequestId())) {
                            throw refuse("runtime_broker_attestation_conflict", "Original Workspace attestation differs.");
                        }
                    });
        } catch (RuntimeException invalid) {
            return CompletableFuture.failedFuture(invalid);
        }
    }

    private static void requireOriginalReady(RuntimeBindingRecord binding, RuntimeObservation observed) {
        if (observed == null || observed.getOutcome() == RuntimeObservation.Outcome.UNKNOWN
                || observed.getOutcome() == RuntimeObservation.Outcome.STARTING) {
            throw new RuntimeBrokerException(503, "runtime_external_unavailable",
                    "Original Workspace readiness is unknown.", true);
        }
        if (observed.getStopEvidence() != null) {
            throw terminated();
        }
        var lease = binding.getLease();
        if (observed.getOutcome() != RuntimeObservation.Outcome.READY
                || !binding.getResourceHandle().equals(observed.getHandle())
                || !lease.getRuntimeInstanceId().equals(observed.getRuntimeInstanceId())
                || !lease.getEndpoint().equals(observed.getEndpoint())
                || !lease.getLeaseId().equals(observed.getLeaseId()) || lease.getEpoch() != observed.getEpoch()) {
            throw refuse("external_workspace_acquisition_unverified", "Original Workspace identity differs.");
        }
    }

    @Override
    public boolean supportsDrainedStopKind(String kind) {
        return KIND.equals(kind) && registry != null && client != null && transport != null;
    }

    @Override
    public RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
        return isWorkspaceRequest(binding.getRequest()) && !binding(binding.getRequest()).ephemeral() ? this : null;
    }

    @Override
    public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
        try {
            Map<String, Object> boot = validatedSavedBoot(binding);
            Map<?, ?> storage = (Map<?, ?>) boot.get("storage");
            return !"ephemeral".equals(storage.get("kind")) || executable(binding.getRequest());
        } catch (RuntimeBrokerException failure) {
            if (failure.isRetryable()) {
                throw failure;
            }
            return false;
        } catch (RuntimeException invalid) {
            return false;
        }
    }

    @Override
    public CompletionStage<RuntimeDrainReceipt> recoverDrainReceipt(RuntimeBindingRecord binding) {
        if (binding.getState() != RuntimeBindingRecord.State.DRAINING || !binding.isDrainRequested()
                || !WorkspaceExecutionProfile.isSessionFilesRequest(binding.getRequest())) {
            throw refuse("workspace_close_identity_unverified", "External file drain is not authorized.");
        }
        var storage = (Map<?, ?>) validatedSavedBoot(binding).get("storage");
        long revision = ((Number) storage.get("registrationRevision")).longValue();
        return transport.recoverExternalFileDrain(binding.getLease(), binding.getRequest(),
                binding.getProvisionSeed(), revision).thenApply(confirmed -> confirmed
                        ? new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                                binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now())
                        : null);
    }

    @Override
    public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
        try {
            if (binding == null || !binding.isDrainRequested()) {
                throw refuse("workspace_close_identity_unverified", "External Workspace drain is not authorized.");
            }
            boolean extensions = executable(binding.getRequest());
            Map<String, Object> boot = validatedSavedBoot(binding);
            Map<?, ?> storage = (Map<?, ?>) boot.get("storage");
            if ("ephemeral".equals(storage.get("kind")) && !extensions) {
                throw refuse("ephemeral_workspace_recovery_required",
                        "Ephemeral Workspace cannot be remounted.");
            }
            long revision = ((Number) storage.get("registrationRevision")).longValue();
            var stop = transport.stopExternalWorkspaceDrained(binding.getLease(), binding.getRequest(),
                    binding.getProvisionSeed(), revision).toCompletableFuture();
            // The attested Worker confirms drained only after retiring its extension lifecycle.
            String mode = extensions
                    ? ManagedExtensionExecutionProfile.mode(binding.getRequest().getScope().getCapabilityDigest()) : null;
            var receipt = stop.thenApply(ignored -> {
                RuntimeDrainReceipt value = new RuntimeDrainReceipt(binding.getBindingId(),
                        binding.getGeneration(), binding.getProvisionSeed().getProvisionRequestId(),
                        binding.getResourceHandle(), Instant.now(), mode, extensions ? "process_group" : null);
                forgetPlacement(binding.getRequest(), binding.getProvisionSeed());
                return value;
            });
            receipt.whenComplete((ignored, error) -> {
                if (receipt.isCancelled()) {
                    stop.cancel(true);
                }
            });
            return receipt;
        } catch (RuntimeException invalid) {
            return CompletableFuture.failedFuture(invalid);
        }
    }

    /**
     * The registered alias id <em>is</em> the Workspace id, so selecting it makes
     * the request managed-context and carries the storage binding explicitly
     * instead of letting the boot guess one.
     *
     * <p>A scope that does not admit the Hosted Workspace capability digest is not
     * storage-bound: it keeps the base (scratch-shaped) request and fails closed in
     * {@link #validateProfile} rather than being silently re-typed as a Workspace
     * placement with an unregistered binding.
     */
    @Override
    public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
        if (!WorkspaceExecutionProfile.admitsExternalWorkspaceDigest(scope.getCapabilityDigest())
                && !WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST.equals(scope.getCapabilityDigest())) {
            return super.createRequest(scope, isolationKey);
        }
        return new RuntimeProvisionRequest(scope, isolationKey, KIND, scope.getWorkspaceId());
    }

    @Override
    protected void validateProfile(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        if (executable(request) && extensionCacheDirectory == null) {
            throw refuse("external_extension_execution_unavailable", "External extension execution is not configured.");
        }
        if (!request.isManagedContext()) {
            throw refuse("external_workspace_storage_required",
                    "External Workspace provisioning requires a registered storage binding.");
        }
    }

    /**
     * The shipped worker admits a boot-v2 document only with a {@code storage}
     * member whose {@code mountRoot} equals the context {@code mountRoot}, under
     * {@code session} isolation and the Workspace capability digest.
     */
    @Override
    protected Map<String, Object> bootDocument(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        ExternalStorageRegistry.RegisteredExternalStorage storage = binding(request);
        Map<String, Object> boot = new LinkedHashMap<>(ManagedContextProtocol.boot(request, seed, extensionConfiguration(request)).toWire());
        boot.put("storage", storage.bootStorage(seed));
        return Map.copyOf(boot);
    }

    /**
     * A provider may report storage continuity on {@code RUNNING}. Present evidence
     * must corroborate the registration; absent evidence keeps the phase-1
     * meaning because this profile authorizes no writes yet.
     */
    @Override
    protected RuntimeObservation observation(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, Map<String, Object> response, boolean establishing) {
        return observation(request, seed, handle, response, establishing, binding(request));
    }

    private RuntimeObservation observation(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, Map<String, Object> response, boolean establishing,
            ExternalStorageRegistry.RegisteredExternalStorage registered) {
        Object reported = response.get("storage");
        // The external foreground-Shell lane is session-isolated by contract,
        // so its registration is durable even when a scratch-shaped alias
        // would otherwise be read as ephemeral. It also needs positive
        // publication readiness, which the files lane never asks for.
        boolean shell = WorkspaceExecutionProfile.isExternalShellRequest(request);
        // Only durable storage outlives the Worker, so only there may another Worker follow.
        if (reported == null && response.get("termination") != null && "GONE".equals(response.get("state"))
                && !registered.ephemeral() && supportsReattach(request)) {
            return terminated(request, seed, handle, response.get("termination"));
        }
        if (registered.ephemeral()) {
            if (shell) {
                throw refuse("external_shell_storage_required",
                        "External foreground Shell requires durable registered storage.");
            }
            if (reported == null) {
                // Absent evidence keeps the phase-1 meaning on every state,
                // RUNNING included: this profile authorizes no writes yet.
                return super.observation(request, seed, handle, response, establishing);
            }
            if (!"RUNNING".equals(response.get("state"))) {
                throw refuse("ephemeral_workspace_identity_mismatch",
                        "Unexpected ephemeral evidence.");
            }
            if (!(reported instanceof Map<?, ?> evidence)
                    || !evidence.keySet().equals(Set.of("kind", "provisionRequestId",
                            "runtimeIncarnation", "mountRoot", "continuity"))
                    || !"ephemeral".equals(evidence.get("kind"))
                    || !seed.getProvisionRequestId().equals(
                            evidence.get("provisionRequestId"))
                    || !seed.getGatewayIncarnation().equals(
                            evidence.get("runtimeIncarnation"))
                    || !registered.mountRoot().equals(evidence.get("mountRoot"))) {
                throw refuse("ephemeral_workspace_identity_mismatch",
                        "Ephemeral evidence does not identify the original runtime.");
            }
            if ("unknown".equals(evidence.get("continuity"))) {
                return RuntimeObservation.unknown(handle);
            }
            if (!"same-runtime".equals(evidence.get("continuity"))) {
                throw refuse("ephemeral_workspace_continuity_lost",
                        "Original ephemeral runtime continuity is lost.");
            }
            return super.observation(request, seed, handle, response, establishing);
        }
        if (reported != null || shell) {
            if (shell && reported == null) {
                // Absent continuity with RUNNING is not proof of readiness:
                // retry, adopt nothing, replace nothing. Any other state
                // (GONE included) must follow the base mapper — a vanished
                // external worker is never silently replaced.
                if ("RUNNING".equals(response.get("state"))) {
                    return RuntimeObservation.unknown(handle);
                }
                return super.observation(request, seed, handle, response, establishing);
            }
            if (!"RUNNING".equals(response.get("state"))
                    || !(reported instanceof Map<?, ?> evidence)) {
                throw refuse("external_storage_registration_mismatch",
                        "External storage evidence does not match the registration.");
            }
            // The registration record cannot persist a mount nonce yet, so a
            // reported nonce cannot be verified. Refuse it explicitly instead of
            // accepting a member this profile would silently ignore.
            if (evidence.containsKey("mountNonce")) {
                throw refuse("external_storage_registration_mismatch",
                        "External storage evidence carries a mount nonce this profile"
                                + " cannot verify yet.");
            }
            if (!evidence.keySet().equals(EVIDENCE_KEYS)
                    || !CONTINUITY.contains(String.valueOf(evidence.get("continuity")))) {
                throw refuse("external_storage_registration_mismatch",
                        "External storage evidence does not match the registration.");
            }
            if (!storageRef(registered).equals(evidence.get("storageRef"))
                    || !registered.mountRoot().equals(evidence.get("mountRoot"))) {
                throw refuse("external_storage_registration_mismatch",
                        "External storage evidence does not match the registration.");
            }
            if ("denies".equals(evidence.get("continuity"))) {
                throw refuse("external_storage_continuity_denied",
                        "External storage continuity is denied.");
            }
            if ("unknown".equals(evidence.get("continuity"))) {
                // Indeterminate continuity loses readiness evidence but never
                // ownership: retry, adopt nothing, replace nothing.
                return RuntimeObservation.unknown(handle);
            }
        }
        RuntimeObservation observed = super.observation(request, seed, handle, response, establishing);
        if (!shell || !establishing || observed.getOutcome() != RuntimeObservation.Outcome.READY) {
            return observed;
        }
        // RUNNING plus confirmed continuity still does not prove the worker
        // can capture a foreground Shell: its own publication lane has to
        // answer for this exact lease, revision and incarnation. An unanswered
        // probe loses readiness, never ownership. This runs only while the
        // placement is being established or reconciled — repeating it on every
        // live confirm would add an attested exchange to each dispatch, and the
        // dispatch itself already refuses honestly against a closed channel.
        return publicationReady(request, seed, observed, registered.registrationRevision())
                ? observed : RuntimeObservation.unknown(handle);
    }

    /** The provider states that nothing of this exact Worker can write any more; a record about another one is a conflict. */
    private static RuntimeObservation terminated(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, Object reported) {
        if (!(reported instanceof Map<?, ?> termination)
                || !termination.keySet().equals(TERMINATION_KEYS)
                || !seed.getProvisionRequestId().equals(termination.get("provisionRequestId"))
                || !seed.getGatewayIncarnation().equals(termination.get("runtimeIncarnation"))
                || !(termination.get("terminationId") instanceof String id)
                || id.isBlank() || id.length() > MAX_TERMINATION_ID) {
            throw conflict();
        }
        return RuntimeObservation.notFound(
                evidence(request, seed, handle, id, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST),
                evidence(request, seed, handle, id, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED));
    }

    private static RuntimeRecoveryEvidence evidence(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, String terminationId, RuntimeRecoveryEvidence.Fact fact) {
        return new RuntimeRecoveryEvidence(terminationId, fact, RuntimeRecoveryEvidence.PROVIDER_TERMINATION,
                Instant.now(), request.getStorageId(), seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle);
    }

    private boolean publicationReady(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeObservation observed, long registrationRevision) {
        RuntimeLease probe = new RuntimeLease(observed.getRuntimeInstanceId(), observed.getEndpoint(),
                seed.getToken(), observed.getLeaseId(), observed.getEpoch());
        try {
            return Boolean.TRUE.equals(transport
                    .externalPublicationReady(probe, request, seed, registrationRevision)
                    .toCompletableFuture().join());
        } catch (RuntimeException failure) {
            return false;
        }
    }

    /**
     * The canonical storage identity digest the provider echoes as
     * {@code storageRef}: sorted-key JSON of the registered identity, SHA-256,
     * lowercase hex. The token-free discipline is the same one the handle uses.
     */
    static String storageRef(ExternalStorageRegistry.RegisteredExternalStorage storage) {
        // Canonical JSON (members sorted by name, integers as JSON integers,
        // SHA-256 lowercase hex) over exactly the registered identity tuple the
        // design documents: providerId, physicalKey, registrationRevision.
        return canonicalDigest(Map.of(
                "providerId", storage.providerId(),
                "physicalKey", storage.physicalKey(),
                "registrationRevision", storage.registrationRevision()));
    }

    private ExternalStorageRegistry.RegisteredExternalStorage binding(RuntimeProvisionRequest request) {
        String tenant = request.getScope().getTenantId();
        String alias = request.getStorageId();
        Optional<ExternalStorageRegistry.RegisteredExternalStorage> found;
        try {
            found = registry.find(tenant, alias);
        } catch (RuntimeBrokerException error) {
            throw error;
        } catch (RuntimeException failure) {
            // A registry read that could not complete is not evidence of absence:
            // keep the placement adoptable so the Broker retries it.
            throw new RuntimeBrokerException(503, "runtime_external_unavailable",
                    "External Runtime provider is unavailable.", true);
        }
        if (found.isEmpty()) {
            throw refuse("external_storage_registration_not_found",
                    "No external storage registration matches this Workspace.");
        }
        ExternalStorageRegistry.RegisteredExternalStorage storage = found.get();
        if (storage.ephemeral() && !tenant.equals(storage.ephemeralTenantId())
                || !alias.equals(storage.tenantWorkspaceId())
                || !request.getScope().getWorkspaceId().equals(storage.tenantWorkspaceId())
                || !provider.equals(storage.providerId())
                || storage.isolationClass() != null && !storage.isolationClass().equals(request.getScope().getIsolationClass())
                || !request.getScope().getCanonicalCwd().equals(storage.mountRoot())
                || (!WorkspaceExecutionProfile.admitsExternalWorkspaceDigest(request.getScope().getCapabilityDigest())
                        && !WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST.equals(request.getScope().getCapabilityDigest()))) {
            throw refuse("external_storage_registration_mismatch",
                    "The external storage registration does not match this placement.");
        }
        return storage;
    }

    private static RuntimeBrokerException refuse(String code, String message) {
        return new RuntimeBrokerException(409, code, message, false);
    }
}
