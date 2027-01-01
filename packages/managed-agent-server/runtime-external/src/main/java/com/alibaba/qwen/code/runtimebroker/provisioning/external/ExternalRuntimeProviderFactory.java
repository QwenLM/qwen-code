package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.protocol.ExternalRuntimeKinds;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeSupport;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;
import org.apache.commons.lang3.StringUtils;

import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;

public final class ExternalRuntimeProviderFactory implements RuntimeProviderFactory, ExternalRuntimeSupport {
    @Override
    public ExternalRuntimeClient createClient(ManagedAgentSettings settings) {
        var broker = settings.getRuntimeBroker();
        validateHttpProvider(broker);
        return new ExternalHttpRuntimeClient(
                URI.create(broker.getExternalProviderUrl()), broker.getExternalProviderToken(),
                broker.getExternalRequestTimeout());
    }

    @Override
    public Set<String> kinds() {
        return Set.of(RuntimeProviderKinds.EXTERNAL_SCRATCH, RuntimeProviderKinds.EXTERNAL_WORKSPACE);
    }

    @Override
    public RuntimeProvisioner create(ManagedAgentSettings settings, RuntimeTransport transport,
            RuntimeProviderDependencies dependencies) {
        validate(settings, dependencies);
        var broker = settings.getRuntimeBroker();
        boolean workspace = ExternalRuntimeKinds.isWorkspace(broker.getProvisioner())
                || broker.isExternalWorkspaceCompanionEnabled();
        String extensionCache = settings.isExternalWorkspaceExecutionConfigured()
                ? settings.getManagedExtensions().getCacheDirectory() : null;
        ExternalStorageRegistry storage = workspace ? dependencies.externalStorage() : null;
        RuntimeBindingRepository bindings = optionalBindings(dependencies);
        ExternalRuntimeClient client;
        boolean ownsClient = false;
        if (dependencies.externalRuntime().isPresent()) {
            client = dependencies.externalRuntime().get();
        } else {
            client = new ExternalHttpRuntimeClient(
                    URI.create(broker.getExternalProviderUrl()), broker.getExternalProviderToken(),
                    broker.getExternalRequestTimeout());
            ownsClient = true;
        }
        RuntimeTransport externalTransport;
        boolean ownsTransport = false;
        if (dependencies.externalRuntimeTransport().isPresent()) {
            externalTransport = dependencies.externalRuntimeTransport().get();
        } else if (transport instanceof HttpRuntimeTransport http) {
            externalTransport = http;
        } else {
            externalTransport = new HttpRuntimeTransport();
            ownsTransport = true;
        }
        return workspace
                ? new ExternalWorkspaceProvisioner(client, storage, broker.getExternalProviderId(),
                        broker.getExternalStartupTimeout(), externalTransport, extensionCache, bindings,
                        ownsClient, ownsTransport)
                : new ExternalRuntimeProvisioner(client, broker.getExternalProviderId(),
                        broker.getExternalStartupTimeout(), externalTransport, bindings, ownsClient, ownsTransport);
    }

    private static RuntimeBindingRepository optionalBindings(RuntimeProviderDependencies dependencies) {
        if (dependencies == null) {
            return null;
        }
        try {
            return dependencies.bindings();
        } catch (IllegalStateException unavailable) {
            return null;
        }
    }

    @Override
    public List<Check> preflight(ManagedAgentSettings settings) {
        var broker = settings.getRuntimeBroker();
        boolean companion = broker.isExternalWorkspaceCompanionEnabled()
                && !ExternalRuntimeKinds.isExternal(broker.getProvisioner());
        Check accepted = new Check("broker", Status.PASS,
                (companion ? RuntimeProviderKinds.EXTERNAL_WORKSPACE + " companion" : broker.getProvisioner())
                        + " configuration accepted; provider reachability,"
                        + " worker attestation and storage registration are checked on first use", null);
        if (ExternalRuntimeKinds.isWorkspace(broker.getProvisioner()) || companion) {
            List<Check> checks = new ArrayList<>();
            checks.add(accepted);
            checks.add(new Check("external-prerequisite", Status.WARN,
                    settings.isExternalWorkspaceFilesConfigured()
                            ? "External files require exact Harness negotiation and current registration;"
                                    + " original-worker close proof is checked at drain"
                            : "external-workspace files are disabled or incompletely configured;"
                                    + " new Hosted files Sessions fail closed",
                    "keep this profile out of production until files execution and"
                            + " Session close are verified (step 3b/3c)"));
            if (settings.getHarness().isExternalWorkspaceShellEnabled()) {
                checks.add(new Check("external-shell-prerequisite", Status.WARN,
                        settings.isExternalWorkspaceShellConfigured()
                                ? "External foreground Shell is enabled: the deployment default keeps asking approval,"
                                        + " captured bytes travel through the publication service, and"
                                        + " Session close waits for a drained-stop proof"
                                : "external-workspace Shell is enabled but incompletely configured;"
                                        + " new Hosted Shell Sessions fail closed",
                        "keep this profile out of production until foreground Shell execution,"
                                + " publication drain and in-flight Session close are verified (#15512 slice C)"));
            }
            return checks;
        }
        return List.of(accepted);
    }

    @Override
    public void validate(ManagedAgentSettings settings) {
        validate(settings, RuntimeProviderDependencies.NONE);
    }

    @Override
    public void validate(ManagedAgentSettings settings, RuntimeProviderDependencies dependencies) {
        validateProfile(settings);
        var broker = settings.getRuntimeBroker();
        if ((ExternalRuntimeKinds.isExternal(broker.getProvisioner())
                || broker.isExternalWorkspaceCompanionEnabled())
                && dependencies.externalRuntime().isEmpty()) {
            validateHttpProvider(broker);
        }
    }

    @Override
    public void validateProfile(ManagedAgentSettings settings) {
        var runtimeBroker = settings.getRuntimeBroker();
        var harness = settings.getHarness();
        String provisioner = runtimeBroker.getProvisioner();
        boolean primaryExternal = ExternalRuntimeKinds.isExternal(provisioner);
        boolean companion = !primaryExternal && runtimeBroker.isExternalWorkspaceCompanionEnabled();
        if (!primaryExternal && !companion) {
            return;
        }
        if (companion) {
            validateCompanionProfile(settings, runtimeBroker, harness);
            return;
        }
        boolean workspace = ExternalRuntimeKinds.isWorkspace(provisioner);
        // The external foreground-Shell profile (#15512 slice C) is admitted
        // only behind its own switch and on top of eligible external files.
        // General Shell execution requires the complete extension configuration;
        // the legacy external foreground-Shell lane keeps its own eligibility gate.
        boolean externalShell = workspace && harness.isExternalWorkspaceShellEnabled();
        boolean execution = settings.isExternalWorkspaceExecutionConfigured();
        // Only the Shell lane's own extras are checked here. Calling
        // settings.isExternalWorkspaceFilesConfigured() would re-enter this
        // method through its own factory.validate() and recurse forever; the
        // rest of this method already is the external-files eligibility rule.
        if (harness.isWorkspaceFilesEnabled() && !workspace
                || harness.isWorkspaceShellEnabled() && !execution
                || externalShell && (!settings.getToolPublication().isEnabled()
                        || harness.getApprovalMode() == null
                        || !Set.of("default", "auto-edit")
                                .contains(harness.getApprovalMode().toLowerCase(java.util.Locale.ROOT)))
                // Extension execution is what needs the full profile, so only that
                // switch is charged for it here. Control-plane package management
                // (extensions.enabled) publishes and manages packages without running
                // anything on the worker. Do not widen this back to the package
                // switch: no managed-extensions.mode is content-only here, so every
                // mode keeps requiring the complete developer-process-group setup.
                || workspace && !execution && settings.getManagedExtensions().isEnabled()
                || !runtimeBroker.getWorkspaceMounts().isEmpty()
                || StringUtils.isNotBlank(runtimeBroker.getWorkspaceCreationRoot())
                || runtimeBroker.isLocalDirectoryImportEnabled()
                || runtimeBroker.isVerifiedWorkspaceRecoveryEnabled()
                || runtimeBroker.isOperatorRecoveryEnabled()
                || runtimeBroker.isChildWorkspacesEnabled() || runtimeBroker.isChildSnapshotsEnabled()
                || runtimeBroker.getSsh().isEnabled() || !runtimeBroker.getSsh().getNodes().isEmpty()) {
            throw new IllegalStateException(workspace
                    ? "External Workspace Runtime requires registered storage; foreground Shell needs its"
                            + " own switch, tool publication and default or auto-edit approval. Extension"
                            + " execution requires the full developer-process-group configuration with an"
                            + " absolute cache directory; local mounts, children and recovery features must stay disabled"
                    : "External Runtime supports scratch Sessions only;"
                            + " managed Workspace features must be disabled");
        }
        if (!"session".equals(runtimeBroker.getIsolationClass())
                || externalShell && !"session".equals(runtimeBroker.getBoundSessionIsolationClass())
                || !("session".equals(runtimeBroker.getBoundSessionIsolationClass())
                        || workspace
                                && "workspace".equals(runtimeBroker.getBoundSessionIsolationClass()))) {
            throw new IllegalStateException("External Runtime requires session isolation");
        }
        if (runtimeBroker.isTrustedLocalRebootRecovery()) {
            throw new IllegalStateException("External Runtime requires"
                    + " QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY=false");
        }
        String digest = harness.getCapabilityDigest();
        if (StringUtils.isNotBlank(digest) && !digest.matches("sha256:[0-9a-f]{64}")) {
            throw new IllegalStateException("External Runtime Harness capability digest"
                    + " must be sha256:<64 lowercase hex>");
        }
        BrokerValues.requireId(runtimeBroker.getExternalProviderId(), "External Runtime provider ID");
        BrokerValues.requireId(runtimeBroker.getWorkspaceId(), "External Runtime workspace ID");
        String cwd = runtimeBroker.getWorkspaceCwd();
        if (cwd == null || !cwd.startsWith("/")
                || Arrays.stream(cwd.substring(1).split("/", -1))
                        .anyMatch(part -> part.isEmpty() || part.equals(".") || part.equals(".."))) {
            throw new IllegalStateException("External Runtime workspace cwd must be an absolute normalized"
                    + " worker path other than the filesystem root");
        }
        Duration request = runtimeBroker.getExternalRequestTimeout();
        Duration startup = runtimeBroker.getExternalStartupTimeout();
        if (request == null || request.compareTo(Duration.ofMillis(1)) < 0
                || startup == null || startup.compareTo(Duration.ofMillis(1)) < 0) {
            throw new IllegalStateException("External Runtime request and startup timeouts must be at least 1ms");
        }
    }

    private static void validateCompanionProfile(ManagedAgentSettings settings,
            ManagedAgentSettings.RuntimeBroker runtimeBroker,
            ManagedAgentSettings.Harness harness) {
        boolean externalShell = harness.isExternalWorkspaceShellEnabled();
        if (externalShell && (!settings.getToolPublication().isEnabled()
                || harness.getApprovalMode() == null
                || !Set.of("default", "auto-edit")
                        .contains(harness.getApprovalMode().toLowerCase(java.util.Locale.ROOT)))) {
            throw new IllegalStateException(
                    "External Workspace foreground Shell requires tool publication and default or auto-edit approval");
        }
        if (!"session".equals(runtimeBroker.getIsolationClass())
                || externalShell && !"session".equals(runtimeBroker.getBoundSessionIsolationClass())
                || !("session".equals(runtimeBroker.getBoundSessionIsolationClass())
                        || "workspace".equals(runtimeBroker.getBoundSessionIsolationClass()))) {
            throw new IllegalStateException("External Workspace companion requires session isolation");
        }
        String digest = harness.getCapabilityDigest();
        if (StringUtils.isNotBlank(digest) && !digest.matches("sha256:[0-9a-f]{64}")) {
            throw new IllegalStateException("External Runtime Harness capability digest"
                    + " must be sha256:<64 lowercase hex>");
        }
        BrokerValues.requireId(runtimeBroker.getExternalProviderId(), "External Runtime provider ID");
        Duration request = runtimeBroker.getExternalRequestTimeout();
        Duration startup = runtimeBroker.getExternalStartupTimeout();
        if (request == null || request.compareTo(Duration.ofMillis(1)) < 0
                || startup == null || startup.compareTo(Duration.ofMillis(1)) < 0) {
            throw new IllegalStateException("External Runtime request and startup timeouts must be at least 1ms");
        }
    }

    private static void validateHttpProvider(ManagedAgentSettings.RuntimeBroker runtimeBroker) {
        URI provider;
        try {
            provider = URI.create(runtimeBroker.getExternalProviderUrl());
        } catch (IllegalArgumentException | NullPointerException error) {
            throw new IllegalStateException("External Runtime provider URL must be an HTTP(S) URL");
        }
        if ((!"http".equals(provider.getScheme()) && !"https".equals(provider.getScheme()))
                || provider.getHost() == null || provider.getUserInfo() != null
                || provider.getQuery() != null || provider.getFragment() != null) {
            throw new IllegalStateException("External Runtime provider URL must be an HTTP(S) URL"
                    + " without credentials, query or fragment");
        }
        String token = runtimeBroker.getExternalProviderToken();
        if (token == null || !token.matches("[A-Za-z0-9._~+/=-]{16,4096}")) {
            throw new IllegalStateException("External Runtime provider token must be 16-4096 safe characters");
        }
        // The shipped templates' placeholder satisfies the format rule, but
        // anyone can read it in the distribution (preflight refuses the same
        // shape for the Harness token).
        if (token.startsWith("replace-")) {
            throw new IllegalStateException("External Runtime provider token is still"
                    + " the shipped template placeholder");
        }
    }
}
