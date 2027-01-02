package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.config.runtime.RuntimeProviderRegistry;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ExternalRuntimeKinds;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import jakarta.annotation.PostConstruct;
import lombok.AccessLevel;
import lombok.Getter;
import lombok.Setter;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.NestedConfigurationProperty;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.convert.DurationUnit;
import org.springframework.boot.web.server.Ssl;
import org.springframework.context.EnvironmentAware;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.Environment;

import java.io.IOException;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.temporal.ChronoUnit;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

@ConfigurationProperties("qwen.managed-agent")
@Getter
@Setter
public class ManagedAgentProperties
        implements EnvironmentAware,
                ManagedAgentSettings {
    private static final Logger LOG = LoggerFactory.getLogger(
            ManagedAgentProperties.class);

    // The keys the Harness reads from its environment file, which both of
    // its readers must take the same way. NONE: the configuration metadata
    // would otherwise list the constant as a setting, under the class's
    // @Getter.
    @Getter(AccessLevel.NONE)
    private static final Set<String> STRICT_HARNESS_KEYS = Set.of("QWEN_SERVER_TOKEN",
            "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", "QWEN_MANAGED_RUNTIME_BROKER_URL",
            "QWEN_MANAGED_RUNTIME_BROKER_TOKEN", "QWEN_HOSTED_HARNESS_INSTANCE_ID",
            "QWEN_MANAGED_HARNESS_WORK_URL");
    // `-` stays last, where it is literal inside the character class.
    private static final String CREDENTIAL_PUNCTUATION = "._:/+=-";
    private static final Pattern PLAIN_CREDENTIAL =
            Pattern.compile("[A-Za-z0-9" + CREDENTIAL_PUNCTUATION + "]*");
    // A URL may also bracket an IPv6 literal; both readers take `[` and `]`
    // literally in a value.
    private static final String BROKER_URL_KEY = "QWEN_MANAGED_RUNTIME_BROKER_URL";
    @Getter(AccessLevel.NONE)
    private static final Set<String> URL_HARNESS_KEYS = Set.of(BROKER_URL_KEY, "QWEN_MANAGED_HARNESS_WORK_URL");
    private static final Pattern PLAIN_URL =
            Pattern.compile("[A-Za-z0-9\\[\\]" + CREDENTIAL_PUNCTUATION + "]*");

    private final Harness harness = new Harness();
    private final SessionStore sessionStore = new SessionStore();
    private final ClientFiles clientFiles = new ClientFiles();
    private final Memory memory = new Memory();
    private final ToolPublication toolPublication = new ToolPublication();
    private final SessionResources sessionResources = new SessionResources();
    private final SessionImport sessionImport = new SessionImport();
    private final SessionResourceGc sessionResourceGc = new SessionResourceGc();
    private final ObjectStorage objectStorage = new ObjectStorage();
    private final Artifacts artifacts = new Artifacts();
    private final Deliverables deliverables = new Deliverables();
    private final Extensions extensions = new Extensions();
    private final ManagedExtensions managedExtensions = new ManagedExtensions();
    private final Dispatch dispatch = new Dispatch();
    private final Events events = new Events();
    private final RuntimeBroker runtimeBroker = new RuntimeBroker();
    private final Auth auth = new Auth();
    private final Security security = new Security();
    private final InternalServer internalServer = new InternalServer();
    private final Automation automation = new Automation();
    private final Channels channels = new Channels();
    private final WakeRecovery wakeRecovery = new WakeRecovery();
    private final EventTransport eventTransport = new EventTransport();
    private final Schema schema = new Schema();
    private final Telemetry telemetry = new Telemetry();
    private final Diagnostics diagnostics = new Diagnostics();
    private boolean enabled;
    private final ActionParking actionParking = new ActionParking();
    private String agentRevision = "1";
    private boolean sideQueriesEnabled;
    // The tool profiles a stored AgentDefinition may select (D8c-1).
    // hosted-workspace-files/2 joins only after the #13166 glob rollout.
    private List<String> definitionToolProfiles =
            List.of("hosted-workspace-files/1");
    private List<String> definitionModels = List.of();
    private List<ModelOption> modelCatalog = List.of();
    private List<String> modelConfigBaseUrls = List.of();
    private List<String> shellEnvironmentKeys = List.of();
    private boolean hostInstructionsEnabled;
    private boolean skillDisablingEnabled;
    private String trustedActorHeader = "";
    // The account the server runs as; preflight checks file access as it.
    private String serviceUser = "";
    // Validation may run more than once; the file is read only the first time.
    @Getter(AccessLevel.NONE)
    @Setter(AccessLevel.NONE)
    private boolean harnessCredentialsApplied;
    @Getter(AccessLevel.NONE)
    @Setter(AccessLevel.NONE)
    private String harnessBrokerUrl = "";
    // Null on a plain `new`; the sweep then falls back to magnitude bands.
    @Getter(AccessLevel.NONE)
    private Environment environment;

    @Getter
    @Setter
    public static class Diagnostics
            implements ManagedAgentSettings.Diagnostics {
        private boolean exposeTraceId = true;
        private boolean phaseTimingsPersistenceEnabled = true;
    }

    @Getter
    @Setter
    public static class ActionParking {
        private boolean enabled;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration idleDelay = Duration.ofSeconds(60);

        void validate() {
            if (idleDelay == null || idleDelay.toMillis() < 1000
                    || idleDelay.compareTo(Duration.ofMinutes(10)) > 0) {
                throw new IllegalStateException(
                        "qwen.managed-agent.action-parking.idle-delay must be between 1s and 10m;"
                                + " a suffix-less number binds as seconds, so write 60s rather than 60000");
            }
        }
    }

    @Getter
    @Setter
    public static class Memory {
        private boolean enabled;
        private String endpoint;
        private String apiKey;
    }

    @Getter
    @Setter
    public static class Schema {
        private boolean initializeEnabled = true;
    }

    @Override
    public boolean isMemoryEnabled() {
        return memory.isEnabled();
    }

    public boolean admitsPublicChildAgents() {
        // D5′: public children ride the parent's Workspace on a session-scoped
        // worker, so the durable local-process arm and the SSH arm (the same
        // capability expression sshFiles uses) both admit them. CSI resident
        // stays excluded structurally: these provisioner arms never match a
        // resident Workspace, and isPublicShell refuses its files-only
        // profile — there is no resident admission gate.
        return harness.isWorkspaceChildAgentsEnabled() && harness.isWorkspaceShellEnabled()
                && "session".equals(runtimeBroker.getBoundSessionIsolationClass())
                && (runtimeBroker.isDurableLocalProcess()
                        && RuntimeProviderKinds.LOCAL_PROCESS.equals(runtimeBroker.getProvisioner())
                || RuntimeProviderKinds.SSH_PROCESS.equals(runtimeBroker.getProvisioner())
                        && !runtimeBroker.getSsh().getNodes().isEmpty()
                        && "session".equals(runtimeBroker.getIsolationClass()));
    }

    public void setModelCatalog(List<ModelOption> modelCatalog) {
        this.modelCatalog = List.copyOf(modelCatalog);
    }

    @Getter
    @Setter
    public static class ModelOption
            implements ManagedAgentSettings
                    .ModelOption {
        private String modelId;
        private String label;
        private Long contextWindowSize;
        private List<String> reasoningEfforts = List.of();

        public void setReasoningEfforts(List<String> reasoningEfforts) {
            this.reasoningEfforts = reasoningEfforts == null ? List.of() : List.copyOf(reasoningEfforts);
        }
    }

    public void setServiceUser(String serviceUser) {
        this.serviceUser = serviceUser == null ? "" : serviceUser.strip();
    }

    @Override
    public void setEnvironment(Environment environment) {
        this.environment = environment;
    }

    @Override
    public boolean defaultWorkspaceSessionsToPrivate() {
        return environment != null && environment.matchesProfiles("managed-local")
                && "true".equals(environment.getProperty("QWEN_MANAGED_AGENT_LOCAL_WORKSPACE_MEMBERS_ENABLED"));
    }

    @Override
    public String localOperatorActorId() {
        return defaultWorkspaceSessionsToPrivate()
                ? environment.getRequiredProperty("QWEN_MANAGED_AGENT_LOCAL_ADMIN_ACTOR_ID")
                : ManagedAgentSettings.LOCAL_OPERATOR_ACTOR_ID;
    }

    /** Runs the startup validation without a Spring context. */
    public void validateForPreflight() {
        applyHarnessCredentialsFile();
        validateRuntimeProvider();
        validateWorkspaceFiles();
    }

    // The Harness's own environment file is the one copy of the shared
    // credentials. Its values reach this configuration only, never this
    // process's environment, which Runtime workers would inherit.
    private void applyHarnessCredentialsFile() {
        String file = harness.getCredentialsFile();
        if (!harness.isEnabled() || harnessCredentialsApplied || StringUtils.isBlank(file)) {
            return;
        }
        if (StringUtils.isNotBlank(harness.getToken()) || StringUtils.isNotBlank(harness.getCapabilityDigest())) {
            throw new IllegalStateException("Configure the Hosted Harness token and capability digest either in"
                    + " harness.credentials-file or directly, not both");
        }
        Map<String, String> values = readHarnessEnvironmentFile(file);
        String token = credential(values, "QWEN_SERVER_TOKEN", file);
        String digest = credential(values, "QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", file);
        // The Harness takes an empty value as set, and then refuses to start
        // without the other half of the pair.
        for (String key : List.of(BROKER_URL_KEY, "QWEN_MANAGED_RUNTIME_BROKER_TOKEN")) {
            if ("".equals(values.get(key))) {
                throw new IllegalStateException("Hosted Harness credentials file " + file + " sets " + key
                        + " to an empty value, which the Hosted Harness refuses; set it or remove the line");
            }
        }
        // Optional: a text-only deployment has no Broker to share a token with.
        String brokerToken = values.get("QWEN_MANAGED_RUNTIME_BROKER_TOKEN");
        boolean sharesBrokerToken = StringUtils.isNotBlank(brokerToken);
        // The Harness takes the URL and token together or not at all.
        if (sharesBrokerToken != StringUtils.isNotBlank(values.get(BROKER_URL_KEY))) {
            throw new IllegalStateException("Set QWEN_MANAGED_RUNTIME_BROKER_URL and"
                    + " QWEN_MANAGED_RUNTIME_BROKER_TOKEN together in harness.credentials-file, or neither");
        }
        if (sharesBrokerToken && StringUtils.isNotBlank(runtimeBroker.getToken())) {
            throw new IllegalStateException("Configure the Runtime Broker token either in"
                    + " harness.credentials-file or directly, not both");
        }
        harness.setToken(token);
        harness.setCapabilityDigest(digest);
        if (sharesBrokerToken) {
            runtimeBroker.setToken(brokerToken);
        }
        harnessBrokerUrl = values.getOrDefault(BROKER_URL_KEY, "");
        harnessCredentialsApplied = true;
    }

    /** Whether startup validation has bound the credentials from the Harness credentials file. */
    public boolean harnessCredentialsApplied() {
        return harnessCredentialsApplied;
    }

    /** The Broker URL the Harness credentials file gives the Harness, or empty; read with the credentials. */
    public String harnessBrokerUrl() {
        return harnessBrokerUrl;
    }

    // systemd and a shell `source` both read this file for the Harness, so
    // accept only lines both read the way this parser does and refuse the
    // rest, instead of silently taking a different value.
    private static Map<String, String> readHarnessEnvironmentFile(String file) {
        String[] lines;
        try {
            lines = Files.readString(Path.of(file), StandardCharsets.UTF_8).split("\n", -1);
        } catch (IOException | RuntimeException error) {
            throw new IllegalStateException("Hosted Harness credentials file " + file + " cannot be read ("
                    + error.getClass().getSimpleName() + ")");
        }
        Map<String, String> values = new LinkedHashMap<>();
        for (int index = 0; index < lines.length; index++) {
            // A shell keeps a carriage return in the value.
            if (lines[index].indexOf('\r') >= 0) {
                throw unsupportedCredentialLine(file, index, "a carriage return");
            }
            String line = lines[index].strip();
            if (line.endsWith("\\")) {
                throw unsupportedCredentialLine(file, index, "a line continuation");
            }
            // systemd skips a `;` comment, but a shell refuses it and stops
            // reading the file there, wherever it falls.
            if (line.startsWith(";")) {
                throw unsupportedCredentialLine(file, index, "a comment starting with `;` instead of `#`");
            }
            int separator = line.indexOf('=');
            if (line.startsWith("#") || separator < 0) {
                continue;
            }
            String key = line.substring(0, separator).strip();
            String value = line.substring(separator + 1);
            // systemd ignores `export KEY=value`, which a shell assigns, and a
            // shell runs `NAME KEY=value` as a command.
            if (key.chars().anyMatch(Character::isWhitespace)) {
                throw unsupportedCredentialLine(file, index, "a key that is not a bare variable name");
            }
            boolean strict = STRICT_HARNESS_KEYS.contains(key);
            // A shell runs `KEY = value` or `KEY= value` as a command instead.
            if (strict && (key.length() != separator || !value.equals(value.stripLeading()))) {
                throw unsupportedCredentialLine(file, index, "whitespace around `=` in " + key);
            }
            value = value.strip();
            char quote = value.isEmpty() ? 0 : value.charAt(0);
            if (quote == '"' && value.indexOf('\\') >= 0) {
                throw unsupportedCredentialLine(file, index, "an escape inside double quotes");
            }
            if (quote == '"' || quote == '\'') {
                int close = value.indexOf(quote, 1);
                if (close < 0) {
                    throw unsupportedCredentialLine(file, index, "an unterminated quote");
                }
                if (close != value.length() - 1) {
                    throw unsupportedCredentialLine(file, index, "text after a closing quote");
                }
                value = value.substring(1, close);
            }
            // Both readers take these characters literally anywhere in a
            // value; a shell gives others, such as `;`, `&` or `~`, meaning.
            boolean url = URL_HARNESS_KEYS.contains(key);
            if (strict && !(url ? PLAIN_URL : PLAIN_CREDENTIAL).matcher(value).matches()) {
                throw unsupportedCredentialLine(file, index, "a character other than letters, digits"
                        + (url ? ", `[`, `]`" : "") + " and `" + CREDENTIAL_PUNCTUATION + "` in " + key);
            }
            values.put(key, value);
        }
        return values;
    }

    // Names the line, never its content: the line may hold a credential.
    private static IllegalStateException unsupportedCredentialLine(String file, int index, String construct) {
        return new IllegalStateException("Hosted Harness credentials file " + file + " line " + (index + 1)
                + " uses " + construct + "; write KEY=value without continuations, escapes, expansions"
                + " or trailing text");
    }

    private static String credential(Map<String, String> values, String key, String file) {
        String value = values.get(key);
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException("Hosted Harness credentials file " + file + " does not set " + key);
        }
        return value;
    }

    // On a single host the Harness reaches the store routes on this
    // server's loopback listener, and the store scope is the Runtime
    // Broker's workspace identity, so neither needs its own setting.
    private void applySessionStoreDefaults() {
        if (!sessionStore.isEnabled()) {
            return;
        }
        if (StringUtils.isBlank(sessionStore.getBaseUrl()) && environment != null) {
            sessionStore.setBaseUrl(localStoreBaseUrl());
        }
        if (StringUtils.isNotBlank(sessionStore.getWorkspaceId())) {
            return;
        }
        String provisioner = runtimeBroker.getProvisioner();
        if (StringUtils.isNotBlank(runtimeBroker.getWorkspaceId())) {
            sessionStore.setWorkspaceId(runtimeBroker.getWorkspaceId());
        } else if (StringUtils.isNotBlank(runtimeBroker.getWorkspaceCwd())
                && RuntimeProviderKinds.LOCAL_PROCESS.equals(provisioner)) {
            sessionStore.setWorkspaceId(EmbeddedRuntimeBroker.workspaceId(runtimeBroker));
        }
    }

    // The Harness reaches the relay MCP endpoint on this server's internal
    // listener, so the relay URL derives from it the way the store URL does.
    // Enabling the feature with no derivable URL fails the boot rather than
    // answering 503 on every registration with no diagnostic.
    private void applyClientFilesDefaults() {
        if (!clientFiles.isEnabled()) {
            return;
        }
        // Range-check the numeric settings at boot: a zero queue-depth would
        // otherwise refuse every admission and silently disable the feature,
        // and a non-positive TTL or payload bound breaks the relay's lifecycle.
        if (clientFiles.getQueueDepth() < 1) {
            throw new IllegalStateException("client-files.queue-depth must be at least 1");
        }
        if (clientFiles.getMaxPayloadBytes() < 1
                || clientFiles.getMaxPayloadBytes() > ManagedAgentSettings.ClientFiles.MAX_PAYLOAD_BYTES) {
            throw new IllegalStateException("client-files.max-payload-bytes must be between 1 and "
                    + ManagedAgentSettings.ClientFiles.MAX_PAYLOAD_BYTES);
        }
        if (clientFiles.getRequestTtl() == null || clientFiles.getRequestTtl().isNegative()
                || clientFiles.getRequestTtl().isZero()) {
            throw new IllegalStateException("client-files.request-ttl must be positive");
        }
        if (clientFiles.getBindingTtl() == null || clientFiles.getBindingTtl().isNegative()
                || clientFiles.getBindingTtl().isZero()) {
            throw new IllegalStateException("client-files.binding-ttl must be positive");
        }
        if (StringUtils.isBlank(clientFiles.getRelayUrl()) && environment != null) {
            clientFiles.setRelayUrl(localStoreBaseUrl());
        }
        if (StringUtils.isBlank(clientFiles.getRelayUrl())) {
            throw new IllegalStateException("client-files.enabled requires client-files.relay-url"
                    + " (or an internal listener to derive it from)");
        }
    }

    private String localStoreBaseUrl() {
        boolean internal = internalServer.getPort() > 0;
        int port = internal ? internalServer.getPort()
                : environment.getProperty("server.port", Integer.class, 8080);
        String address = internal ? internalServer.getAddress()
                : environment.getProperty("server.address", "");
        // A TLS listener refuses plaintext; its URL must name a host the
        // certificate covers.
        boolean tls = internal
                ? internalServer.isTlsEnabled()
                : Ssl.isEnabled(Binder.get(environment).bind("server.ssl", Ssl.class).orElse(null));
        if (port <= 0 || tls) {
            return "";
        }
        return switch (address) {
            case "", "0.0.0.0", "::", "127.0.0.1" -> "http://127.0.0.1:" + port;
            case "::1" -> "http://[::1]:" + port;
            default -> "";
        };
    }

    @PostConstruct
    void validateWorkspaceFiles() {
        applySessionStoreDefaults();
        applyClientFilesDefaults();
        applyHarnessCredentialsFile();
        boolean actionParkingEnabled = actionParking.isEnabled()
                || (environment != null
                        && environment.getProperty(
                                "qwen.managed-agent.action-parking.enabled", Boolean.class, false));
        if (actionParkingEnabled
                && (environment == null
                        || !environment.getProperty(
                                "qwen.managed-agent.wake-dispatch.enabled", Boolean.class, false))) {
            throw new IllegalStateException(
                    "qwen.managed-agent.action-parking.enabled requires qwen.managed-agent.wake-dispatch.enabled");
        }
        // The sweep runs first, so a bare milliseconds-style override
        // warns with the unit hint before the range check below fails the
        // boot, and the refusal message itself names the convention.
        warnOnSecondScaleOverrides();
        warnOnRetiredRetentionToggle();
        actionParking.validate();
        if (runtimeBroker.getSsh().isEnabled() && (!harness.isWorkspaceFilesEnabled()
                || runtimeBroker.getSsh().getNodes().isEmpty())) {
            throw new IllegalStateException("SSH Runtime requires Workspace files and configured nodes");
        }
        runtimeBroker.getRetention().validate();
        runtimeBroker.getMcpParking().validate();
        extensions.validate();
        telemetry.validate();
        sessionImport.validate();
        if (sessionImport.isEnabled() && !sessionStore.isEnabled()) {
            throw new IllegalStateException(
                    "qwen.managed-agent.session-import.enabled requires qwen.managed-agent.session-store.enabled");
        }
        Duration deltaDelay = events.getDeltaMaterializeDelay();
        if (deltaDelay == null || deltaDelay.isNegative()) {
            throw new IllegalStateException(
                    "qwen.managed-agent.events.delta-materialize-delay must be zero or positive");
        }
        long timeout = harness.getApprovalTimeout().toMillis();
        if (timeout < 1000 || timeout > 86400000) {
            throw new IllegalStateException("Hosted approval timeout must be between 1s and 24h;"
                    + " a suffix-less number binds as seconds, so write 300s rather than 300000");
        }
        String mode = harness.getApprovalMode();
        boolean sshFiles = RuntimeProviderKinds.SSH_PROCESS
                .equals(runtimeBroker.getProvisioner())
                && !runtimeBroker.getSsh().getNodes().isEmpty()
                && "session".equals(runtimeBroker.getIsolationClass())
                && "session".equals(runtimeBroker.getBoundSessionIsolationClass());
        if (harness.isWorkspaceShellEnabled()
                && (!harness.isWorkspaceFilesEnabled()
                        || mode == null
                        || !Set.of("default", "auto-edit").contains(mode.toLowerCase(Locale.ROOT)))) {
            throw new IllegalStateException("Hosted Workspace Shell requires Workspace files"
                    + " and default or auto-edit approval mode");
        }
        // External foreground Shell (#15512 slice C) is its own switch on top
        // of external files: it never enables the local Shell surface. The
        // deployment default must stay asking; a Session owner may select
        // classifier auto or Full Access afterwards only when the Harness
        // advertises external-shell-approval-selection/1.
        if (harness.isExternalWorkspaceShellEnabled()
                && (!isExternalWorkspaceFilesConfigured()
                        || !toolPublication.isEnabled()
                        || mode == null
                        || !Set.of("default", "auto-edit").contains(mode.toLowerCase(Locale.ROOT)))) {
            throw new IllegalStateException("External Workspace Shell requires configured"
                    + " external-workspace files, tool publication, and default or auto-edit"
                    + " approval mode");
        }
        if (harness.isWorkspaceFilesEnabled()
                && (!harness.isEnabled()
                        || !sessionStore.isEnabled()
                        || !runtimeBroker.isEnabled()
                        || !sshFiles && !isExternalWorkspaceFilesConfigured()
                        && (!RuntimeProviderKinds.LOCAL_PROCESS.equals(runtimeBroker.getProvisioner())
                        || !WorkspaceExecutionProfile.admitsIsolationClass(runtimeBroker.getIsolationClass())
                        || (runtimeBroker.getWorkspaceMounts().isEmpty()
                                && runtimeBroker.getWorkspaceCreationRoot().isBlank()
                                && !runtimeBroker.isVerifiedWorkspaceRecoveryEnabled()
                                && runtimeBroker.getSsh().getNodes().isEmpty()))
                        || mode == null
                        || !Set.of("yolo", "default", "auto-edit")
                                .contains(
                                        mode.toLowerCase(Locale.ROOT)))) {
            throw new IllegalStateException(
                    "Hosted Workspace files require"
                            + " a supported Harness, Session Store and Session-isolated"
                            + " local-process Broker with Workspace mounts or an SSH-only Broker");
        }
        int localWarmPoolSize = runtimeBroker.getLocalWarmPoolSize();
        if (localWarmPoolSize < 0
                || localWarmPoolSize > ManagedAgentSettings.RuntimeBroker.MAX_LOCAL_WARM_POOL_SIZE) {
            throw new IllegalStateException("Runtime Broker local-warm-pool-size must be between 0 and "
                    + ManagedAgentSettings.RuntimeBroker.MAX_LOCAL_WARM_POOL_SIZE);
        }
        String boundSessionIsolation = runtimeBroker.getBoundSessionIsolationClass();
        if (!"session".equals(boundSessionIsolation) && !"workspace".equals(boundSessionIsolation)) {
            throw new IllegalStateException("Bound-Session isolation must be session or workspace");
        }
        if ("workspace".equals(boundSessionIsolation)
                && !ExternalRuntimeKinds.isWorkspace(runtimeBroker.getProvisioner())
                && (!RuntimeProviderKinds.LOCAL_PROCESS.equals(runtimeBroker.getProvisioner())
                        || !runtimeBroker.isDurableLocalProcess()
                        || runtimeBroker.isChildWorkspacesEnabled())) {
            throw new IllegalStateException("Workspace-isolated bound Sessions require a"
                    + " durable local-process or external-workspace Broker and cannot"
                    + " combine with child Workspaces");
        }
        if ((!runtimeBroker.getWorkspaceCreationRoot().isBlank() || runtimeBroker.isLocalDirectoryImportEnabled())
                && (!harness.isWorkspaceFilesEnabled()
                        || !runtimeBroker.isDurableLocalProcess()
                        || !runtimeBroker.isVerifiedWorkspaceRecoveryEnabled())) {
            throw new IllegalStateException("Workspace creation requires Workspace files, durable"
                    + " local-process execution and verified Workspace recovery");
        }
        if (runtimeBroker.isLocalGithubAuthEnabled()
                && (!runtimeBroker.isEnabled()
                        || !"local-process".equals(runtimeBroker.getProvisioner())
                        || runtimeBroker.getSsh().isEnabled())) {
            throw new IllegalStateException(
                    "Local GitHub auth fallback requires an enabled local-process Runtime Broker without SSH provisioners");
        }
        // A definition Session publishes its instructions through the
        // Session Store at Harness create, so the Harness implies the
        // Store even when Workspace files are off (D8c-2).
        if (harness.isEnabled() && !sessionStore.isEnabled()) {
            throw new IllegalStateException(
                    "Hosted Harness requires the Managed Session Store");
        }
        if (automation.isEnabled()) {
            // A non-positive value fails at tick time, nearly silently:
            // 0 slots per tick stops every scheduled fire behind one
            // warn line, and 0 concurrency refuses every allow slot.
            if (automation.getMaxSlotsPerTick() < 1) {
                throw new IllegalStateException(
                        "Automation max-slots-per-tick must be a positive count.");
            }
            if (automation.getConcurrency() < 1) {
                throw new IllegalStateException(
                        "Automation concurrency must be a positive count.");
            }
            if (automation.getScannerThreads() < 1) {
                throw new IllegalStateException(
                        "Automation scanner-threads must be a positive count.");
            }
            if (automation.getScannerQueueCapacity() < 1) {
                throw new IllegalStateException(
                        "Automation scanner-queue-capacity must be a positive count.");
            }
            if (automation.getScannerPagesPerScan() < 1) {
                throw new IllegalStateException(
                        "Automation scanner-pages-per-scan must be a positive count.");
            }
            if (!(automation.getScanDelay().toMillis() > 0)
                    || !(automation.getLease().toMillis() > 0)
                    || !(automation.getLateTolerance().toMillis() > 0)
                    || !(automation.getLookback().toMillis() > 0)) {
                throw new IllegalStateException(
                        "Automation scan-delay, lease, late-tolerance and lookback must be positive durations.");
            }
            if (automation.isShardingEnabled()
                    && automation.getLease().toMillis() <= automation.getScanDelay().toMillis()) {
                throw new IllegalStateException("Automation sharding requires lease to exceed scan-delay.");
            }
        }
        if (sessionStore.isEnabled()) {
            if (wakeRecovery.getThreads() < 1) {
                throw new IllegalStateException("Wake-recovery threads must be a positive count.");
            }
            if (wakeRecovery.getQueueCapacity() < 1) {
                throw new IllegalStateException("Wake-recovery queue-capacity must be a positive count.");
            }
            if (wakeRecovery.getPageSize() < 1) {
                throw new IllegalStateException("Wake-recovery page-size must be a positive count.");
            }
            if (wakeRecovery.getPagesPerScan() < 1) {
                throw new IllegalStateException("Wake-recovery pages-per-scan must be a positive count.");
            }
            long claimRetryMillis = wakeRecovery.getClaimRetryDelay() == null
                    ? 0L : wakeRecovery.getClaimRetryDelay().toMillis();
            if (claimRetryMillis <= 0L) {
                throw new IllegalStateException("Wake-recovery claim-retry-delay must be a positive duration.");
            }
            if (claimRetryMillis > ManagedAgentSettings.WakeRecovery.MAX_CLAIM_RETRY_DELAY_MILLIS) {
                throw new IllegalStateException("Wake-recovery claim-retry-delay must not exceed 30s.");
            }
        }
        // Snapshot children (#13753 I3) are read-only child Workspaces: they
        // need the capability itself. Their switch is separate so it can be
        // turned on once every replica runs a relay that knows the mode.
        if (runtimeBroker.isChildSnapshotsEnabled() && !runtimeBroker.isChildWorkspacesEnabled()) {
            throw new IllegalStateException("Child snapshots require child Workspaces");
        }
        // The child Workspace capability (#13753 I1) runs Git in this
        // control plane against an administrator mount, so it needs the
        // local-process Broker that mounts the storage here.
        if (runtimeBroker.isChildWorkspacesEnabled()) {
            // A merge runs once the child Session is closed (#13753 I2), and
            // only a durable local-process Broker can close one.
            if (!runtimeBroker.isEnabled()
                    || !RuntimeProviderKinds.LOCAL_PROCESS.equals(runtimeBroker.getProvisioner())
                    || !"session".equals(runtimeBroker.getIsolationClass())
                    || !runtimeBroker.isDurableLocalProcess()
                    || (runtimeBroker.getWorkspaceMounts().isEmpty()
                                && runtimeBroker.getWorkspaceCreationRoot().isBlank())) {
                throw new IllegalStateException("Child Workspaces require a Session-isolated"
                        + " durable local-process Broker with Workspace mounts");
            }
            // A suffix-less number binds as milliseconds: refuse it here,
            // naming the key, rather than time out every Git command.
            Duration gitTimeout = runtimeBroker.getChildWorkspaceGitTimeout();
            if (gitTimeout == null || gitTimeout.compareTo(Duration.ofSeconds(1)) < 0
                    || gitTimeout.compareTo(Duration.ofHours(1)) > 0) {
                throw new IllegalStateException("child-workspace-git-timeout must be between 1s and 1h");
            }
            if (!childWorkspacesSupportedOn(System.getProperty("os.name", ""))) {
                throw new IllegalStateException("Child Workspaces are not supported on Windows");
            }
            // The steps name the files Git reports: a JVM whose file names
            // are not UTF-8 (a C or POSIX locale) cannot spell most of them.
            if (!utf8FileNames(System.getProperty("sun.jnu.encoding", ""))) {
                throw new IllegalStateException("Child Workspaces need UTF-8 file names; run the server"
                        + " under a UTF-8 locale (sun.jnu.encoding is "
                        + System.getProperty("sun.jnu.encoding") + ")");
            }
        }
    }

    @Override
    public boolean isSessionComponentTimingsEnabled() {
        return telemetry.isSessionComponentTimingsEnabled();
    }

    /** Static Workspace profile eligibility. Provider transport is validated at assembly or preflight. */
    public boolean isExternalWorkspaceFilesConfigured() {
        if (!runtimeBroker.isExternalWorkspaceEnabled()
                || !harness.isWorkspaceFilesEnabled() || !harness.isEnabled()
                || !sessionStore.isEnabled()) {
            return false;
        }
        try {
            new RuntimeProviderRegistry()
                    .require(RuntimeProviderKinds.EXTERNAL_WORKSPACE)
                    .validateProfile(this);
            return harness.getApprovalMode() != null
                    && Set.of("yolo", "default", "auto-edit").contains(harness.getApprovalMode().toLowerCase(Locale.ROOT));
        } catch (IllegalStateException | IllegalArgumentException invalid) {
            return false;
        }
    }

    /**
     * Static configuration eligibility for the external foreground-Shell
     * profile (#15512 slice C): its own switch, external files already
     * eligible, durable tool publication, and an approval mode that can
     * actually ask. Never a readiness or worker-proof verdict.
     */
    public boolean isExternalWorkspaceShellConfigured() {
        if (!harness.isExternalWorkspaceShellEnabled()
                || !toolPublication.isEnabled()
                || !isExternalWorkspaceFilesConfigured()) {
            return false;
        }
        return harness.getApprovalMode() != null
                && Set.of("default", "auto-edit")
                        .contains(harness.getApprovalMode().toLowerCase(Locale.ROOT));
    }

    public void validateRuntimeProvider() {
        validateRuntimeProvider(RuntimeProviderDependencies.NONE);
    }

    public void validateRuntimeProvider(RuntimeProviderDependencies dependencies) {
        if (runtimeBroker.isEnabled()) {
            new RuntimeProviderRegistry()
                    .validateSelected(this, dependencies);
        }
    }

    static boolean utf8FileNames(String encoding) {
        return "UTF-8".equalsIgnoreCase(encoding) || "UTF8".equalsIgnoreCase(encoding);
    }

    /** Child Workspaces run their Git steps on POSIX hosts only. */
    static boolean childWorkspacesSupportedOn(String osName) {
        return !osName.toLowerCase(Locale.ROOT).startsWith("windows");
    }

    // A suffix-less override bound milliseconds before the @DurationUnit
    // sweep and now binds seconds, and the written shape is the signal:
    // with an Environment (every Spring boot) the sweep reads each
    // seconds-convention field's raw property text, warns when it is a
    // bare integer and stays quiet on a suffixed value. With no
    // Environment (a plain `new`) the magnitude bands are the fallback:
    // a bound value at 1000x its field default or more is that flip's
    // signature, the mirror band catches the other direction — a bare
    // value meant in a larger unit binds at least 10x below the default
    // (zero is unambiguous and never trips) — and a required field ships
    // no default to compare against, so it warns from one hour up
    // instead. Warn, never refuse: a deliberate value must still boot.
    private void warnOnSecondScaleOverrides() {
        warnOnSecondScaleOverrides("qwen.managed-agent.", this,
                new ManagedAgentProperties(), environment);
    }

    private void warnOnRetiredRetentionToggle() {
        if (environment == null) {
            return;
        }
        for (String key : List.of(
                "qwen.managed-agent.runtime-broker.retention.enabled",
                "QWEN_MANAGED_AGENT_RUNTIME_RETENTION_ENABLED")) {
            String value = environment.getProperty(key);
            if (value != null && !value.isBlank()) {
                LOG.warn("{}={} is no longer supported and has no effect; Runtime retention now"
                        + " follows qwen.managed-agent.runtime-broker.enabled. Adjust"
                        + " qwen.managed-agent.runtime-broker.retention.max-age to control how long"
                        + " terminal Runtime records are kept.", key, value.trim());
            }
        }
    }

    private static void warnOnSecondScaleOverrides(String prefix,
            Object bound, Object initial, Environment environment) {
        for (Field field : bound.getClass().getDeclaredFields()) {
            if (Modifier.isStatic(field.getModifiers())) {
                continue;
            }
            // Only Duration fields can carry the flipped unit, and only
            // the nested groups can hold one; both expose getXxx getters
            // (the boolean isXxx getters belong to fields skipped here).
            boolean duration = field.getType() == Duration.class;
            boolean group = field.getType().getEnclosingClass()
                    == ManagedAgentProperties.class;
            if (!duration && !group) {
                continue;
            }
            Object value;
            Object basis;
            try {
                Method getter = bound.getClass().getMethod("get"
                        + Character.toUpperCase(field.getName().charAt(0))
                        + field.getName().substring(1));
                value = getter.invoke(bound);
                basis = getter.invoke(initial);
            } catch (NoSuchMethodException | IllegalAccessException
                    | InvocationTargetException error) {
                throw new IllegalStateException(error);
            }
            String property = prefix + field.getName()
                    .replaceAll("([A-Z])", "-$1")
                    .toLowerCase(Locale.ROOT);
            if (duration) {
                DurationUnit unit = field.getAnnotation(DurationUnit.class);
                Duration basisDefault = basis instanceof Duration basisDuration
                        ? basisDuration : null;
                if (unit != null && unit.value() == ChronoUnit.SECONDS
                        && value instanceof Duration boundValue) {
                    String written = environment == null ? null
                            : environment.getProperty(property);
                    if (written != null) {
                        // A bare integer is the stale milliseconds-style
                        // override; a suffixed value never flips units.
                        String text = written.trim();
                        if (text.matches("-?\\d+")) {
                            LOG.warn("{}={} binds as {} (seconds); before"
                                    + " the @DurationUnit sweep the same"
                                    + " suffix-less value bound as"
                                    + " milliseconds ({}). Write an"
                                    + " explicit suffix (for example"
                                    + " 1800000ms or 30m) to confirm"
                                    + " the intent.",
                                    property, text, boundValue,
                                    Duration.ofMillis(Long.parseLong(text)));
                        }
                    } else if (environment == null && basisDefault != null
                            && boundValue.compareTo(
                                    basisDefault.multipliedBy(1000)) >= 0) {
                        LOG.warn("{} resolved to {}, at least 1000x its"
                                + " default ({}) — the signature of a stale"
                                + " milliseconds-style override: a"
                                + " suffix-less number now binds as"
                                + " seconds. Write an explicit suffix"
                                + " (for example 1800000ms) to confirm"
                                + " the intent.",
                                property, boundValue, basisDefault);
                    } else if (environment == null && basisDefault != null
                            && !boundValue.isZero()
                            && !boundValue.isNegative()
                            && boundValue.compareTo(
                                    basisDefault.dividedBy(10)) <= 0) {
                        LOG.warn("{} resolved to {}, at least 10x below its"
                                + " default ({}) — a suffix-less number"
                                + " now binds as seconds, so a value meant"
                                + " in a larger unit shrinks this far."
                                + " Write an explicit suffix (for example"
                                + " 30m) to confirm the intent.",
                                property, boundValue, basisDefault);
                    } else if (environment == null && basisDefault == null
                            && boundValue.compareTo(Duration.ofHours(1))
                                    >= 0) {
                        LOG.warn("{} resolved to {} — this required setting"
                                + " ships no default to compare against: a"
                                + " suffix-less number now binds as"
                                + " seconds, and this scale is the"
                                + " signature of a stale milliseconds-style"
                                + " override. Write an explicit suffix"
                                + " (for example 1800000ms) to confirm"
                                + " the intent.",
                                property, boundValue);
                    }
                }
            } else if (value != null) {
                warnOnSecondScaleOverrides(property + ".", value, basis,
                        environment);
            }
        }
    }

    @Getter
    @Setter
    public static class Harness
            implements ManagedAgentSettings.Harness {
        private boolean enabled;
        private boolean workspaceFilesEnabled;
        private boolean workspaceShellEnabled;
        private boolean externalWorkspaceShellEnabled;
        private boolean externalWorkspacePackageChildAgentsEnabled;
        private boolean workspaceChildAgentsEnabled = true;
        private boolean crossWorkspaceDelegationEnabled;
        private boolean sameWorkspaceWorktreeDelegationEnabled;
        private String token = "";
        private String capabilityDigest = "";
        private String credentialsFile = "";
        private String approvalMode = "yolo";
        // Unit-less operator overrides must bind in the annotated unit; an
        // un-annotated Duration silently binds milliseconds.
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration approvalTimeout = Duration.ofMinutes(10);

        @DurationUnit(ChronoUnit.SECONDS)
        private Duration connectTimeout = Duration.ofSeconds(5);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration requestTimeout = Duration.ofSeconds(30);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration loadTimeout = Duration.ofSeconds(120);
        /**
         * Turn-level deadline passed to the Harness at prompt admission. An
         * admitted Turn outliving it is settled by the Harness as a
         * classified deadline failure, so a stalled model stream cannot pin
         * a Session forever.
         */
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration turnDeadline = Duration.ofMinutes(30);
        /**
         * Maximum time an accepted Turn waits for a Hosted Harness poller to
         * claim its Session before failing closed.
         */
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration claimDeadline = Duration.ofSeconds(120);
    }

    @Getter
    @Setter
    public static class SessionStore
            implements ManagedAgentSettings
                    .SessionStore {
        private boolean enabled;
        private String baseUrl = "";
        private String workspaceId = "";
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration writerLeaseDuration = Duration.ofSeconds(60);
        private String bindingKey = "";
        private boolean allowInsecureHttp;
    }

    @Getter
    @Setter
    public static class ClientFiles
            implements ManagedAgentSettings
                    .ClientFiles {
        private boolean enabled;
        private int queueDepth = 32;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration requestTtl = Duration.ofSeconds(25);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration bindingTtl = Duration.ofHours(8);
        // A literal (not 60 * 1024) so the configuration-metadata processor
        // carries the default into the generated reference page.
        private int maxPayloadBytes = 61440;
        private String relayUrl = "";
    }

    @Getter
    @Setter
    public static class SessionImport
            implements ManagedAgentSettings.SessionImport {
        private boolean enabled;
        private long maxImportBytes = 1073741824L;
        private long singlePutMaxBytes = 67108864L;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration uploadTtl = Duration.ofHours(1);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration presignTtl = Duration.ofMinutes(15);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration sourcePresignTtl = Duration.ofMinutes(5);
        private int partSizeBytes = 16777216;
        private int hotJournalMaxBytes = 16777216;
        private int hotJournalMaxTurns = 200;
        private int maxRecords = 500000;
        private int maxLineBytes = 16777216;
        private int maxConcurrentPerTenant = 2;
        private int maxAttempts = 3;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration leaseDuration = Duration.ofSeconds(60);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration retryDelay = Duration.ofSeconds(5);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration stagingGcInterval = Duration.ofMinutes(5);
        private String ossKeyPrefix = "session-imports/";

        void validate() {
            if (!enabled) {
                return;
            }
            if (maxImportBytes < 1L || maxImportBytes > MAX_IMPORT_BYTES_CAP) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.max-import-bytes must be between 1 and "
                                + MAX_IMPORT_BYTES_CAP);
            }
            if (singlePutMaxBytes < 1L || singlePutMaxBytes > maxImportBytes) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.single-put-max-bytes must be between 1 and max-import-bytes");
            }
            if (partSizeBytes < 1024 || partSizeBytes > 67108864) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.part-size-bytes must be between 1024 and 67108864");
            }
            if ((maxImportBytes + partSizeBytes - 1L) / partSizeBytes > 10_000L) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import part count for max-import-bytes exceeds 10000");
            }
            if (uploadTtl == null || uploadTtl.isZero() || uploadTtl.isNegative()) {
                throw new IllegalStateException("qwen.managed-agent.session-import.upload-ttl must be positive");
            }
            if (presignTtl == null || presignTtl.isZero() || presignTtl.isNegative()) {
                throw new IllegalStateException("qwen.managed-agent.session-import.presign-ttl must be positive");
            }
            if (sourcePresignTtl == null || sourcePresignTtl.isZero() || sourcePresignTtl.isNegative()) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.source-presign-ttl must be positive");
            }
            if (hotJournalMaxBytes < 1 || hotJournalMaxBytes > MAX_HOT_JOURNAL_BYTES_CAP) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.hot-journal-max-bytes must be between 1 and "
                                + MAX_HOT_JOURNAL_BYTES_CAP);
            }
            if (hotJournalMaxTurns < 1 || hotJournalMaxTurns > MAX_HOT_JOURNAL_TURNS_CAP) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.hot-journal-max-turns must be between 1 and "
                                + MAX_HOT_JOURNAL_TURNS_CAP);
            }
            if (maxRecords < 1 || maxRecords > MAX_RECORDS_CAP) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.max-records must be between 1 and " + MAX_RECORDS_CAP);
            }
            if (maxLineBytes < 1 || maxLineBytes > MAX_LINE_BYTES_CAP) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.max-line-bytes must be between 1 and "
                                + MAX_LINE_BYTES_CAP);
            }
            if (maxConcurrentPerTenant < 1 || maxConcurrentPerTenant > 100) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.max-concurrent-per-tenant must be between 1 and 100");
            }
            if (maxAttempts < 1 || maxAttempts > 20) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.max-attempts must be between 1 and 20");
            }
            if (leaseDuration == null || leaseDuration.toMillis() < 1000L
                    || leaseDuration.compareTo(Duration.ofMinutes(15)) > 0) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.lease-duration must be between 1s and 15m");
            }
            if (retryDelay == null || retryDelay.isNegative()
                    || retryDelay.compareTo(Duration.ofMinutes(15)) > 0) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.retry-delay must be between 0s and 15m");
            }
            if (stagingGcInterval == null || stagingGcInterval.toMillis() < 1000L
                    || stagingGcInterval.compareTo(Duration.ofHours(24)) > 0) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.staging-gc-interval must be between 1s and 24h");
            }
            if (StringUtils.isBlank(ossKeyPrefix) || ossKeyPrefix.contains("..")) {
                throw new IllegalStateException(
                        "qwen.managed-agent.session-import.oss-key-prefix must be a non-blank safe prefix");
            }
        }
    }

    @Getter
    @Setter
    public static class Security {
        private String profile;
    }

    private String resolveSecurityProfile() {
        String profile = security.getProfile();
        String requested = environment == null ? null
                : environment.getProperty("QWEN_MANAGED_AGENT_SECURITY_PROFILE");
        if (profile == null) {
            profile = requested;
        }
        if (profile != null && requested != null && !requested.equals(profile)) {
            throw new IllegalStateException("Conflicting Managed security profiles.");
        }
        return profile;
    }

    private static void rejectSharedSecurityProfile(String profile) {
        if ("enterprise".equals(profile) || "untrusted-saas".equals(profile)) {
            throw new IllegalStateException("Shared Managed security profiles are not supported.");
        }
    }

    void rejectSharedSecurityProfile() {
        String profile = resolveSecurityProfile();
        rejectSharedSecurityProfile(profile);
        if (profile != null && !"trusted-local".equals(profile)) {
            throw new IllegalStateException("Unknown Managed security profile.");
        }
    }

    void validateSecurityProfile(boolean publicLoopback, String mode) {
        String profile = resolveSecurityProfile();
        if (profile == null) {
            return;
        }
        rejectSharedSecurityProfile(profile);
        switch (profile) {
            case "trusted-local" -> {
                if (!(environment instanceof ConfigurableEnvironment env) || !env.matchesProfiles("managed-local")
                        || !"v1".equals(env.getSystemEnvironment().get("QWEN_MANAGED_LOCAL_LOOPBACK_ADMISSION"))
                        || environment.containsProperty("management.server.port")
                        || !publicLoopback || internalServer.getPort() != 0
                        || !"signed".equals(mode) || auth.isAllowInsecureBind()
                        || StringUtils.isNotBlank(trustedActorHeader)) {
                    throw new IllegalStateException("trusted-local requires launcher loopback admission,"
                            + " managed-local, signed authentication and no additional listeners or overrides.");
                }
            }
            default -> throw new IllegalStateException("Unknown Managed security profile.");
        }
    }

    @Getter
    @Setter
    public static class Auth {
        private String mode = "auto";
        private String signingKey = "";
        // MILLIS, deliberately against the sweep's SECONDS: a stale
        // milliseconds-style override (300000) must keep binding the
        // documented 5m — under SECONDS it would silently widen the
        // signature-replay window to ~83h and still pass BrokerSecurity's
        // 1s floor.
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration allowedDrift = Duration.ofMinutes(5);
        private boolean allowInsecureBind;
        private long maxSignedBodyBytes = 10 * 1024 * 1024;
    }

    @Getter
    @Setter
    public static class InternalServer {
        private int port;
        private String address = "127.0.0.1";
        private final InternalSsl ssl = new InternalSsl();

        // A blank value comes from an unset template variable; both the
        // startup guard and the connector must read it as the default.
        public String getAddress() {
            return StringUtils.isBlank(address) ? "127.0.0.1"
                    : address;
        }

        public boolean isTlsEnabled() {
            return StringUtils.isNotBlank(ssl.getBundle());
        }

        @Getter
        @Setter
        public static class InternalSsl {
            private String bundle = "";
            private String clientAuth = "none";
        }
    }

    @Getter
    @Setter
    public static class ToolPublication
            implements ManagedAgentSettings
                    .ToolPublication {
        private boolean enabled;
        private String ossEndpoint = "";
        private String ossRegion = "";
        private String ossBucket = "";
        private String serviceBaseUrl = "";
        private Long executionBytes;
        private Long sessionBytes;
        private Long tenantBytes;
        private Long activeCaptures;
        private Integer entryConcurrency;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration operationTimeout;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration claimTimeout;
        private Long verificationBytesPerSecond;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration maxVerificationTimeout;
        private boolean gcEnabled;
        private int verificationConcurrency = 2;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration deletionGrace = Duration.ofHours(24);
    }

    @Getter
    @Setter
    public static class SessionResources
            implements ManagedAgentSettings
                    .SessionResources {
        private boolean enabled;
        private String ossKeyPrefix = "session-resources/";
        private boolean packJobEnabled;
        private boolean deletionEnabled;
        private long packTargetBytes = 16L * 1024 * 1024;
        private int packMaxTransactions = 4096;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration deletionGrace = Duration.ofHours(72);
    }

    @Getter
    @Setter
    public static class SessionResourceGc {
        private boolean enabled;
        private boolean workerEnabled = true;
        private String endpoints = "";
        private String topic = "";
        private String consumerGroup = "";
    }

    @Getter
    @Setter
    public static class ObjectStorage {
        private boolean enabled;
    }

    @Getter
    @Setter
    public static class ManagedExtensions
            implements ManagedAgentSettings
                    .ManagedExtensions {
        private boolean enabled;
        private String mode = "linux-cgroup";
        private String cacheDirectory = "";
        private String cgroupRoot = "";
    }

    @Getter
    @Setter
    public static class Extensions
            implements ManagedAgentSettings.Extensions {
        private boolean enabled;
        private boolean selfServiceEnabled;
        private boolean runtimeSkillImportEnabled;
        private boolean skillAllowedToolsEnabled;
        private String artifactDirectory = "";
        private List<String> allowedActors = List.of();
        private List<String> skillGrantAllowedActors = List.of();
        private List<String> skillGrantAllowedSources = List.of();
        private List<String> skillGrantAllowedRules = List.of();
        private List<String> skillGrantDeniedRules = List.of();
        private boolean mcpTrustEnabled;
        private List<String> mcpTrustAllowedActors = List.of();
        private List<String> mcpTrustAllowedSources = List.of();
        private List<String> mcpTrustAllowedServers = List.of();
        private boolean subagentApprovalModeEnabled;
        private List<String> subagentApprovalModeAllowedActors = List.of();
        private List<String> subagentApprovalModeAllowedSources = List.of();
        private String subagentApprovalModeMax = "default";
        private String platformPackagesFile = "";

        public void setAllowedActors(List<String> value) { allowedActors = List.copyOf(value); }

        public void setSkillGrantAllowedActors(List<String> value) { skillGrantAllowedActors = List.copyOf(value); }

        public void setSkillGrantAllowedSources(List<String> value) { skillGrantAllowedSources = List.copyOf(value); }

        public void setSkillGrantAllowedRules(List<String> value) { skillGrantAllowedRules = List.copyOf(value); }

        public void setSkillGrantDeniedRules(List<String> value) { skillGrantDeniedRules = List.copyOf(value); }

        public void setMcpTrustAllowedActors(List<String> value) { mcpTrustAllowedActors = List.copyOf(value); }

        public void setMcpTrustAllowedSources(List<String> value) { mcpTrustAllowedSources = List.copyOf(value); }

        public void setMcpTrustAllowedServers(List<String> value) { mcpTrustAllowedServers = List.copyOf(value); }
        public void setSubagentApprovalModeAllowedActors(List<String> value) {
            subagentApprovalModeAllowedActors = List.copyOf(value);
        }

        public void setSubagentApprovalModeAllowedSources(List<String> value) {
            subagentApprovalModeAllowedSources = List.copyOf(value);
        }

        public void validate() {
            var rules = new SdkHarnessRules();
            for (String rule : skillGrantAllowedRules) {
                if (!"*".equals(rule) && !rules.validPermissionRule(rule)) {
                    throw new IllegalStateException(
                            "Invalid qwen.managed-agent.extensions.skill-grant-allowed-rules entry: " + rule);
                }
            }
            for (String rule : skillGrantDeniedRules) {
                if (!rules.validPermissionRule(rule)) {
                    throw new IllegalStateException(
                            "Invalid qwen.managed-agent.extensions.skill-grant-denied-rules entry: " + rule);
                }
            }
            if (subagentApprovalModeMax == null
                    || !Set.of("default", "auto-edit", "yolo").contains(subagentApprovalModeMax)) {
                throw new IllegalStateException(
                        "Invalid qwen.managed-agent.extensions.subagent-approval-mode-max: "
                                + subagentApprovalModeMax);
            }
            if (!platformPackagesFile.isBlank() && !enabled) {
                throw new IllegalStateException("qwen.managed-agent.extensions.platform-packages-file"
                        + " requires qwen.managed-agent.extensions.enabled");
            }
        }
    }

    @Getter
    @Setter
    public static class Artifacts
            implements ManagedAgentSettings.Artifacts {
        private boolean enabled;
        private boolean publishOriginal;
        private boolean publishPreview;
        private int maxConcurrentReads = 4;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration readTimeout = Duration.ofMinutes(2);
        /** How often a download re-verifies content access; PT0S checks on every chunk. */
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration readRevalidationInterval = Duration.ofSeconds(5);
    }

    @Getter
    @Setter
    public static class Deliverables
            implements ManagedAgentSettings.Deliverables {
        private long maxContentBytes = 32L * 1024 * 1024;
        private String ossKeyPrefix = "managed-deliverables/";
        private int maxConcurrentReads = 4;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration readTimeout = Duration.ofMinutes(2);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration readRevalidationInterval = Duration.ofSeconds(5);
    }

    @Getter
    @Setter
    public static class Dispatch
            implements ManagedAgentSettings.Dispatch {
        // No typed scan-delay field. The deployed default comes from
        // application.yml (`dispatch.scan-delay: '1s'`); the same
        // "${...scan-delay:1s}" fallback is repeated by four @Scheduled
        // methods — ActionResponseCoordinator.recover,
        // HarnessCoordinator.recoverExpiredTurns,
        // SessionLifecycleCoordinator.recoverOperations and
        // HostedCleanupRetryCoordinator.retryOwedCleanup — and @Scheduled
        // reads a bare number as milliseconds, not seconds.
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration leaseDuration = Duration.ofSeconds(60);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration leaseRenewInterval = Duration.ofSeconds(20);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration retryInitialDelay = Duration.ofSeconds(1);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration retryMaxDelay = Duration.ofMinutes(1);
        private int maxPreAdmissionRetries = 5;
        private int maxPostAdmissionRetries = 10;
        private int maxOperationRetries = 10;
    }

    @Getter
    @Setter
    public static class Events
            implements ManagedAgentSettings.Events {
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration pollInterval = Duration.ofSeconds(5);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration heartbeatInterval = Duration.ofSeconds(15);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration streamTimeout = Duration.ofMinutes(30);
        /**
         * How often a stream re-verifies the subscriber's read grant; PT0S
         * checks before every event.
         */
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration readGrantRecheckInterval = Duration.ofSeconds(5);
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration materializeInterval = Duration.ofMillis(100);
        /**
         * How long the background materializer waits before folding continuing
         * text or reasoning deltas of an already-open assistant content part;
         * 0s disables pacing.
         */
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration deltaMaterializeDelay = Duration.ofSeconds(2);
        private int batchMaxEvents = 64;
        private int batchMaxBytes = 65536;
        /**
         * Whether the scheduled pass raises each Session's replay floor as
         * far as its Snapshot proves safe. Disabled by default; events are
         * never deleted here either way.
         */
        private boolean replayFloorEnabled;
    }

    @Getter
    @Setter
    public static class RuntimeBroker
            implements ManagedAgentSettings
                    .RuntimeBroker {
        // A class of its own, which the configuration metadata, and so the
        // configuration reference, leaves out unless marked nested.
        @NestedConfigurationProperty
        private final SshRuntimeSettings ssh = new SshRuntimeSettings();

        private boolean enabled;
        private final Retention retention = new Retention();
        private final McpParking mcpParking = new McpParking();
        private String token = "";
        private Map<String, String> providerOptions = Map.of();
        private String provisioner = RuntimeProviderKinds.LOCAL_PROCESS;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration v3ResultWindow = Duration.ofMinutes(30);
        private String workspaceId = "";
        private String workspaceGeneration = "1";
        private String workspaceCwd = "";
        private List<WorkspaceMount> workspaceMounts = List.of();
        private String workspaceCreationRoot = "";
        private boolean localDirectoryImportEnabled;
        private boolean localGithubAuthEnabled;
        private String isolationClass = "session";
        private String boundSessionIsolationClass = "session";
        private boolean toolMeasurements;
        private boolean webTerminal;
        private boolean externalWorkspaceCompanionEnabled;
        private boolean externalWebTerminal;
        private boolean externalOwnerRecoveryEnabled;
        private boolean externalUserShell;
        private String stateDirectory = "";
        private boolean durableLocalProcess = true;
        private int localWarmPoolSize;
        private boolean physicalWorkerPoolEnabled;
        private boolean trustedLocalRebootRecovery = true;
        private boolean operatorRecoveryEnabled;
        private boolean verifiedWorkspaceRecoveryEnabled;
        private String credentialKeyId = "";
        private String credentialKey = "";
        private Map<String, String> previousCredentialKeys =
                new LinkedHashMap<>();
        private String nodeExecutable = "";
        private String workerEntry = "";
        private String staticEndpoint = "";
        private String staticToken = "";
        private String externalProviderUrl = "";
        private String externalProviderToken = "";
        private String externalProviderId = "external";
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration externalRequestTimeout = Duration.ofSeconds(30);
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration externalStartupTimeout = Duration.ofMinutes(2);
        private String staticRuntimeInstanceId = "standalone-runtime";
        private String staticLeaseId = "standalone-lease";
        private long staticEpoch = 1;
        private Map<String, String> environment = new LinkedHashMap<>();
        private boolean childWorkspacesEnabled;
        private boolean sessionWorktreesEnabled;
        /**
         * Whether hosted Sessions may launch read-only snapshot children
         * (#13753 I3). A relay from before snapshots would create one as a
         * shared writer, so this is turned on only after every control-plane
         * replica runs this version.
         */
        private boolean childSnapshotsEnabled;
        private String childWorkspaceGit = "git";
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration childWorkspaceGitTimeout = Duration.ofMinutes(2);

        @Getter
        @Setter
        public static class Retention
                implements ManagedAgentSettings
                        .RuntimeBroker.Retention {
            @DurationUnit(ChronoUnit.DAYS)
            private Duration maxAge = Duration.ofDays(30);
            private int batchSize = 100;
            @DurationUnit(ChronoUnit.MILLIS)
            private Duration scanDelay = Duration.ofMinutes(1);

            void validate() {
                if (maxAge == null || maxAge.isZero() || maxAge.isNegative()
                        || maxAge.compareTo(Duration.ofMillis(1)) < 0
                        || scanDelay == null || scanDelay.isZero() || scanDelay.isNegative()
                        || scanDelay.toMillis() < 1 || batchSize < 1 || batchSize > 1000) {
                    throw new IllegalStateException("Runtime Broker retention requires positive max-age and scan-delay"
                            + " (at least 1ms), and batch-size between 1 and 1000");
                }
            }
        }

        /** Keeps idle Sessions' MCP connections across suspension until this idle period ends. */
        @Getter
        @Setter
        public static class McpParking
                implements ManagedAgentSettings
                        .RuntimeBroker.McpParking {
            private boolean enabled;
            @DurationUnit(ChronoUnit.MILLIS)
            private Duration idleDuration = Duration.ofMinutes(30);
            private int batchSize = 100;
            @DurationUnit(ChronoUnit.MILLIS)
            private Duration scanDelay = Duration.ofMinutes(1);

            void validate() {
                if (idleDuration == null || idleDuration.toMillis() < 1
                        || scanDelay == null || scanDelay.toMillis() < 1 || batchSize < 1 || batchSize > 1000) {
                    throw new IllegalStateException("Runtime Broker MCP parking requires positive idle-duration and"
                            + " scan-delay (at least 1ms), and batch-size between 1 and 1000");
                }
            }
        }

        public record WorkspaceMount(String tenantId, String storageId, String root)
                implements ManagedAgentSettings
                        .RuntimeBroker.WorkspaceMount {}
    }

    /** H6b/H6c: the automation scanner, its lease and the slot window. */
    @Getter
    @Setter
    public static class Automation
            implements ManagedAgentSettings.Automation {
        private boolean enabled = true;
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration scanDelay = Duration.ofSeconds(10);
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration lease = Duration.ofSeconds(60);
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration lateTolerance = Duration.ofMinutes(5);
        @DurationUnit(ChronoUnit.MILLIS)
        private Duration lookback = Duration.ofHours(24);
        private int maxSlotsPerTick = 1000;
        private int concurrency = 4;
        private int scannerThreads = 4;
        private int scannerQueueCapacity = 100;
        private int scannerPagesPerScan = 1;
        private boolean shardingEnabled;
    }

    /** H5b/H5c: the trusted channel adapter surface and its claim lease. */
    @Getter
    @Setter
    public static class Channels
            implements ManagedAgentSettings.Channels {
        // No typed scan-delay field. The deployed default comes from
        // application.yml (`channels.scan-delay: '30s'`); the same
        // "${...channels.scan-delay:30s}" fallback drives
        // ManagedChannelService.reconcile, and @Scheduled reads a bare
        // number as milliseconds, not seconds.
        private boolean enabled;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration claimLease = Duration.ofMinutes(10);
    }

    /** Wake-recovery worker pool, page drain, and durable claim-retry settings. */
    @Getter
    @Setter
    public static class WakeRecovery
            implements ManagedAgentSettings.WakeRecovery {
        // No typed scan-delay field: @Scheduled on WakeRecovery.scan reads
        // "${qwen.managed-agent.wake-recovery.scan-delay:2s}" with a bare
        // number interpreted as milliseconds.
        private int threads = 4;
        private int queueCapacity = 64;
        private int pageSize = 16;
        private int pagesPerScan = 4;
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration claimRetryDelay = Duration.ofSeconds(30);
    }

    /**
     * Broker-backed EventTransport (design 2026-10-04-managed-agent-event-transport): the
     * authoritative journal wire (phase MQ2b), and the public-event wire and the wake and
     * materialization consumers (phase MQ2c). Default off, so a flag-off deployment creates no
     * transport, producer or consumer bean and stays byte-identical. The topic must be a LITE
     * topic, and the capability-probe, wake-bootstrap and owner groups must be pre-created as LITE
     * groups bound to it — see EventTransportConfiguration for the deployment prerequisites.
     */
    @Getter
    @Setter
    public static class EventTransport
            implements ManagedAgentSettings
                    .EventTransport {
        private boolean enabled;
        // The RocketMQ proxy gRPC endpoint (e.g. "host:8081").
        private String endpoints = "";
        // The parent topic the per-Session LiteTopics (journal and public
        // envelopes alike) and the wake bootstrap LiteTopic live under.
        private String topic = "";
        // Optional RocketMQ 5.x namespace (for example, an Aliyun RocketMQ instance namespace).
        private String namespace = "";
        // Whether the RocketMQ gRPC client uses TLS (matches rocketmq-client-java default).
        private boolean sslEnabled = true;
        // Optional RocketMQ ACL credentials; both must be set together or left blank.
        private String accessKey = "";
        private String secretKey = "";
        // The group the startup capability probe subscribes in; pre-created
        // as a LITE group bound to the topic like the lane groups.
        private String capabilityProbeGroup =
                "qwen-managed-journal-capability-probe";
        // Base LiteTopic name for the shared wake-bootstrap lane. Session ids
        // are UUIDs, so neither this base nor <base>-<shard> collides with a
        // Session's LiteTopic.
        private String wakeBootstrapLiteTopic = "qwen-wake-bootstrap";
        // Number of LiteTopic shards for the shared wake-bootstrap lane (#14251).
        // 1 uses wakeBootstrapLiteTopic directly; N > 1 uses <base>-0 .. <base>-(N-1).
        private int wakeBootstrapShards = 16;
        // Shared by every node; each shard is dispatched to one member at a time.
        private String wakeBootstrapGroup = "qwen-managed-wake-bootstrap";
        // Shared by every node; each subscribes it to the Sessions it holds.
        private String ownerGroup = "qwen-managed-session-owner";
        // How often the owner subscriptions follow this node's held Sessions.
        // Unit-less operator overrides must bind in the annotated unit.
        @DurationUnit(ChronoUnit.SECONDS)
        private Duration ownerReconcileInterval = Duration.ofSeconds(1);
        // Bounded in-memory producer retry buffer capacity during broker outages (#14250).
        // 0 disables buffering and drops failed sends immediately.
        private int producerRetryBufferCapacity = 1024;
    }

    /** Built-in optional OpenTelemetry tracing and OTLP metrics configuration. */
    @Getter
    @Setter
    public static class Telemetry {
        private boolean enabled;
        private boolean metricsExportEnabled;
        private boolean sessionComponentTimingsEnabled;
        private String traceUrlTemplate = "";
        private String serviceName = "qwen-managed-agent-server";
        private String otlpEndpoint = "http://127.0.0.1:4318";
        private String otlpProtocol = "http/protobuf";
        private String otlpTracesEndpoint = "";
        private String otlpMetricsEndpoint = "";
        private Map<String, String> otlpHeaders = new LinkedHashMap<>();
        private double samplingRatio = 1.0;
        private boolean inboundForceSampled = true;
        private Map<String, String> resourceAttributes = new LinkedHashMap<>();

        public String normalizedProtocol() {
            String raw = otlpProtocol == null ? "" : otlpProtocol.trim().toLowerCase(Locale.ROOT);
            if ("http".equals(raw) || "http/protobuf".equals(raw) || raw.isEmpty()) {
                return "http/protobuf";
            }
            if ("grpc".equals(raw)) {
                return "grpc";
            }
            throw new IllegalStateException(
                    "Invalid qwen.managed-agent.telemetry.otlp-protocol: " + otlpProtocol
                            + " (expected http/protobuf, http, or grpc)");
        }

        public void validate() {
            validateTraceUrlTemplate(traceUrlTemplate);
            if (!enabled && !metricsExportEnabled) {
                return;
            }
            String protocol = normalizedProtocol();
            if (enabled) {
                if (!Double.isFinite(samplingRatio) || samplingRatio < 0.0 || samplingRatio > 1.0) {
                    throw new IllegalStateException(
                            "qwen.managed-agent.telemetry.sampling-ratio must be between 0.0 and 1.0");
                }
                validateEndpoint("qwen.managed-agent.telemetry.otlp-traces-endpoint", otlpTracesEndpoint);
            }
            validateEndpoint("qwen.managed-agent.telemetry.otlp-endpoint", otlpEndpoint);
            if (metricsExportEnabled) {
                validateEndpoint("qwen.managed-agent.telemetry.otlp-metrics-endpoint", otlpMetricsEndpoint);
                if (StringUtils.isBlank(otlpMetricsEndpoint)
                        && StringUtils.isNotBlank(otlpEndpoint)
                        && "grpc".equals(protocol)) {
                    throw new IllegalStateException(
                            "qwen.managed-agent.telemetry.otlp-metrics-endpoint is required when"
                                    + " metrics-export-enabled is true and otlp-protocol is grpc"
                                    + " (Micrometer OTLP metrics export uses HTTP/protobuf)");
                }
            }
        }

        private static void validateEndpoint(String name, String value) {
            if (StringUtils.isBlank(value)) {
                return;
            }
            java.net.URI parsed;
            try {
                parsed = java.net.URI.create(value.trim());
            } catch (IllegalArgumentException error) {
                throw new IllegalStateException(name + " must be a valid HTTP(S) URI", error);
            }
            String scheme = parsed.getScheme();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)
                    || StringUtils.isBlank(parsed.getHost())) {
                throw new IllegalStateException(name + " must use http or https with a host");
            }
        }

        public static void validateTraceUrlTemplate(String value) {
            if (StringUtils.isBlank(value)) {
                return;
            }
            String trimmed = value.trim();
            if (trimmed.length() > 1024) {
                throw new IllegalStateException(
                        "qwen.managed-agent.telemetry.trace-url-template must be at most 1024 characters");
            }
            for (int i = 0; i < trimmed.length(); i++) {
                char c = trimmed.charAt(i);
                if (Character.isISOControl(c) || Character.isWhitespace(c)
                        || c == '<' || c == '>' || c == '"' || c == '\'' || c == '\\') {
                    throw new IllegalStateException(
                            "qwen.managed-agent.telemetry.trace-url-template contains invalid characters");
                }
            }
            if (!trimmed.contains("{traceId}")) {
                throw new IllegalStateException(
                        "qwen.managed-agent.telemetry.trace-url-template must include the {traceId} placeholder");
            }
            String withoutPlaceholder = trimmed.replace("{traceId}", "");
            if (withoutPlaceholder.indexOf('{') >= 0 || withoutPlaceholder.indexOf('}') >= 0) {
                throw new IllegalStateException(
                        "qwen.managed-agent.telemetry.trace-url-template only supports the {traceId} placeholder");
            }
            if (!trimmed.regionMatches(true, 0, "http://", 0, 7)
                    && !trimmed.regionMatches(true, 0, "https://", 0, 8)) {
                throw new IllegalStateException(
                        "qwen.managed-agent.telemetry.trace-url-template must use http:// or https://");
            }
            String sample = trimmed.replace("{traceId}", "0123456789abcdef0123456789abcdef");
            java.net.URI parsed;
            try {
                parsed = java.net.URI.create(sample);
            } catch (IllegalArgumentException error) {
                throw new IllegalStateException(
                        "qwen.managed-agent.telemetry.trace-url-template must be a valid HTTP(S) URI template", error);
            }
            String scheme = parsed.getScheme();
            if ((!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))
                    || StringUtils.isBlank(parsed.getHost())
                    || parsed.getUserInfo() != null) {
                throw new IllegalStateException(
                        "qwen.managed-agent.telemetry.trace-url-template must use http or https with a host");
            }
        }

        public static String renderTraceUrl(String template, String traceId) {
            if (StringUtils.isBlank(template) || !isValidTraceId(traceId)) {
                return null;
            }
            try {
                validateTraceUrlTemplate(template);
            } catch (IllegalStateException invalid) {
                return null;
            }
            return template.trim().replace("{traceId}", traceId);
        }

        public static boolean isValidTraceId(String traceId) {
            if (traceId == null || traceId.length() != 32) {
                return false;
            }
            boolean allZero = true;
            for (int i = 0; i < 32; i++) {
                char c = traceId.charAt(i);
                boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
                if (!hex) {
                    return false;
                }
                if (c != '0') {
                    allZero = false;
                }
            }
            return !allZero;
        }
    }
}
