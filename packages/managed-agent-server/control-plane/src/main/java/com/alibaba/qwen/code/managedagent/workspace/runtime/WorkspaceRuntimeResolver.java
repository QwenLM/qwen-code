package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;

import java.io.IOException;
import java.nio.file.AccessDeniedException;
import java.nio.file.AccessMode;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

public final class WorkspaceRuntimeResolver {
    private final SessionQueryStore sessions;
    private final WorkspaceExecutionStore authority;
    private final SshWorkspaceService ssh;
    private final ExternalStorageRegistry externalRegistrations;
    private final Map<Storage, Mount> mounts = new LinkedHashMap<>();
    private final String boundSessionIsolationClass;
    private final boolean local;
    private final boolean privateRootEnabled;
    private final boolean measuredTools;
    private final boolean webTerminal;
    private final boolean externalWorkspaceEnabled;
    private final boolean externalWebTerminal;
    private final boolean externalExecutionConfigured;
    private final ManagedAgentSettings.ManagedExtensions managedExtensions;
    // The capability hints use the Session's recorded binding, not its next resolved placement.
    private volatile RuntimeBindingRepository bindingRepository;

    public void setBindingRepository(
            RuntimeBindingRepository bindingRepository) {
        this.bindingRepository = bindingRepository;
    }

    public WorkspaceRuntimeResolver(SessionQueryStore sessions, WorkspaceExecutionStore authority,
            ManagedAgentSettings properties) {
        this(sessions, authority, properties, null);
    }

    public WorkspaceRuntimeResolver(SessionQueryStore sessions, WorkspaceExecutionStore authority,
            ManagedAgentSettings properties, SshWorkspaceService ssh) {
        this(sessions, authority, properties, ssh, null);
    }

    public WorkspaceRuntimeResolver(SessionQueryStore sessions, WorkspaceExecutionStore authority,
            ManagedAgentSettings properties, SshWorkspaceService ssh,
            ExternalStorageRegistry externalRegistrations) {
        this.ssh = ssh;
        this.externalRegistrations = externalRegistrations;
        this.managedExtensions = properties.getManagedExtensions();
        this.externalExecutionConfigured = properties.isExternalWorkspaceExecutionConfigured();
        this.measuredTools = properties.getRuntimeBroker().isToolMeasurements();
        this.webTerminal = properties.getRuntimeBroker().isWebTerminal();
        this.externalWorkspaceEnabled = properties.getRuntimeBroker().isExternalWorkspaceEnabled();
        this.externalWebTerminal = properties.getRuntimeBroker().isExternalWebTerminal();
        if (managedExtensions.isEnabled() && !properties.getExtensions().isEnabled()) {
            throw new IllegalStateException("Managed extension execution requires extensions to be enabled");
        }
        if (webTerminal && !measuredTools) {
            throw new IllegalStateException("The Managed web terminal requires tool measurements");
        }
        this.sessions = sessions;
        this.authority = authority;
        var broker = properties.getRuntimeBroker();
        this.local = RuntimeProviderKinds.LOCAL_PROCESS.equals(broker.getProvisioner());
        this.boundSessionIsolationClass = broker.getBoundSessionIsolationClass();
        this.privateRootEnabled = broker.privateRootfs() != null;
        if (WorkspaceExecutionProfile.isConfined(properties.getHarness().getCapabilityDigest())
                || WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST.equals(
                        properties.getHarness().getCapabilityDigest())
                || WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST.equals(
                        properties.getHarness().getCapabilityDigest())
                || WorkspaceExecutionProfile.CAPABILITY_DIGEST.equals(
                properties.getHarness().getCapabilityDigest())
                || WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST.equals(
                        properties.getHarness().getCapabilityDigest())) {
            throw new IllegalStateException("Workspace execution profile is reserved");
        }
        if (!broker.getWorkspaceMounts().isEmpty()
                && (!RuntimeProviderKinds.LOCAL_PROCESS.equals(broker.getProvisioner())
                        || !"session".equals(boundSessionIsolationClass)
                                && !"workspace".equals(boundSessionIsolationClass))) {
            throw new IllegalStateException("Workspace execution requires a local-process Broker"
                    + " with session or workspace bound-Session isolation");
        }
        try {
            for (var configured : broker.getWorkspaceMounts()) {
                Path root = Path.of(configured.root());
                BasicFileAttributes attributes = Files.readAttributes(root, BasicFileAttributes.class);
                if (!root.toString().equals(root.toRealPath().toString())
                        || !attributes.isDirectory() || attributes.fileKey() == null) {
                    throw new IllegalStateException("Workspace mount must be a canonical directory");
                }
                for (Mount existing : mounts.values()) {
                    if (root.startsWith(existing.root()) || existing.root().startsWith(root)
                            || Files.isSameFile(root, existing.root())) {
                        throw new IllegalStateException("Workspace mounts must not overlap or alias");
                    }
                }
                Storage key = new Storage(configured.tenantId(), configured.storageId());
                if (mounts.putIfAbsent(key, new Mount(root, attributes.fileKey())) != null) {
                    throw new IllegalStateException("Workspace storage mount is duplicated");
                }
            }
        } catch (IOException error) {
            throw new IllegalStateException("Workspace mount is unavailable", error);
        }
    }

    boolean privateRootEnabled() {
        return privateRootEnabled;
    }

    public Resolved resolve(String sessionId) {
        return resolve(sessionId, null);
    }

    public Resolved resolve(String sessionId, RuntimeLifecycleAuthority lifecycle) {
        return resolve(sessionId, lifecycle, false);
    }

    public Resolved resolveHook(String sessionId, RuntimeLifecycleAuthority lifecycle) {
        return resolve(sessionId, lifecycle, true);
    }

    private Resolved resolve(String sessionId, RuntimeLifecycleAuthority lifecycle, boolean hook) {
        SessionRecord session = sessions.findSessionById(sessionId)
                .orElseThrow(WorkspaceExecutionStore::unavailable);
        boolean confined = WorkspaceToolProfiles.CONFINED_SHELL.equals(session.toolProfile());
        if (confined && (!privateRootEnabled || !local)) {
            throw WorkspaceExecutionProfile.confinementUnavailable();
        }
        if (authority.isExternal(session.workspace())) {
            if (confined) {
                throw WorkspaceExecutionProfile.confinementDenied();
            }
            if (!externalWorkspaceEnabled) {
                throw WorkspaceExecutionStore.unavailable();
            }
            boolean executable = WorkspaceToolProfiles.isPublicShell(session.toolProfile());
            if (executable && !externalExecutionConfigured || hook && !executable
                    || externalRegistrations == null || !Set.of("session", "workspace").contains(boundSessionIsolationClass)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            authority.authorizeExternal(session, lifecycle);
            ContextBinding saved = session.workspace();
            var registered = externalRegistrations.find(session.tenantId(), saved.getStorageId())
                    .orElseThrow(WorkspaceExecutionStore::unavailable);
            if (!saved.getWorkspaceId().equals(registered.tenantWorkspaceId())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return new Resolved(saved, new RuntimeScope(session.tenantId(), saved.getWorkspaceId(),
                    Long.toString(saved.getWorkspaceGeneration()), registered.mountRoot(),
                    executable ? ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
                            : externalDigest(session.toolProfile()),
                    externalIsolationClass(registered))
                    .withLifecycleAuthority(lifecycle), registered.allowsGrep());
        }
        if (lifecycle == null && hook && "CLOSING".equals(session.status())) {
            authority.authorizeLegacyClose(session);
        } else if (lifecycle == null) {
            authority.authorize(session);
        } else {
            authority.authorizeLifecycle(session, lifecycle);
        }
        ContextBinding binding = session.workspace();
        if (ssh != null && ssh.runtimeStorage(binding) != null) {
            if (confined) {
                throw WorkspaceExecutionProfile.confinementDenied();
            }
            if (hook && !managedExtensions.isEnabled()) {
                throw WorkspaceExecutionStore.unavailable();
            }
            ssh.verifyBinding(binding);
            return new Resolved(binding, new RuntimeScope(session.tenantId(), binding.getWorkspaceId(),
                    Long.toString(binding.getWorkspaceGeneration()), ssh.runtimeStorage(binding).mountRoot(),
                    extensionDigest(String.valueOf(ssh.runtimeStorage(binding).registration().get("platform"))), "session").withLifecycleAuthority(lifecycle));
        }
        Mount mount = mount(binding);
        if (mount == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        verifyMountIntact(mount);
        if (privateRootEnabled && (!confined || hook || !".".equals(binding.getCwdRelative())
                || !"session".equals(boundSessionIsolationClass) || !"qwen-code".equals(session.agentId())
                || session.agentDefinitionDigest() != null || session.publicChildAgentsVersion() != 0)) {
            throw WorkspaceExecutionProfile.confinementDenied();
        }
        String digest = confined ? WorkspaceExecutionProfile.PRIVATE_ROOT_CAPABILITY_DIGEST
                : extensionDigest(System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("mac")
                        ? "darwin" : System.getProperty("os.name", "").toLowerCase(Locale.ROOT));
        if (webTerminal && WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST.equals(digest)) {
            digest = WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST;
        }
        return new Resolved(binding, new RuntimeScope(session.tenantId(), binding.getWorkspaceId(),
                Long.toString(binding.getWorkspaceGeneration()), mount.root().toString(),
                digest, boundSessionIsolationClass).withLifecycleAuthority(lifecycle));
    }

    /**
     * Whether this Session's placement can actually attach a web terminal. The
     * terminal digest is only ever substituted on the local-mount measured
     * path, so ssh and extension placements can never attach; the capability
     * hint must not advertise a terminal they would always refuse.
     */
    public boolean isExternalBinding(ContextBinding binding) {
        return authority.isExternal(binding);
    }

    public boolean localTerminalEnabled() {
        return webTerminal && measuredTools && !managedExtensions.isEnabled();
    }

    public boolean hasConfiguredMount(ContextBinding binding) {
        return mounts.containsKey(new Storage(binding.getTenantId(), binding.getStorageId()));
    }

    public boolean localTerminalCapable(SessionRecord session) {
        ContextBinding binding = session.workspace();
        if (binding == null) {
            return false;
        }
        if (!localTerminalEnabled()) {
            return false;
        }
        if (ssh != null && ssh.runtimeStorage(binding) != null) {
            return false;
        }
        try {
            if (mount(binding) == null) {
                return false;
            }
        } catch (RuntimeBrokerException error) {
            // A capability hint must never turn the session list into a 409:
            // a non-local or unreadable placement is simply not terminal-capable.
            return false;
        }
        // The relay admits only a binding already recorded at the terminal
        // digest; the hint must not be wider than that admission. Without a
        // wired repository (isolated unit contexts) the placement check stands.
        var repository = bindingRepository;
        if (repository == null) {
            return true;
        }
        return terminalDigestReady(latestReadyBinding(repository, session));
    }

    /** The newest READY binding must be undrained and at the terminal digest. */
    public static boolean terminalDigestReady(RuntimeBindingRecord binding) {
        return binding != null && !binding.isDrainRequested()
                && binding.getRequest() != null && binding.getRequest().getScope() != null
                && WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST.equals(
                        binding.getRequest().getScope().getCapabilityDigest());
    }

    /** Both external terminal capability hints from one binding lookup. */
    public record ExternalTerminalHints(boolean terminal, boolean userShell) {
    }

    /**
     * Resolves the terminal and user-shell hints for an external placement from
     * one registration read and one latest-binding lookup, so a session-list
     * row does not query the same binding twice when both switches are on.
     */
    public ExternalTerminalHints externalTerminalHints(SessionRecord session) {
        ContextBinding binding = session.workspace();
        if (binding == null) {
            return new ExternalTerminalHints(false, false);
        }
        boolean terminalEnabled = externalWebTerminal && externalWorkspaceEnabled
                && (WorkspaceToolProfiles.isPublicShell(session.toolProfile())
                        || WorkspaceToolProfiles.isExternalShell(session.toolProfile()));
        var repository = bindingRepository;
        if (repository == null) {
            boolean registered = externalRegistrations != null
                    && externalRegistrations.find(session.tenantId(), binding.getStorageId()).isPresent();
            return new ExternalTerminalHints(terminalEnabled && registered, false);
        }
        var latest = latestExternalBinding(repository, session);
        if (latest == null) {
            return new ExternalTerminalHints(false, false);
        }
        boolean shellDigest = WorkspaceTerminalRelayService.isExternalUserShellDigest(
                latest.getRequest().getScope().getCapabilityDigest());
        boolean terminal = terminalEnabled && shellDigest
                && RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(
                        latest.getRequest().getProvisionerKind());
        boolean userShell = shellDigest && latest.getLease() != null;
        return new ExternalTerminalHints(terminal, userShell);
    }

    /**
     * Resolves the newest READY external binding for a Session. Session-isolated
     * bindings scan by harness Session; shared Workspace-isolated bindings have
     * no isolation key and are located by the exact request the Session
     * resolves to, mirroring the relay's admission lookup.
     */
    private RuntimeBindingRecord latestExternalBinding(
            RuntimeBindingRepository repository, SessionRecord session) {
        ContextBinding binding = session.workspace();
        if (binding == null) {
            return null;
        }
        try {
            var registered = externalRegistrations == null ? null
                    : externalRegistrations.find(session.tenantId(), binding.getStorageId())
                            .orElse(null);
            if (registered != null
                    && binding.getWorkspaceId().equals(registered.tenantWorkspaceId())
                    && "workspace".equals(externalIsolationClass(registered))) {
                boolean executable = WorkspaceToolProfiles.isPublicShell(session.toolProfile());
                RuntimeScope scope = new RuntimeScope(session.tenantId(),
                        binding.getWorkspaceId(),
                        Long.toString(binding.getWorkspaceGeneration()),
                        registered.mountRoot(),
                        executable ? ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
                                : externalDigest(session.toolProfile()),
                        "workspace");
                RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                        scope, null, RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                        scope.getWorkspaceId());
                RuntimeBindingRecord latest = repository.findLatestForRequest(request);
                return latest != null
                        && latest.getState() == RuntimeBindingRecord.State.READY
                        && !latest.isDrainRequested()
                        && request.equals(latest.getRequest()) ? latest : null;
            }
        } catch (RuntimeException error) {
            return null;
        }
        return latestReadyBinding(repository, session);
    }

    private static RuntimeBindingRecord latestReadyBinding(
            RuntimeBindingRepository repository, SessionRecord session) {
        try {
            // Page to exhaustion exactly like the relay's admission
            // (RuntimeBindingRegistry.findLatestBindingByHarnessSession): the
            // repository caps a page at 100 rows, so a single page would hide
            // the newest READY binding of a long-lived Session and let the
            // hint drift from admission in both directions.
            RuntimeBindingRecord latest = null;
            String after = null;
            for (;;) {
                var page = repository.findByHarnessSession(
                        session.tenantId(), session.sessionId(), after, 100);
                if (page.isEmpty()) {
                    break;
                }
                for (var recorded : page) {
                    if (recorded.getState()
                            == RuntimeBindingRecord.State.READY
                            && (latest == null
                                    || recorded.getBindingId().compareTo(latest.getBindingId()) > 0)) {
                        latest = recorded;
                    }
                }
                if (page.size() < 100) {
                    break;
                }
                after = page.get(page.size() - 1).getBindingId();
            }
            return latest != null
                    && !latest.isDrainRequested()
                    && latest.getRequest() != null
                    && latest.getRequest().getScope() != null ? latest : null;
        } catch (RuntimeException error) {
            return null;
        }
    }

    /**
     * The capability digest of a registered external placement, chosen from
     * the Session's pinned tool profile. A Session pinned to files keeps the
     * files digest for its whole life even after Shell is enabled, so its
     * saved binding, handle and admission never change shape.
     */
    private static String externalDigest(String toolProfile) {
        return com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles
                .isExternalShell(toolProfile)
                ? WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST
                : WorkspaceExecutionProfile.CAPABILITY_DIGEST;
    }

    private String extensionDigest(String platform) {
        if (!managedExtensions.isEnabled()) {
            return measuredTools
                    ? WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST
                    : WorkspaceExecutionProfile.CAPABILITY_DIGEST;
        }
        if ("linux".equals(platform)) {
            return ManagedExtensionExecutionProfile.LINUX_CAPABILITY_DIGEST;
        }
        if ("darwin".equals(platform) && "developer-process-group".equals(managedExtensions.getMode())) {
            return ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST;
        }
        throw new IllegalStateException("Native extension execution requires an explicit supported platform mode");
    }

    static boolean matchesRecordedScope(RuntimeScope resolved, RuntimeScope recorded) {
        if (resolved.equals(recorded)) {
            return true;
        }
        // Existing ordinary leases retain their attested profile across a measurement
        // rollout and across the web-terminal opt-in, which substitutes the terminal
        // digest on the same local-mount measured path.
        var ordinary = Set.of(WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST,
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST);
        return ordinary.contains(resolved.getCapabilityDigest())
                && ordinary.contains(recorded.getCapabilityDigest())
                && resolved.getTenantId().equals(recorded.getTenantId())
                && resolved.getWorkspaceId().equals(recorded.getWorkspaceId())
                && resolved.getWorkspaceGeneration().equals(recorded.getWorkspaceGeneration())
                && resolved.getCanonicalCwd().equals(recorded.getCanonicalCwd())
                && resolved.getIsolationClass().equals(recorded.getIsolationClass());
    }

    /**
     * The W2 settlement probe: proves for the target directory of a cwd
     * change exactly what a later acquisition would prove for it — the
     * administrator mount mapping and continuity, the storage guard when
     * enabled against the *candidate* binding, and the directory rule
     * {@code acquire()} enforces including its readability checks — without
     * claiming storage or contacting a worker. Read-only and idempotent.
     * Verifying the candidate instead of the current binding keeps a
     * change *away from* a destroyed directory reachable, the escape this
     * feature exists for.
     */
    public void verifyInstallable(ContextBinding binding, String targetCwdRelative) {
        if (ssh != null && ssh.runtimeStorage(binding) != null) {
            ssh.verify(new ContextBinding(binding.getTenantId(), binding.getWorkspaceId(),
                    binding.getWorkspaceGeneration(), binding.getStorageId(), WorkspaceRelativePath.normalize(targetCwdRelative),
                    binding.getContextConfigRef(), binding.getContextRevision()));
            return;
        }
        Mount mount = mount(binding);
        if (mount == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        verifyMountIntactForProbe(mount);
        requireDirectoryForProbe(mount.root().toString(), targetCwdRelative);
        try {
            authority.verifyMountForProbe(new ContextBinding(
                    binding.getTenantId(),
                    binding.getWorkspaceId(),
                    binding.getWorkspaceGeneration(),
                    binding.getStorageId(),
                    WorkspaceRelativePath.normalize(targetCwdRelative),
                    binding.getContextConfigRef(),
                    binding.getContextRevision()));
        } catch (WorkspaceException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    /**
     * The child Workspace provider's storage root (#13753 I1): the
     * administrator mount of the binding's storage, held to the same
     * continuity check as an acquisition.
     */
    public Path storageRoot(ContextBinding binding) {
        Mount mount = mount(binding);
        if (mount == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        verifyMountIntact(mount);
        return mount.root();
    }

    /**
     * The verified-recovery check for a shared (Workspace-isolated) request:
     * the mount for the storage must still resolve to the request's root and
     * stay intact. A shared binding has no owning Session to resolve by.
     */
    public void requireMountCurrent(RuntimeScope scope, String storageId) {
        if (!local) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Mount mount = mounts.get(new Storage(scope.getTenantId(), storageId));
        if (mount == null) {
            Path root = authority.createdStorageRoot(scope.getTenantId(), storageId);
            if (root == null) {
                throw WorkspaceExecutionStore.unavailable();
            }
            try {
                mount = new Mount(root, Files.readAttributes(root, BasicFileAttributes.class).fileKey());
            } catch (IOException error) {
                throw WorkspaceExecutionStore.unavailable(error);
            }
        }
        if (!mount.root().toString().equals(scope.getCanonicalCwd())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        verifyMountIntact(mount);
    }

    boolean matchesExternalPackageWorkspace(SessionRecord session, RuntimeScope scope) {
        var binding = session.workspace();
        return WorkspaceToolProfiles.SHELL.equals(session.toolProfile()) && session.agentDefinitionDigest() != null
                && binding != null && session.tenantId().equals(scope.getTenantId())
                && binding.getWorkspaceId().equals(scope.getWorkspaceId())
                && Long.toString(binding.getWorkspaceGeneration()).equals(scope.getWorkspaceGeneration())
                && authority.isExternalPackageWorkspace(binding);
    }

    /** Resolves and authorizes a shared external Workspace scope without an owning Session. */
    public RuntimeScope resolveExternalWorkspace(
            String tenantId, String workspaceId, long workspaceGeneration, String actorId) {
        if (externalRegistrations == null
                || !Set.of("session", "workspace").contains(boundSessionIsolationClass)
                || tenantId == null || workspaceId == null || actorId == null || workspaceGeneration <= 0) {
            throw WorkspaceExecutionStore.unavailable();
        }
        authority.authorizeExternalWorkspace(tenantId, workspaceId, workspaceGeneration, actorId);
        var registered = externalRegistrations.find(tenantId, workspaceId)
                .orElseThrow(WorkspaceExecutionStore::unavailable);
        if (registered.ephemeral()
                || !workspaceId.equals(registered.tenantWorkspaceId())
                || !"workspace".equals(externalIsolationClass(registered))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        String capabilityDigest = externalExecutionConfigured
                ? ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
                : WorkspaceExecutionProfile.CAPABILITY_DIGEST;
        RuntimeScope scope = new RuntimeScope(tenantId, workspaceId,
                Long.toString(workspaceGeneration), registered.mountRoot(),
                capabilityDigest, "workspace");
        requireExternalWorkspaceCurrent(scope, workspaceId, registered);
        return scope;
    }

    /** Shared external Workspaces have no owning Session, so verify only the registration and scope continuity. */
    public void requireExternalWorkspaceCurrent(
            RuntimeScope scope, String storageId) {
        if (externalRegistrations == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        var registered = externalRegistrations.find(
                        scope.getTenantId(), storageId)
                .orElseThrow(WorkspaceExecutionStore::unavailable);
        requireExternalWorkspaceCurrent(scope, storageId, registered);
    }

    private void requireExternalWorkspaceCurrent(RuntimeScope scope, String storageId,
            ExternalStorageRegistry.RegisteredExternalStorage registered) {
        boolean executable = externalExecutionConfigured && ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST
                .equals(scope.getCapabilityDigest());
        if (!scope.getWorkspaceId().equals(storageId)
                || !executable && !WorkspaceExecutionProfile.CAPABILITY_DIGEST.equals(scope.getCapabilityDigest())
                || !"workspace".equals(scope.getIsolationClass())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (registered.ephemeral() && (!executable || !scope.getTenantId().equals(registered.ephemeralTenantId()))
                || !storageId.equals(registered.tenantWorkspaceId())
                || !"workspace".equals(externalIsolationClass(registered))
                || !scope.getCanonicalCwd().equals(registered.mountRoot())) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    private String externalIsolationClass(
            ExternalStorageRegistry.RegisteredExternalStorage registered) {
        return registered.isolationClass() == null
                ? boundSessionIsolationClass : registered.isolationClass();
    }

    private Mount mount(ContextBinding binding) {
        if (!local) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Mount configured = mounts.get(new Storage(binding.getTenantId(), binding.getStorageId()));
        if (configured != null) {
            return configured;
        }
        return createdMount(authority.createdStorageRoot(binding.getTenantId(), binding.getStorageId()));
    }

    public boolean listMountAvailable(ContextBinding binding, Map<String, Path> roots) {
        try {
            return local && (hasConfiguredMount(binding) || createdMount(roots.get(binding.getStorageId())) != null);
        } catch (RuntimeBrokerException unavailable) {
            return false;
        }
    }

    private static Mount createdMount(Path root) {
        if (root == null) {
            return null;
        }
        try {
            return new Mount(root, Files.readAttributes(root, BasicFileAttributes.class).fileKey());
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    // The acquire-path mount check: every I/O anomaly is the terminal
    // verdict it has always been — only the settlement probe below is
    // allowed to classify a momentary fault as retryable.
    private static void verifyMountIntact(Mount mount) {
        try {
            if (!mount.root().equals(mount.root().toRealPath())
                    || !Objects.equals(mount.fileKey(), Files.readAttributes(
                            mount.root(), BasicFileAttributes.class).fileKey())) {
                throw WorkspaceExecutionStore.unavailable();
            }
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    private static void verifyMountIntactForProbe(Mount mount) {
        try {
            if (!mount.root().equals(mount.root().toRealPath())
                    || !Objects.equals(mount.fileKey(), Files.readAttributes(
                            mount.root(), BasicFileAttributes.class).fileKey())) {
                throw WorkspaceExecutionStore.unavailable();
            }
        // The mount root itself being gone is a permanent configuration
        // fact, not a momentary blip — only a genuine I/O hiccup retries.
        } catch (NoSuchFileException error) {
            throw WorkspaceExecutionStore.unavailable();
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailableTransient(error);
        }
    }

    // The acquire-path directory rule: the shape the tool-turn path has
    // always had — refusal predicates, every I/O anomaly terminal. The
    // remarketing of a momentary fault as retryable exists only for the
    // settlement probe, whose caller is prepared to re-arm a budgeted
    // retry; the acquire path fails the Turn immediately with the
    // accurate code instead (an ENOTDIR-shaped cwd must not surface as
    // hosted_harness_unavailable or park the binding RECOVERY_BLOCKED).
    public static void requireDirectory(String root, String cwdRelative) {
        try {
            Path base = Path.of(root);
            Path directory = base.resolve(cwdRelative).normalize();
            if (!directory.startsWith(base)
                    || !Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)
                    || !directory.toRealPath().equals(directory)
                    || !Files.isReadable(directory)
                    || !Files.isExecutable(directory)) {
                throw WorkspaceExecutionStore.unavailable();
            }
        // The missing-directory shape (NoSuchFileException) and every
        // other I/O anomaly share the terminal verdict.
        } catch (IOException | IllegalArgumentException
                | SecurityException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // The probe twin: throwing calls (not the false-on-error predicates),
    // so each failure shape reaches the catch arms, whose classifier works
    // by the verdict: a vanished target, a permission denial, and ENOTDIR
    // or ELOOP structural shapes are terminal, only opaque blips retry.
    // ENOTDIR/ELOOP surface as bare FileSystemException on some JDKs — no
    // subclass to catch — so the residual arm walks the ancestor chain
    // instead: a regular file or a dangling/looping symlink in the chain
    // is structural, whatever is left (ESTALE/EIO, ENAMETOOLONG) is
    // momentary and retries through the budget.
    public static void requireDirectoryForProbe(String root, String cwdRelative) {
        Path base = Path.of(root);
        Path directory = base.resolve(cwdRelative).normalize();
        try {
            if (!directory.startsWith(base)
                    || !Files.readAttributes(directory,
                            BasicFileAttributes.class,
                            LinkOption.NOFOLLOW_LINKS).isDirectory()
                    || !directory.toRealPath().equals(directory)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            directory.getFileSystem().provider().checkAccess(directory,
                    AccessMode.READ,
                    AccessMode.EXECUTE);
        } catch (NoSuchFileException
                | AccessDeniedException | SecurityException
                | IllegalArgumentException error) {
            throw WorkspaceExecutionStore.unavailable();
        } catch (IOException error) {
            throw hasStructuralAncestor(base, directory)
                    ? WorkspaceExecutionStore.unavailable()
                    : WorkspaceExecutionStore.unavailableTransient(error);
        }
    }

    private static boolean hasStructuralAncestor(Path base, Path directory) {
        for (Path cursor = directory; cursor != null && !cursor.equals(base);
                cursor = cursor.getParent()) {
            if (Files.isRegularFile(cursor, LinkOption.NOFOLLOW_LINKS)) {
                return true;
            }
            if (Files.isSymbolicLink(cursor)) {
                try {
                    cursor.toRealPath();
                } catch (IOException | RuntimeException error) {
                    return true;
                }
            }
        }
        return false;
    }

    public ContextBinding savedBinding(String sessionId) {
        return sessions.findSessionById(sessionId).map(SessionRecord::workspace)
                .orElseThrow(WorkspaceExecutionStore::unavailable);
    }

    public record Resolved(ContextBinding binding, RuntimeScope scope, boolean grepSupported) {
        public Resolved(ContextBinding binding, RuntimeScope scope) {
            this(binding, scope, false);
        }
    }

    private record Storage(String tenantId, String storageId) {
    }

    private record Mount(Path root, Object fileKey) {
    }
}
