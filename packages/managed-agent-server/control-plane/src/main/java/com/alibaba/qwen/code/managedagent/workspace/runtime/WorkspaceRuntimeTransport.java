package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedExtensionCommandProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedExtensionProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHookProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedMcpProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedMonitorProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedShellProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedTerminalProtocol;

import java.net.ConnectException;
import java.net.http.HttpConnectTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;

import static com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.isExternalWorkspaceExecutionRequest;

public final class WorkspaceRuntimeTransport implements RuntimeTransport {
    private static final String UNREACHABLE = "managed_runtime_unreachable";
    private static final String UNSTARTED = "The Runtime worker restarted or is not reachable, so this tool was not started.";

    private final WorkspacePhysicalTransport delegate;
    private final WorkspaceRuntimeResolver resolver;
    private final Function<String, ContextBinding> savedBindings;
    private final WorkspaceExecutionStore ownership;
    private final RuntimeBindingRepository bindings;
    private final RuntimeSessionRepository sessions;
    private final Function<RuntimeBindingRecord, CompletionStage<Void>> verifyExternalAcquisition;
    private Function<RuntimeBindingRecord, CompletionStage<Void>> verifyConfinedHandback =
            ignored -> CompletableFuture.failedFuture(WorkspaceExecutionProfile.confinementUnavailable());

    public void configureConfinedHandback(Function<RuntimeBindingRecord, CompletionStage<Void>> verifier) {
        verifyConfinedHandback = Objects.requireNonNull(verifier);
    }

    @Override
    public void requireExecutionAdmission(RuntimeLease lease, RuntimeSession session) {
        if (managed(session) && (confined(session) || resolver != null && resolver.privateRootEnabled())) {
            context(lease, session, true);
        }
    }

    private static boolean confined(RuntimeSession session) {
        return WorkspaceExecutionProfile.isConfined(session.getScope().getCapabilityDigest());
    }
    // READY Sessions whose mount went back early (#13800): the worker still
    // holds their installation, so their full release must reach it even
    // though the holder is already gone. In memory only — a Broker restart
    // drops the debt and leaves it to the worker's own lifetime.
    private final Set<String> detachOwed = ConcurrentHashMap.newKeySet();

    public WorkspaceRuntimeTransport(WorkspacePhysicalTransport delegate, WorkspaceRuntimeResolver resolver,
            WorkspaceExecutionStore ownership, RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions) {
        this(delegate, resolver, ownership, bindings, sessions,
                ignored -> CompletableFuture.failedFuture(WorkspaceExecutionStore.unavailable()));
    }

    public WorkspaceRuntimeTransport(WorkspacePhysicalTransport delegate,
            WorkspaceRuntimeResolver resolver,
            WorkspaceExecutionStore ownership, RuntimeBindingRepository bindings, RuntimeSessionRepository sessions,
            Function<RuntimeBindingRecord, CompletionStage<Void>> verifyExternalAcquisition) {
        this.verifyExternalAcquisition = Objects.requireNonNull(verifyExternalAcquisition);
        this.delegate = delegate;
        this.resolver = resolver;
        this.savedBindings = resolver::savedBinding;
        this.ownership = ownership;
        this.bindings = bindings;
        this.sessions = sessions;
    }

    public WorkspaceRuntimeTransport(WorkspacePhysicalTransport delegate, WorkspaceExecutionStore ownership,
            RuntimeBindingRepository bindings, RuntimeSessionRepository sessions,
            Function<String, ContextBinding> savedBindings) {
        this.delegate = delegate;
        this.resolver = null;
        this.ownership = ownership;
        this.bindings = bindings;
        this.sessions = sessions;
        this.savedBindings = savedBindings;
        this.verifyExternalAcquisition = ignored -> CompletableFuture.failedFuture(WorkspaceExecutionStore.unavailable());
    }

    @Override
    public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return delegate.attest(lease, request, seed);
    }

    @Override
    public CompletionStage<Void> reclaimMcp(RuntimeLease lease, RuntimeSession session) {
        return delegate.reclaimMcp(lease, session);
    }

    @Override
    public CompletionStage<List<Map<String, Object>>> mcpDefinitions(RuntimeBindingRecord runtime) {
        RuntimeBindingRecord current = bindings.findById(runtime.getBindingId());
        if (current == null || current.getGeneration() != runtime.getGeneration()
                || !current.getRequest().equals(runtime.getRequest())
                || !Objects.equals(current.getProvisionSeed(), runtime.getProvisionSeed())
                || current.getState() != RuntimeBindingRecord.State.READY
                || current.isDrainRequested() || current.getLease() == null
                || !sameLease(current.getLease(), runtime.getLease())
                || !RuntimeProviderKinds.LOCAL_PROCESS.equals(current.getRequest().getProvisionerKind())
                && !(RuntimeProviderKinds.SSH_PROCESS.equals(current.getRequest().getProvisionerKind())
                        && ManagedExtensionExecutionProfile.admits(current.getRequest().getScope().getCapabilityDigest()))
                && !isExternalWorkspaceExecutionRequest(current.getRequest())
                || !WorkspaceExecutionProfile.admitsCapabilityDigest(current.getRequest().getScope().getCapabilityDigest())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (WorkspaceExecutionProfile.isConfined(current.getRequest().getScope().getCapabilityDigest())) {
            throw WorkspaceExecutionProfile.confinementDenied();
        }
        return delegate.mcpDefinitions(current);
    }

    @Override
    public CompletionStage<Map<String, Object>> extensionControl(RuntimeBindingRecord runtime,
            String harnessSessionId, Map<String, Object> operation) {
        RuntimeBindingRecord current = bindings.findById(runtime.getBindingId());
        if (current != null && WorkspaceExecutionProfile.isConfined(current.getRequest().getScope().getCapabilityDigest())) {
            throw WorkspaceExecutionProfile.confinementDenied();
        }
        if (current != null && RuntimeProviderKinds.EXTERNAL_WORKSPACE
                .equals(current.getRequest().getProvisionerKind()) && !isExternalWorkspaceExecutionRequest(current.getRequest())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        ContextBinding saved = savedBindings.apply(harnessSessionId);
        boolean recovery = ManagedExtensionProtocol.isRecovery(operation);
        if (current == null || current.getGeneration() != runtime.getGeneration()
                || !current.getRequest().equals(runtime.getRequest())
                || !Objects.equals(current.getProvisionSeed(), runtime.getProvisionSeed())
                || current.getLease() == null || !sameLease(current.getLease(), runtime.getLease())
                || current.getState() != RuntimeBindingRecord.State.READY
                && !(recovery && current.getState() == RuntimeBindingRecord.State.DRAINING)
                || !recovery && current.isDrainRequested() || saved == null
                || !saved.getTenantId().equals(current.getRequest().getScope().getTenantId())
                || !saved.getWorkspaceId().equals(current.getRequest().getScope().getWorkspaceId())
                || !Long.toString(saved.getWorkspaceGeneration()).equals(current.getRequest().getScope().getWorkspaceGeneration())
                || !saved.getStorageId().equals(current.getRequest().getStorageId())
                || !(isExternalWorkspaceExecutionRequest(current.getRequest())
                        && com.alibaba.qwen.code.runtimebroker.HarnessOwnership.sharesRuntimeSessions(current.getRequest()))
                        && !harnessSessionId.equals(current.getRequest().getIsolationKey())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return delegate.extensionControl(current, harnessSessionId, saved, operation);
    }

    @Override
    public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            return delegate.acquire(lease, session);
        }
        Context context = context(lease, session, true);
        if (external(context)) {
            ownership.requireExternalExecution(context.binding());
            return verifyExternalAcquisition.apply(context.runtime()).thenCompose(ignored -> {
                ownership.claim(context.binding(), context.session(), context.runtime(), bindings);
                try {
                    return installAndActivate(context)
                            .thenCompose(activated -> verifyExternalAcquisition.apply(context.runtime()))
                            .thenAccept(verified -> {
                                context(lease, session, true);
                                assertHeld(context);
                            }).exceptionally(error -> { throw acquireUncertain(error); });
                } catch (RuntimeException error) {
                    throw acquireUncertain(error);
                }
            });
        }
        // Reject a missing directory before a new claim can strand storage ownership.
        if (RuntimeProviderKinds.LOCAL_PROCESS.equals(context.runtime().getRequest().getProvisionerKind())) {
            WorkspaceRuntimeResolver.requireDirectory(session.getScope().getCanonicalCwd(), context.binding().getCwdRelative());
        } else if (RuntimeProviderKinds.SSH_PROCESS.equals(context.runtime().getRequest().getProvisionerKind()) && resolver != null) {
            try {
                resolver.verifyInstallable(context.binding(), context.binding().getCwdRelative());
            } catch (RuntimeBrokerException error) {
                // Nothing is claimed yet, so the probe verdict is a definite
                // refusal: surface the workspace_unavailable contract the
                // Hosted tool turn recognizes instead of the ssh_runtime_*
                // verdict an unrecognized code would park into Session
                // recovery. The original verdict stays as the cause.
                throw WorkspaceExecutionStore.unavailable(error);
            }
        } else {
            throw WorkspaceExecutionStore.unavailable();
        }
        ownership.claim(context.binding(), context.session());
        // Failure retains ownership: a missing response cannot prove the worker did nothing.
        try {
            return installAndActivate(context)
                    .thenAccept(ignored -> {
                        context(lease, session, true);
                        assertHeld(context);
                    })
                    .exceptionally(error -> {
                        throw acquireUncertain(error);
                    });
        } catch (RuntimeException error) {
            throw acquireUncertain(error);
        }
    }

    private CompletionStage<Void> installAndActivate(Context context) {
        return delegate.installContext(context.runtime(), context.session(),
                UUID.nameUUIDFromBytes(context.session().getSession().getRuntimeSessionId()
                        .getBytes(StandardCharsets.UTF_8)).toString(), context.binding())
                .thenCompose(installed -> delegate.activateWorkspace(context.runtime(), context.session(),
                        context.binding(), true));
    }

    private static RuntimeBrokerException acquireUncertain(Throwable cause) {
        return new RuntimeBrokerException(503, "runtime_session_acquire_failed",
                "Workspace acquisition failed after storage was claimed.", false, cause);
    }

    @Override
    public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference) {
        Context captureContext = null;
        boolean external = false;
        if (managed(session)) {
            try {
                Context context = context(lease, session, true);
                external = external(context);
                if (external && "grep_search".equals(reference.get("toolName")) && !context.grepSupported()) {
                    var refusal = notStarted("workspace_tool_unsupported",
                            "The external workspace does not support grep_search.", v3(reference));
                    refusal.put(ToolExecutionRecord.REFUSED_BEFORE_DISPATCH, true);
                    return CompletableFuture.completedFuture(refusal);
                }
                requireExternalFile(context, reference);
                if (confined(session) && !WorkspaceExecutionProfile.allowsConfinedShell(
                        reference.get("toolName"), reference.get("input"))) {
                    throw WorkspaceExecutionProfile.confinementDenied();
                }
                ownership.requireExternalExecution(context.binding());
                if (external(context) && context.session().getState() != RuntimeSessionRecord.State.READY) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                assertHeld(context);
                if (v3(reference)) {
                    captureContext = requireWorkerCapture(context);
                }
            } catch (RuntimeException error) {
                // These checks precede HTTP dispatch, so no tool could have started.
                return CompletableFuture.completedFuture(refusedBeforeDispatch(error, v3(reference)));
            }
        }
        if (v3(reference)) {
            if (captureContext == null || !"run_shell_command".equals(reference.get("toolName"))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            Map<String, Object> capture = Map.of("tenantId", session.getScope().getTenantId(),
                    "sessionId", session.getHarnessSessionId(), "turnId", reference.get("promptId"),
                    "executionCallId", reference.get("executionCallId"),
                    "bindingGeneration", Long.toString(captureContext.runtime().getGeneration()),
                    "capturePolicy", "complete_required");
            var call = delegate.executeV3(lease, session, wireReference(reference), capture).thenApply(answer -> {
                if (!"settled".equals(answer.get("state")) || !(answer.get("result") instanceof Map<?, ?>)) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                @SuppressWarnings("unchecked")
                Map<String, Object> result = (Map<String, Object>) answer.get("result");
                return result;
            });
            return external ? settleUnstarted(call, code -> notStarted(code, UNSTARTED, true)) : call;
        }
        var call = delegate.execute(lease, session, reference);
        return external && !ProviderRuntimeProtocol.isReference(reference)
                ? settleUnstarted(call, code -> notStarted(code, UNSTARTED, false)) : call;
    }

    @Override
    public CompletionStage<Void> installPublication(RuntimeLease lease,
            RuntimeSession session, RuntimePublicationGrant grant) {
        Context context = requireOwnedContext(lease, session);
        // External placements move foreground Shell captures through the
        // Broker-owned pull lane and never install control-plane credentials on
        // the worker.
        if (external(context)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        assertHeld(context);
        return delegate.installPublication(lease, session, grant);
    }

    @Override
    public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> payload, Map<String, Object> capture) {
        Context context;
        try {
            context = requireOwnedWorkspace(lease, session);
        } catch (RuntimeException error) {
            return CompletableFuture.completedFuture(
                    Map.of("state", "settled", "result", refusedBeforeDispatch(error, true)));
        }
        var call = delegate.executeV3(lease, session, reference, payload, capture);
        return external(context) ? settleUnstarted(call, code -> Map.of("state", "settled",
                "result", notStarted(code, UNSTARTED, true))) : call;
    }

    private static Map<String, Object> refusedBeforeDispatch(RuntimeException error, boolean capture) {
        return notStarted(error instanceof RuntimeBrokerException refusal ? refusal.getCode() : "workspace_unavailable",
                "Workspace execution was refused before dispatch.", capture);
    }

    private static Map<String, Object> notStarted(String code, String message, boolean capture) {
        Map<String, Object> result = new LinkedHashMap<>(Map.of("executionStatus", "not_started",
                "responseParts", List.of(), "error", Map.of("type", code, "message", message)));
        if (capture) {
            result.put("capture", null);
        }
        return result;
    }

    // An external worker can restart or be down while its binding stays valid. A call is sent once, a worker
    // refuses an unknown context before it records the call, and a connection that never opened carried nothing:
    // these two prove that no tool started. Every other failure leaves the outcome unknown.
    private static CompletionStage<Map<String, Object>> settleUnstarted(CompletionStage<Map<String, Object>> call,
            Function<String, Map<String, Object>> settled) {
        return call.exceptionallyCompose(error -> {
            String code = neverConnected(error) ? UNREACHABLE
                    : unwrap(error) instanceof RuntimeBrokerException refusal
                            && "managed_context_unavailable".equals(refusal.getCode()) ? refusal.getCode() : null;
            return code == null ? CompletableFuture.failedFuture(error)
                    : CompletableFuture.completedFuture(settled.apply(code));
        });
    }

    // The Harness may refuse a file change only when its preparation provably did not reach the worker.
    private static CompletionStage<Object> namingUnreachable(CompletionStage<Object> answer) {
        return answer.exceptionallyCompose(error -> CompletableFuture.failedFuture(neverConnected(error)
                ? new RuntimeBrokerException(503, UNREACHABLE, "The Runtime worker is not reachable.", true, unwrap(error))
                : error));
    }

    private static boolean neverConnected(Throwable error) {
        return unwrap(error) instanceof RuntimeBrokerException failure
                && (failure.getCause() instanceof ConnectException
                        || failure.getCause() instanceof HttpConnectTimeoutException);
    }

    private static Throwable unwrap(Throwable error) {
        return error instanceof CompletionException && error.getCause() != null ? unwrap(error.getCause()) : error;
    }

    @Override
    public CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            long afterSequence) {
        requireOriginalRuntime(lease, session);
        return delegate.statusV3(lease, session, reference, afterSequence);
    }

    @Override
    public boolean supportsBackgroundWork(RuntimeLease lease) {
        return delegate.supportsBackgroundWork(lease);
    }

    @Override
    public CompletionStage<String> fence(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        requireOriginalRuntime(lease, session);
        return delegate.fence(lease, session, reference);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancelV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        requireOriginalRuntime(lease, session);
        return delegate.cancelV3(lease, session, reference);
    }

    @Override
    public CompletionStage<Void> acknowledgeV2(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference) {
        if (!managed(session)) {
            return delegate.acknowledgeV2(lease, session, reference);
        }
        Context context = requireOriginalRuntime(lease, session);
        if (external(context)) {
            ownership.assertOriginalExternal(context.binding(), context.session(), context.runtime(), bindings);
        }
        return delegate.acknowledgeV2(lease, session, reference);
    }

    @Override
    public CompletionStage<Map<String, Object>> executeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> payload,
            Map<String, Object> capture) {
        requireOwnedWorkspace(lease, session);
        if (capture == null && v3(reference)) {
            Context original = context(lease, session, true);
            Context held = requireWorkerCapture(original);
            capture =
                    Map.of(
                            "tenantId",
                            session.getScope().getTenantId(),
                            "sessionId",
                            session.getHarnessSessionId(),
                            "turnId",
                            reference.get("promptId"),
                            "executionCallId",
                            reference.get("executionCallId"),
                            "bindingGeneration",
                            Long.toString(held.runtime().getGeneration()),
                            "capturePolicy",
                            "complete_required");
        }
        return delegate.executeV4(lease, session, reference, payload, capture);
    }

    @Override
    public CompletionStage<Map<String, Object>> statusV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            long afterSequence) {
        requireOriginalRuntime(lease, session);
        return delegate.statusV4(lease, session, reference, afterSequence);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancelV4(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
        requireOriginalRuntime(lease, session);
        return delegate.cancelV4(lease, session, reference);
    }

    @Override
    public CompletionStage<Void> acknowledgeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> result,
            Map<String, Object> receipt) {
        Context context = requireOriginalRuntime(lease, session);
        if (external(context)) {
            ownership.assertOriginalExternal(context.binding(), context.session(), context.runtime(), bindings);
        }
        return delegate.acknowledgeV4(lease, session, reference, result, receipt);
    }

    @Override
    public CompletionStage<Map<String, Object>> acknowledgeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> receipt) {
        requireOriginalRuntime(lease, session);
        return delegate.acknowledgeV3(lease, session, reference, receipt);
    }

    private Context requireOwnedWorkspace(RuntimeLease lease, RuntimeSession session) {
        Context context = requireOwnedContext(lease, session);
        assertHeld(context);
        return context;
    }

    private Context requireOwnedContext(RuntimeLease lease, RuntimeSession session) {
        if (confined(session)) {
            throw WorkspaceExecutionProfile.confinementDenied();
        }
        if (!managed(session)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Context context = context(lease, session, true);
        if (external(context)
                && !WorkspaceExecutionProfile.isExternalShellRequest(context.runtime().getRequest())
                && !isExternalWorkspaceExecutionRequest(context.runtime().getRequest())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (isExternalWorkspaceExecutionRequest(context.runtime().getRequest())
                && context.session().getState() != RuntimeSessionRecord.State.READY) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return context;
    }

    private Context requireOriginalRuntime(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return context(lease, session, false);
    }

    @Override
    public CompletionStage<Map<String, Object>> installPublisher(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> publisher, Long writerGeneration) {
        if (confined(session)) {
            throw WorkspaceExecutionProfile.confinementDenied();
        }
        if (!managed(session)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Context context = requireWorkerCapture(context(lease, session, true));
        assertHeld(context);
        return delegate.installPublisherV3(lease, session, publisher, writerGeneration);
    }

    @Override
    public CompletionStage<Void> detachPublisher(
            RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
        if (confined(session)) {
            throw WorkspaceExecutionProfile.confinementDenied();
        }
        if (!managed(session)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        requireWorkerCapture(context(lease, session, false));
        return delegate.detachPublisherV3(lease, session, writerGeneration);
    }

    @Override
    public CompletionStage<Map<String, Object>> pullObservations(
            RuntimeLease lease, String executionCallId, long afterSeq,
            long ackThrough, int waitMs, int maxEntries) {
        return delegate.pullObservationsV3(
                lease, executionCallId, afterSeq, ackThrough, waitMs, maxEntries);
    }

    @Override
    public CompletionStage<Map<String, Object>> acknowledge(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference, Map<String, Object> receipt) {
        if (!managed(session) || !v3(reference)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Context context = context(lease, session, false);
        if (WorkspaceExecutionProfile.usesExternalBrokerPull(context.runtime().getRequest())) {
            // The external worker holds no control-plane credential: this lane's
            // publication lives in the control plane and the Broker is its
            // producer. The ownership proof still runs; only the local-capture
            // requirement belongs to the other lane.
            assertHeld(context);
        } else {
            requireWorkerCapture(context);
        }
        return delegate.acknowledgeV3(lease, session, wireReference(reference), receipt)
                .thenApply(WorkspaceRuntimeTransport::projectStatus);
    }

    @Override
    public CompletionStage<Map<String, Object>> status(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference, long afterSequence) {
        if (v3(reference)) {
            if (!managed(session)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            requireWorkerCapture(context(lease, session, false));
            return delegate.statusV3(lease, session, wireReference(reference), afterSequence)
                    .thenApply(WorkspaceRuntimeTransport::projectStatus);
        }
        return delegate.status(lease, session, reference, afterSequence);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference) {
        if (v3(reference)) {
            if (!managed(session)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            requireWorkerCapture(context(lease, session, false));
            return delegate.cancelV3(lease, session, wireReference(reference))
                    .thenApply(WorkspaceRuntimeTransport::projectStatus);
        }
        return delegate.cancel(lease, session, reference);
    }

    private static boolean v3(Map<String, Object> reference) {
        return Integer.valueOf(3).equals(reference.get("runtimeProtocol"));
    }

    private static Context requireWorkerCapture(Context context) {
        if (!Set.of(RuntimeProviderKinds.LOCAL_PROCESS, RuntimeProviderKinds.SSH_PROCESS)
                .contains(context.runtime().getRequest().getProvisionerKind())
                && !isExternalWorkspaceExecutionRequest(context.runtime().getRequest())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return context;
    }

    private static Map<String, Object> wireReference(Map<String, Object> reference) {
        Map<String, Object> wire = new LinkedHashMap<>();
        for (String field : List.of("sessionId", "promptId", "callId", "toolName", "input")) {
            if (reference.containsKey(field)) {
                wire.put(field, reference.get(field));
            }
        }
        wire.put("argsDigest", reference.get("inputDigest"));
        return Map.copyOf(wire);
    }

    private static Map<String, Object> projectStatus(Map<String, Object> answer) {
        Map<String, Object> status = new LinkedHashMap<>();
        status.put("state", answer.get("state"));
        if (answer.containsKey("result")) {
            status.put("result", answer.get("result"));
        }
        return Map.copyOf(status);
    }

    @Override
    public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> operation) {
        if (ManagedExtensionProtocol.isOperation(operation)) {
            throw new RuntimeBrokerException(400, "runtime_control_operation_invalid",
                    "Extensions require the metadata control route.", false);
        }
        Context selected = null;
        if (managed(session)) {
            selected = context(lease, session, false);
            // Recovery of an existing user-shell hold must reach its original worker,
            // even after public shell admission is disabled or the binding is draining.
            boolean externalUserShellRecovery = ManagedTerminalProtocol.isRecovery(operation)
                    && WorkspaceTerminalRelayService.isExternalUserShellDigest(session.getScope().getCapabilityDigest());
            if (external(selected) && !isExternalWorkspaceExecutionRequest(selected.runtime().getRequest())
                    && !externalUserShellRecovery) {
                requireExternalControl(operation, session);
                // Snapshot settles capture debt on the original holder even after public admission is disabled.
                Context original = "snapshot".equals(operation.get("action"))
                        ? selected : authorizeContext(selected, session, false);
                if ("snapshot".equals(operation.get("action"))) {
                    if (!isHeld(original)) {
                        throw WorkspaceExecutionStore.unavailable();
                    }
                } else {
                    ownership.requireExternalExecution(original.binding());
                    assertHeld(original);
                }
                return namingUnreachable(delegate.control(lease, session, operation));
            }
            boolean extensionControl = ManagedExtensionExecutionProfile.admits(session.getScope().getCapabilityDigest())
                    && (ManagedMcpProtocol.isOperation(operation) || ManagedHookProtocol.isOperation(operation)
                            || ManagedExtensionCommandProtocol.isOperation(operation));
            if (RuntimeProviderKinds.SSH_PROCESS.equals(selected.runtime().getRequest().getProvisionerKind())
                    && !extensionControl && !externalUserShellRecovery
                    && !Set.of("history", "raw-file-history",
                            "deliverable-file-chunk").contains(operation.get("kind"))) {
                throw new RuntimeBrokerException(501, "ssh_runtime_control_unsupported",
                        "SSH Runtime supports files and foreground Shell only.", false);
            }
        }
        if (ManagedMcpProtocol.isOperation(operation) || ManagedHookProtocol.isOperation(operation)
                || ManagedExtensionCommandProtocol.isOperation(operation)
                || ManagedShellProtocol.isOperation(operation)
                || ManagedMonitorProtocol.isOperation(operation)
                || ManagedTerminalProtocol.isOperation(operation)) {
            if (!managed(session)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (ManagedExtensionCommandProtocol.isOperation(operation)) {
                ManagedExtensionCommandProtocol.validateSession(session, operation);
            } else if (ManagedHookProtocol.isOperation(operation)) {
                ManagedHookProtocol.validateSession(session, operation);
            } else if (ManagedShellProtocol.isOperation(operation)) {
                ManagedShellProtocol.validateSession(session, operation);
            } else if (ManagedMonitorProtocol.isOperation(operation)) {
                ManagedMonitorProtocol.validateSession(session, operation);
            } else if (ManagedTerminalProtocol.isOperation(operation)) {
                ManagedTerminalProtocol.validateSession(session, operation);
            } else {
                ManagedMcpProtocol.validateSession(session, operation);
            }
            boolean recovery = ManagedMcpProtocol.isRecovery(operation) || ManagedHookProtocol.isRecovery(operation)
                    || ManagedExtensionCommandProtocol.isRecovery(operation)
                    || ManagedShellProtocol.isRecovery(operation)
                    || ManagedMonitorProtocol.isRecovery(operation)
                    || ManagedTerminalProtocol.isRecovery(operation);
            Context context = recovery
                    ? selected : authorizeContext(selected, session, ManagedHookProtocol.isOperation(operation));
            if (context.runtime().getState() != RuntimeBindingRecord.State.READY
                    && !(recovery && context.runtime().getState() == RuntimeBindingRecord.State.DRAINING)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (recovery) {
                if (!isHeld(context)) {
                    throw new RuntimeBrokerException(409, "workspace_busy",
                            "Workspace is not available for this operation.", true);
                }
            } else {
                assertHeld(context);
            }
        } else if (managed(session) && !"history".equals(operation.get("kind"))) {
            Context context = authorizeContext(selected, session, false);
            assertHeld(context);
            if ("raw-file-history".equals(operation.get("kind")) && "rewind".equals(operation.get("action"))) {
                ownership.beginRewind(context.binding(), context.session());
                return delegate.control(lease, session, operation).thenApply(result -> {
                    ownership.endRewind(context.binding(), context.session());
                    return result;
                });
            }
        }
        var answer = delegate.control(lease, session, operation);
        return selected != null && external(selected) && "raw-file-history".equals(operation.get("kind"))
                ? namingUnreachable(answer) : answer;
    }

    @Override
    public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            return delegate.release(lease, session);
        }
        Context context = context(lease, session, false);
        String detach = detachKey(context);
        // RELEASING fences later claims; an absent holder needs no physical
        // release unless a mount handback left the worker's detach owed.
        if (context.session().getState() == RuntimeSessionRecord.State.RELEASING
                && !context.runtime().isDrainRequested()
                && !external(context)
                && !detachOwed.contains(detach)
                && !isHeld(context)) {
            return CompletableFuture.completedFuture(true);
        }
        if (confined(session)) {
            return delegate.activateWorkspace(context.runtime(), context.session(), context.binding(), false)
                    .thenCompose(ignored -> verifyConfinedHandback.apply(context.runtime()))
                    .thenApply(ignored -> {
                        ownership.releaseConfined(context.binding(), context.session(), context.runtime());
                        return true;
                    });
        }
        return delegate.release(lease, session).thenCompose(released -> {
            if (!Boolean.TRUE.equals(released)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return delegate.activateWorkspace(context.runtime(), context.session(), context.binding(), false);
        })
                .thenApply(ignored -> {
                    releaseMember(context);
                    detachOwed.remove(detach);
                    return true;
                });
    }

    @Override
    public CompletionStage<Boolean> releaseRetired(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            return CompletableFuture.completedFuture(true);
        }
        Context context = context(lease, session, false);
        RuntimeBindingRecord binding = external(context) ? context.runtime() : bindings.findById(context.runtime().getBindingId());
        if (external(context)) {
            // A drain that runs without a lifecycle authority cannot force
            // DRAINING: the claim stays LOST, and only the committed receipt
            // proves the stop. Refusing that combination strands the provider
            // worker holding the storage forever, because every retry repeats
            // the same refusal. Admit a receipt-backed LOST as drain-proven.
            boolean drainProven = binding.getState() == RuntimeBindingRecord.State.DRAINING
                    || (binding.getState() == RuntimeBindingRecord.State.LOST
                            && binding.getDrainReceipt() != null
                            && binding.getDrainReceipt().matches(binding));
            if (!drainProven) {
                throw WorkspaceExecutionStore.unavailable();
            }
            ownership.releaseStopped(context.binding(), context.session(), binding, bindings);
            detachOwed.remove(detachKey(context));
            return CompletableFuture.completedFuture(true);
        }
        boolean cgroup = RuntimeProviderKinds.isLocalProcessCgroup(context.runtime().getResourceHandle());
        boolean receiptMatches = binding != null
                && binding.getGeneration() == context.runtime().getGeneration()
                && binding.getDrainReceipt() != null
                && binding.getDrainReceipt().matches(binding);
        if (cgroup && (context.session().isActive() || !receiptMatches
                || !Objects.equals(context.runtime().getResourceHandle(), binding.getResourceHandle()))) {
            return CompletableFuture.completedFuture(false);
        }
        if (binding != null && binding.getState() == RuntimeBindingRecord.State.LOST) {
            // LOST cgroup ownership is cleared by the stopped-writer recovery path.
            if (cgroup && ownership.hasHolder(binding)) {
                return CompletableFuture.completedFuture(false);
            }
            if (cgroup) {
                detachOwed.remove(detachKey(context));
            }
            return CompletableFuture.completedFuture(true);
        }
        if (!receiptMatches || binding.getState() != RuntimeBindingRecord.State.DRAINING) {
            // Held without proof is a refusal; nothing held is already settled.
            return CompletableFuture.completedFuture(!cgroup && !isHeld(context));
        }
        releaseMember(context);
        detachOwed.remove(detachKey(context));
        return CompletableFuture.completedFuture(true);
    }

    @Override
    public CompletionStage<Boolean> releaseMount(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            return RuntimeTransport.super.releaseMount(lease, session);
        }
        if (confined(session)) {
            throw new RuntimeBrokerException(409, "workspace_writer_unproven",
                    "Confined Workspace handback needs original Runtime stop evidence.", false);
        }
        // Only the execution mount: the Session row stays READY so the
        // recovery fleet can still adopt this identity. The worker keeps the
        // installation a re-drive reuses, so the detach stays owed to the
        // later full release, recorded before the holder clears so that
        // release can never take the absent-holder shortcut past it. A
        // RELEASING Session still holding the mount is one whose physical
        // release has not landed yet (a cleanup release that failed at the
        // worker), so it owes the same detach; one with no holder never
        // installed anything and keeps the shortcut.
        Context context = context(lease, session, false);
        if (context.session().getState() == RuntimeSessionRecord.State.READY
                || isHeld(context)) {
            detachOwed.add(detachKey(context));
        }
        if (external(context)) {
            ownership.release(context.binding(), context.session(), context.runtime(), bindings);
        } else {
            ownership.releaseMount(context.binding(), context.session());
        }
        return CompletableFuture.completedFuture(true);
    }

    @Override
    public CompletionStage<Void> reclaimMount(RuntimeLease lease, RuntimeSession session) {
        requireExecutionAdmission(lease, session);
        if (!managed(session)) {
            return CompletableFuture.completedFuture(null);
        }
        Context context = context(lease, session, false);
        if (external(context)) {
            // Ownership invariant for lifecycle-recovery reclaim (CLOSING/DELETING MCP/extension drain):
            // 1. context(..., false) + verifyExternalAcquisition verify the exact worker and live
            //    cleanup lifecycle claim fence (requireExternalHarnessAdmission(..., cleanup=true));
            // 2. isHeld(refreshed) checks exact holder membership (accepting ACQUIRING/READY/RELEASING/RELEASED);
            // 3. ownership.claim(...) runs only when handed back, and still locks ma_storage_owner FOR UPDATE,
            //    requires binding READY && !isDrainRequested(), and enforces held()/member(..., acquiring=true).
            // Thus this path can never admit an owner or binding state the strict path would refuse.
            if (session.getScope().getLifecycleAuthority() != null) {
                return verifyExternalAcquisition.apply(context.runtime()).thenCompose(ignored -> {
                    Context refreshed = context(lease, session, false);
                    if (!isHeld(refreshed)) {
                        ownership.claim(refreshed.binding(), refreshed.session(), refreshed.runtime(), bindings);
                    }
                    // A draining worker refuses to activate; its Sessions only have to be released.
                    return refreshed.runtime().isDrainRequested()
                            ? CompletableFuture.completedFuture(null) : installAndActivate(refreshed);
                });
            }
            ownership.requireExternalExecution(context.binding());
            // The worker keeps contexts in memory only, and one restarted on its original boot attests like
            // the original, so every reclaim installs the context again. Both requests are idempotent.
            return verifyExternalAcquisition.apply(context.runtime()).thenCompose(ignored -> {
                context(lease, session, true);
                ownership.claim(context.binding(), context.session(), context.runtime(), bindings);
                return installAndActivate(context);
            }).thenRun(() -> assertHeld(context));
        }
        return reclaimLocalMount(context);
    }

    @Override
    public CompletionStage<Void> reclaimRecoveryMount(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session) || confined(session) || resolver == null || !resolver.privateRootEnabled()) {
            return reclaimMount(lease, session);
        }
        Context context = context(lease, session, false);
        if (!RuntimeProviderKinds.LOCAL_PROCESS.equals(context.runtime().getRequest().getProvisionerKind())) {
            return reclaimMount(lease, session);
        }
        // Recovery keeps the saved placement even when execution admission would select a different profile.
        resolver.requireMountCurrent(session.getScope(), context.binding().getStorageId());
        return reclaimLocalMount(context);
    }

    private CompletionStage<Void> reclaimLocalMount(Context context) {
        if (!isHeld(context)) {
            ownership.claim(context.binding(), context.session());
        }
        return CompletableFuture.completedFuture(null);
    }

    private void assertHeld(Context context) {
        if (external(context)) {
            ownership.assertHeld(context.binding(), context.session(), context.runtime(), bindings);
        } else {
            ownership.assertHeld(context.binding(), context.session());
        }
    }

    private boolean isHeld(Context context) {
        return external(context) ? ownership.isHeld(context.binding(), context.session(), context.runtime(), bindings)
                : ownership.isHeld(context.binding(), context.session());
    }

    private void releaseMember(Context context) {
        if (external(context)) {
            ownership.release(context.binding(), context.session(), context.runtime(), bindings);
        } else {
            ownership.release(context.binding(), context.session());
        }
    }

    private static boolean external(Context context) {
        return WorkspaceExecutionProfile.isExternalWorkspaceRequest(context.runtime().getRequest());
    }

    private static void requireExternalFile(Context context, Map<String, Object> reference) {
        if (!external(context) || isExternalWorkspaceExecutionRequest(context.runtime().getRequest())) {
            return;
        }
        Object toolName = reference.get("toolName");
        if (!WorkspaceExecutionProfile.isExternalShellRequest(context.runtime().getRequest())
                && (reference.containsKey("runtimeProtocol")
                || !(toolName instanceof String tool
                        && Set.of("read_file", "write_file", "edit", "glob", "grep_search").contains(tool)))) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    private static void requireExternalControl(Map<String, Object> operation, RuntimeSession session) {
        if (!("raw-file-history".equals(operation.get("kind"))
                && Set.of("bind", "prepare", "snapshot").contains(String.valueOf(operation.get("action")))
                || "deliverable-file-chunk".equals(operation.get("kind")))) {
            throw new RuntimeBrokerException(501, "external_runtime_control_unsupported",
                    "External Workspace control is not qualified.", false);
        }
        ProviderRuntimeProtocol.control(
                operation, session.getHarnessSessionId(), session.getRuntimeSessionId());
        if ("prepare".equals(operation.get("action"))) {
            String prompt = (String) operation.get("promptId");
            if (prompt.indexOf('\0') >= 0) {
                throw WorkspaceExecutionStore.unavailable();
            }
            for (Object value : (List<?>) operation.get("paths")) {
                String path = (String) value;
                try {
                    if (".".equals(path) || !path.equals(WorkspaceRelativePath.normalize(path))) {
                        throw WorkspaceExecutionStore.unavailable();
                    }
                } catch (WorkspaceException invalid) {
                    throw WorkspaceExecutionStore.unavailable();
                }
            }
        }
        if ("bind".equals(operation.get("action")) && operation.get("state") != null
                && (!(operation.get("state") instanceof Map<?, ?> state)
                        || !state.keySet().equals(Set.of("ownerSessionId", "snapshots", "files")))) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    private static String detachKey(Context context) {
        return context.runtime().getBindingId() + '\0' + context.session().getRuntimeGeneration()
                + '\0' + context.session().getRuntimeSessionId();
    }

    private Context authorizeContext(Context selected, RuntimeSession session, boolean hook) {
        var resolved = hook
                ? resolver.resolveHook(session.getHarnessSessionId(), session.getScope().getLifecycleAuthority())
                : resolver.resolve(session.getHarnessSessionId(), session.getScope().getLifecycleAuthority());
        if (!WorkspaceRuntimeResolver.matchesRecordedScope(resolved.scope(), session.getScope())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        ContextBinding binding = resolved.binding();
        RuntimeBindingRecord runtime = selected.runtime();
        if (!binding.getStorageId().equals(runtime.getRequest().getStorageId())
                || !binding.getTenantId().equals(session.getScope().getTenantId())
                || !binding.getWorkspaceId().equals(session.getScope().getWorkspaceId())
                || !Long.toString(binding.getWorkspaceGeneration()).equals(
                        session.getScope().getWorkspaceGeneration())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return new Context(binding, selected.session(), runtime, resolved.grepSupported());
    }

    private Context context(RuntimeLease lease, RuntimeSession session, boolean authorize) {
        return context(lease, session, authorize, false);
    }

    private Context context(RuntimeLease lease, RuntimeSession session, boolean authorize, boolean hook) {
        ContextBinding binding;
        boolean grepSupported = false;
        if (authorize) {
            var resolved = hook ? resolver.resolveHook(session.getHarnessSessionId(), session.getScope().getLifecycleAuthority())
                    : resolver.resolve(session.getHarnessSessionId(), session.getScope().getLifecycleAuthority());
            if (!WorkspaceRuntimeResolver.matchesRecordedScope(resolved.scope(), session.getScope())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            binding = resolved.binding();
            grepSupported = resolved.grepSupported();
        } else {
            binding = savedBindings.apply(session.getHarnessSessionId());
        }
        RuntimeSessionRecord record = sessions.findById(session.getScope(), session.getRuntimeSessionId());
        RuntimeBindingRecord runtime = record == null ? null : bindings.findById(record.getBindingId());
        if (runtime == null || runtime.getLease() == null
                || !session.getHarnessSessionId().equals(record.getSession().getHarnessSessionId())
                || !session.getTurnKind().equals(record.getSession().getTurnKind())
                || record.getRuntimeGeneration() != runtime.getGeneration()
                || !runtime.getRequest().getScope().equals(session.getScope())
                || !(HarnessOwnership.sharesRuntimeSessions(runtime.getRequest())
                        || session.getHarnessSessionId().equals(runtime.getRequest().getIsolationKey()))
                || !binding.getStorageId().equals(runtime.getRequest().getStorageId())
                || !binding.getTenantId().equals(session.getScope().getTenantId())
                || !binding.getWorkspaceId().equals(session.getScope().getWorkspaceId())
                || !Long.toString(binding.getWorkspaceGeneration()).equals(
                        session.getScope().getWorkspaceGeneration())
                || !sameLease(lease, runtime.getLease())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (session.getMountOperationId() != null || WorkspaceExecutionProfile.isExternalWorkspaceRequest(runtime.getRequest())) {
            // Repository identity excludes transient lifecycle authority; preserve only the caller's
            // already matched scope so SQL can revalidate its live lifecycle claim.
            record = new RuntimeSessionRecord(session, record.getBindingId(), record.getRuntimeGeneration(),
                    record.getState(), record.getVersion(), record.getLastActiveAt());
        }
        return new Context(binding, record, runtime, grepSupported);
    }

    private static boolean managed(RuntimeSession session) {
        return WorkspaceExecutionProfile.admitsCapabilityDigest(session.getScope().getCapabilityDigest());
    }

    private static boolean sameLease(RuntimeLease left, RuntimeLease right) {
        return left.getRuntimeInstanceId().equals(right.getRuntimeInstanceId())
                && left.getEndpoint().equals(right.getEndpoint())
                && left.getToken().equals(right.getToken())
                && left.getLeaseId().equals(right.getLeaseId()) && left.getEpoch() == right.getEpoch();
    }

    private record Context(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord runtime,
            boolean grepSupported) {
    }
}
