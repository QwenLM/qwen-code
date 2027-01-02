package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitCloneSupervisor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalGitSupervisor;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.host.RuntimeStateFiles;
import com.alibaba.qwen.code.runtimebroker.spi.OperatorRuntimeRecovery;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;
import org.apache.commons.lang3.StringUtils;

import java.io.IOException;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.UserPrincipal;
import java.nio.file.attribute.UserPrincipalNotFoundException;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Stream;

public final class LocalRuntimeProviderFactory implements RuntimeProviderFactory, LocalGitSupervisor.Factory,
        LocalGitCloneSupervisor.Factory {
    private static final String CGROUP_ROOT = "cgroup-root";
    private static final String MAX_IDLE = "physical-worker-pool-max-idle";

    private static Integer maxIdle(ManagedAgentSettings settings) {
        String value = settings.getRuntimeBroker().getProviderOptions().get(MAX_IDLE);
        if (value == null) {
            return null;
        }
        if (value.matches("[0-9]+")) {
            try {
                return Integer.valueOf(value);
            } catch (NumberFormatException ignored) {
                // Report overflow like other invalid provider options.
            }
        }
        throw new IllegalStateException("Local provider-options." + MAX_IDLE + " must be a nonnegative integer");
    }

    @Override
    public LocalGitCloneSupervisor createCloneSupervisor(ManagedAgentSettings settings) throws IOException {
        Path groups = requireGitIsolation(settings);
        var broker = settings.getRuntimeBroker();
        var options = broker.getProviderOptions();
        String socket = options.get("git-clone-relay");
        String identity = options.get("git-clone-relay-id");
        String digest = options.get("git-clone-sha256");
        String limit = options.get("git-clone-max-bytes");
        String root = broker.getWorkspaceCreationRoot();
        if (StringUtils.isAnyBlank(socket, identity, digest, limit, root)
                || !socket.startsWith("/") || !root.startsWith("/") || !identity.matches("[0-9]+:[0-9]+")
                || !digest.matches("[0-9a-f]{64}") || !limit.matches("[1-9][0-9]{0,17}")) {
            throw new IOException("Invalid Clone deployment options.");
        }
        return new LinuxGitCloneSupervisor(groups, Path.of(broker.privateRootfs()),
                Path.of(socket), identity, digest, Path.of(broker.getWorkspaceCreationRoot()), Long.parseLong(limit));
    }

    @Override
    public LocalGitSupervisor createGitSupervisor(ManagedAgentSettings settings) throws IOException {
        Path groups = requireGitIsolation(settings);
        return new LinuxGitSupervisor(groups, Path.of(settings.getRuntimeBroker().privateRootfs()));
    }

    Path requireGitIsolation(ManagedAgentSettings settings) throws IOException {
        validate(settings);
        var broker = settings.getRuntimeBroker();
        if (!broker.isEnabled() || !kinds().contains(broker.getProvisioner()) || broker.privateRootfs() == null
                || !settings.getHarness().isWorkspaceFilesEnabled()
                || StringUtils.isBlank(broker.getWorkspaceCreationRoot())
                || broker.isPhysicalWorkerPoolEnabled() || broker.isExternalWorkspaceCompanionEnabled()
                || broker.isLocalDirectoryImportEnabled()
                || !broker.getWorkspaceMounts().isEmpty() || broker.getSsh().isEnabled()) {
            throw new IOException("Git requires an exclusive private local Runtime.");
        }
        Path image = Path.of(broker.privateRootfs());
        Path root = Path.of(broker.getWorkspaceCreationRoot());
        RuntimeStateFiles.validateDirectory(root);
        if (root.startsWith(image) || image.startsWith(root)) {
            throw new IOException("Git image and Workspace creation root must be separate.");
        }
        return gitCgroupRoot(broker.getProviderOptions());
    }

    static Path gitCgroupRoot(Map<String, String> options) throws IOException {
        String configured = options.get("git-cgroup-root");
        if (StringUtils.isBlank(configured)) {
            throw new IOException("Git requires provider-options.git-cgroup-root.");
        }
        Path git = Path.of(configured);
        Path runtime = Path.of(options.get(CGROUP_ROOT));
        if (!git.equals(git.toRealPath()) || !runtime.equals(runtime.toRealPath())
                || git.startsWith(runtime) || runtime.startsWith(git) || Files.isSameFile(git, runtime)) {
            throw new IOException("Git and Runtime cgroup roots must be canonical and separate.");
        }
        return git;
    }

    @Override
    public Set<String> kinds() {
        return Set.of(LocalProcessRuntimeProvisioner.KIND);
    }

    @Override
    public void validate(ManagedAgentSettings settings) {
        var broker = settings.getRuntimeBroker();
        require(broker.getStateDirectory(), "Runtime Broker state directory");
        require(broker.getNodeExecutable(), "Node.js executable");
        require(broker.getWorkerEntry(), "Runtime worker entry");
        if (!broker.getEnvironment().isEmpty()) {
            throw new IllegalStateException("Merged local Runtime provisioner does not accept extra environment");
        }
        if (broker.isPhysicalWorkerPoolEnabled()) {
            maxIdle(settings);
        }
        int warmPoolSize = broker.getLocalWarmPoolSize();
        if (warmPoolSize < 0 || warmPoolSize > LocalWarmWorkerPool.MAX_POOL_SIZE) {
            throw new IllegalStateException("Runtime Broker local-warm-pool-size must be between 0 and "
                    + LocalWarmWorkerPool.MAX_POOL_SIZE);
        }
        String cgroupRoot = broker.getProviderOptions().get(CGROUP_ROOT);
        if (StringUtils.isNotBlank(cgroupRoot)
                && (!broker.isDurableLocalProcess() || !"Linux".equals(System.getProperty("os.name"))
                    || !Path.of(cgroupRoot).isAbsolute() || settings.getManagedExtensions().isEnabled())) {
            throw new IllegalStateException("Local provider-options.cgroup-root requires durable Linux local-process"
                    + " and no Managed extension profile.");
        }
        if (broker.privateRootfs() != null
                && (StringUtils.isBlank(cgroupRoot) || !Path.of(broker.privateRootfs()).isAbsolute()
                    || !broker.isVerifiedWorkspaceRecoveryEnabled()
                    || !"session".equals(broker.getBoundSessionIsolationClass())
                    || broker.isChildWorkspacesEnabled() || broker.isSessionWorktreesEnabled()
                    || settings.getHarness().isWorkspaceChildAgentsEnabled() || broker.isToolMeasurements()
                    || broker.isWebTerminal() || settings.getToolPublication().isEnabled()
                    || !broker.getSsh().getNodes().isEmpty())) {
            throw new IllegalStateException("Private-root confinement requires an absolute image, verified"
                    + " Session-exclusive local cgroups, and no optional executable profile.");
        }
        if (settings.getManagedExtensions().isEnabled()) {
            String directory = settings.getManagedExtensions().getCacheDirectory();
            if (directory == null || !Path.of(directory).isAbsolute()) {
                throw new IllegalArgumentException("Extension cache must be absolute");
            }
        }
    }

    @Override
    public RuntimeProvisioner create(ManagedAgentSettings settings, RuntimeTransport transport,
            RuntimeProviderDependencies dependencies) {
        validate(settings);
        var broker = settings.getRuntimeBroker();
        List<String> command = List.of(Path.of(broker.getNodeExecutable()).toAbsolutePath().toString(),
                Path.of(broker.getWorkerEntry()).toAbsolutePath().toString(), "managed-runtime-worker");
        Path stateDirectory = Path.of(broker.getStateDirectory()).toAbsolutePath().normalize();
        if (broker.isDurableLocalProcess()) {
            requireRecoveryDirectoryOutsideWorkspaces(broker, stateDirectory);
        } else if (!canCreateDirectory(stateDirectory)) {
            // Refuse at wiring time, without creating anything, so a state
            // path that can never hold the directory is diagnosed here with
            // its path instead of at every later provision.
            throw new IllegalStateException(
                    "Runtime Broker state directory is unavailable: " + stateDirectory);
        }
        String cgroupRoot = broker.getProviderOptions().get(CGROUP_ROOT);
        LocalProcessRuntimeProvisioner provider = broker.isDurableLocalProcess()
                ? LocalProcessRuntimeProvisioner.durable(command, stateDirectory, http(transport),
                        broker.isTrustedLocalRebootRecovery(), StringUtils.isBlank(cgroupRoot) ? null : Path.of(cgroupRoot),
                        broker.privateRootfs() == null ? null : Path.of(broker.privateRootfs()))
                : new LocalProcessRuntimeProvisioner(command, stateDirectory, http(transport));
        try {
            provider.withDefaultNodeHeapLimit(true);
            if (settings.getManagedExtensions().isEnabled()) {
                provider.withManagedExtensionCacheDirectory(settings.getManagedExtensions().getCacheDirectory(),
                        settings.getManagedExtensions().getCgroupRoot());
            }
            if (broker.isDurableLocalProcess() && StringUtils.isNotBlank(broker.getCredentialKey())) {
                // Also allow draining bindings created before pooling was disabled.
                provider.withPoolRecoveryKeys(Stream.concat(Stream.of(broker.getCredentialKey()),
                        broker.getPreviousCredentialKeys().values().stream()).map(Base64.getDecoder()::decode).toList());
            }
            if (broker.isPhysicalWorkerPoolEnabled()) {
                provider.withPhysicalWorkerPool(true, maxIdle(settings));
            }
            if (!broker.isDurableLocalProcess() && broker.getLocalWarmPoolSize() > 0) {
                provider.withWarmPoolSize(broker.getLocalWarmPoolSize());
            }
            return provider;
        } catch (RuntimeException | Error error) {
            provider.close();
            throw error;
        }
    }

    @Override
    public OperatorRuntimeRecovery createForMaintenance(ManagedAgentSettings.RuntimeBroker settings,
            RuntimeTransport transport) {
        if (!settings.isDurableLocalProcess() || !kinds().contains(settings.getProvisioner())) {
            throw new IllegalStateException("Offline recovery requires durable local-process provisioning");
        }
        Path stateDirectory = Path.of(settings.getStateDirectory()).toAbsolutePath().normalize();
        try {
            RuntimeStateFiles.validateDirectory(stateDirectory);
        } catch (IOException error) {
            throw new IllegalStateException("Original Runtime state directory is unavailable", error);
        }
        return LocalProcessRuntimeProvisioner.durable(List.of("maintenance-never-starts-worker"),
                stateDirectory, http(transport),
                settings.isTrustedLocalRebootRecovery());
    }

    @Override
    public boolean usesLocalWorkspace() {
        return true;
    }

    @Override
    public List<Check> preflight(ManagedAgentSettings settings) {
        var broker = settings.getRuntimeBroker();
        return List.of(directoryCheck("broker-state", broker.getStateDirectory(),
                        broker.isDurableLocalProcess(), broker, settings.getServiceUser()),
                executableCheck("node", broker.getNodeExecutable()),
                readableCheck("worker-entry", broker.getWorkerEntry()));
    }

    private static HttpRuntimeTransport http(RuntimeTransport transport) {
        if (transport instanceof HttpRuntimeTransport http) {
            return http;
        }
        throw new IllegalArgumentException("Local Runtime requires the shared HTTP transport");
    }

    private static void require(String value, String name) {
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException(name + " is required");
        }
    }

    private static boolean canCreateDirectory(Path directory) {
        Path existing = directory.toAbsolutePath().normalize();
        // NOFOLLOW_LINKS: a dangling symlink is not an absent path —
        // createDirectories can never create through it. Creating a child
        // needs write and search on the nearest existing ancestor.
        while (existing != null && !Files.exists(existing, LinkOption.NOFOLLOW_LINKS)) {
            existing = existing.getParent();
        }
        return existing != null && Files.isDirectory(existing)
                && Files.isWritable(existing) && Files.isExecutable(existing);
    }

    private static void requireRecoveryDirectoryOutsideWorkspaces(ManagedAgentSettings.RuntimeBroker broker,
            Path directory) {
        try {
            Path candidate = Files.exists(directory) ? directory.toRealPath()
                    : directory.getParent().toRealPath().resolve(directory.getFileName());
            // A blank `workspace-cwd` means "no Workspace cwd configured", as it
            // does in ManagedAgentPreflight; `Path.of("")` would otherwise resolve
            // to this process's own directory and make the verdict caller-cwd
            // dependent.
            if (!StringUtils.isBlank(broker.getWorkspaceCwd())
                    && candidate.startsWith(Path.of(broker.getWorkspaceCwd()).toRealPath())) {
                throw new IllegalStateException(recoveryDirectoryOutsideRootsMessage());
            }
            if (!broker.getWorkspaceCreationRoot().isBlank()
                    && candidate.startsWith(Path.of(broker.getWorkspaceCreationRoot()).toRealPath())) {
                throw new IllegalStateException(recoveryDirectoryOutsideRootsMessage());
            }
            for (var mount : broker.getWorkspaceMounts()) {
                if (candidate.startsWith(Path.of(mount.root()).toRealPath())) {
                    throw new IllegalStateException(recoveryDirectoryOutsideRootsMessage());
                }
            }
        } catch (IOException error) {
            throw new IllegalStateException("Runtime recovery directory could not be verified", error);
        }
    }

    private static String recoveryDirectoryOutsideRootsMessage() {
        return "Runtime recovery directory must be outside Workspace roots; set"
                + " QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY outside every configured Workspace"
                + " root, or opt out with QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS=false"
                + " and QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY=false";
    }

    private static UserPrincipal expectedOwner(String serviceUser) throws IOException {
        if (StringUtils.isBlank(serviceUser)) {
            return RuntimeStateFiles.processOwner();
        }
        return FileSystems.getDefault().getUserPrincipalLookupService()
                .lookupPrincipalByName(serviceUser);
    }

    private static Check directoryCheck(String name, String path, boolean durable,
            ManagedAgentSettings.RuntimeBroker broker, String serviceUser) {
        if (StringUtils.isBlank(path)) {
            return new Check(name, Status.FAIL, "not configured",
                    "set the directory");
        }
        Path directory = Path.of(path);
        if (durable) {
            // Delegate to the same checks create() runs instead of re-deriving
            // them: the store validates an existing directory itself, and both
            // shapes must lie outside the Workspace roots.
            Path absolute = directory.toAbsolutePath().normalize();
            if (Files.exists(directory, LinkOption.NOFOLLOW_LINKS)) {
                try {
                    requireRecoveryDirectoryOutsideWorkspaces(broker, absolute);
                    if (!absolute.equals(absolute.toRealPath())) {
                        throw new IOException("Recovery path is not canonical");
                    }
                    // Judge ownership against the account the Broker runs as,
                    // not the checker: root --check is recommended, so the owner
                    // operand is the configured service account. The store
                    // enforces the same ownership as its own process at startup.
                    // With no service account configured the Broker runs as its
                    // launcher, which a checker that does not own the directory
                    // (root --check of a bare deployment) cannot be assumed to
                    // be: ownership is then unjudgeable, so it warns instead of
                    // failing, while type, mode and canonicality still fail.
                    if (StringUtils.isBlank(serviceUser)) {
                        UserPrincipal owner = Files.getOwner(absolute);
                        if (!owner.equals(RuntimeStateFiles.processOwner())) {
                            RuntimeStateFiles.validate(absolute, true, owner);
                            return new Check(name, Status.WARN,
                                    path + " is owned by " + owner.getName()
                                            + ", not the checking account",
                                    "set QWEN_MANAGED_AGENT_SERVICE_USER to the account that"
                                            + " launches the Broker, or run --check as that"
                                            + " account");
                        }
                    }
                    RuntimeStateFiles.validate(absolute, true, expectedOwner(serviceUser));
                } catch (UserPrincipalNotFoundException unknown) {
                    return new Check(name, Status.WARN,
                            path + " cannot be judged: service account " + serviceUser
                                    + " does not exist",
                            "create the account, or correct QWEN_MANAGED_AGENT_SERVICE_USER");
                } catch (IOException | RuntimeException error) {
                    return new Check(name, Status.FAIL,
                            path + " is not a valid durable state directory: " + error.getMessage(),
                            "use a canonical, owner-private rwx------ directory owned by the"
                                    + " service account, outside the Workspace roots");
                }
                return new Check(name, Status.PASS, path, null);
            }
            // The store refuses a symlinked recovery path and creates the leaf
            // single-level, then fsyncs the parent for READ: the parent must
            // already exist, be readable, writable and searchable, and the
            // path must be symlink-free.
            for (Path current = absolute; current != null; current = current.getParent()) {
                if (Files.isSymbolicLink(current)) {
                    return new Check(name, Status.FAIL, path + " is under a symbolic link",
                            "point the state directory at a canonical path; the durable store"
                                    + " refuses a symlinked recovery path");
                }
            }
            Path parent = absolute.getParent();
            if (parent == null || !Files.isDirectory(parent)
                    || !Files.isReadable(parent) || !Files.isWritable(parent)
                    || !Files.isExecutable(parent)) {
                return new Check(name, Status.FAIL, path + " cannot be created",
                        "ensure the parent directory " + parent
                                + " exists and is readable, writable and searchable");
            }
            try {
                requireRecoveryDirectoryOutsideWorkspaces(broker, absolute);
            } catch (RuntimeException error) {
                return new Check(name, Status.FAIL, path + " " + error.getMessage(), null);
            }
            return new Check(name, Status.WARN,
                    path + " does not exist yet; created during Broker wiring", null);
        }
        if (!Files.exists(directory, LinkOption.NOFOLLOW_LINKS)) {
            // The ephemeral provisioner creates the state directory at first
            // spawn, so an absent but creatable path no longer refuses the
            // deployment.
            if (canCreateDirectory(directory)) {
                return new Check(name, Status.WARN,
                        path + " does not exist yet; created at first Runtime spawn", null);
            }
            return new Check(name, Status.FAIL,
                    path + " cannot be created", "create it or fix the parent directory permissions");
        }
        if (!Files.isDirectory(directory)) {
            return new Check(name, Status.FAIL,
                    path + " is not a directory", "create it");
        }
        if (!Files.isWritable(directory) || !Files.isExecutable(directory)) {
            return new Check(name, Status.FAIL, path + " is not writable and searchable",
                    "grant write and search access to the service account");
        }
        return new Check(name, Status.PASS, path, null);
    }

    private static Check executableCheck(String name, String path) {
        if (StringUtils.isBlank(path)) {
            return new Check(name, Status.FAIL, "not configured",
                    "set the executable path");
        }
        return Files.isExecutable(Path.of(path))
                ? new Check(name, Status.PASS, path, null)
                : new Check(name, Status.FAIL, path + " is not executable",
                        "install the executable or fix its path");
    }

    private static Check readableCheck(String name, String path) {
        if (StringUtils.isBlank(path)) {
            return new Check(name, Status.FAIL, "not configured",
                    "set the worker entry path");
        }
        return Files.isReadable(Path.of(path))
                ? new Check(name, Status.PASS, path, null)
                : new Check(name, Status.FAIL, path + " is not readable",
                        "install the Qwen Code CLI or fix its path");
    }
}
