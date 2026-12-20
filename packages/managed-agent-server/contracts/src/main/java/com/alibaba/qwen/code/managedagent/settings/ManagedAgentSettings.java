package com.alibaba.qwen.code.managedagent.settings;

import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;

public interface ManagedAgentSettings {
    public default boolean isSessionComponentTimingsEnabled() {
        return false;
    }

    public Harness getHarness();
    public boolean admitsPublicChildAgents();
    public boolean isExternalWorkspaceFilesConfigured();
    /** Full execution on a registered external Worker; never inferred from files alone. */
    public default boolean isExternalWorkspaceExecutionConfigured() {
        return "external-workspace".equals(getRuntimeBroker().getProvisioner())
                && getRuntimeBroker().isEnabled() && getHarness().isEnabled() && getSessionStore().isEnabled()
                && getHarness().isWorkspaceFilesEnabled() && getHarness().isWorkspaceShellEnabled()
                && getManagedExtensions().isEnabled()
                && "developer-process-group".equals(getManagedExtensions().getMode())
                && isAbsolutePath(getManagedExtensions().getCacheDirectory())
                && getExtensions().isEnabled() && getToolPublication().isEnabled()
                && "session".equals(getRuntimeBroker().getIsolationClass())
                && ("session".equals(getRuntimeBroker().getBoundSessionIsolationClass())
                        || "workspace".equals(getRuntimeBroker().getBoundSessionIsolationClass()));
    }

    public default boolean admitsExternalPackageChildAgents() {
        return getHarness().isExternalWorkspacePackageChildAgentsEnabled()
                && getHarness().isWorkspaceChildAgentsEnabled()
                && isExternalWorkspaceExecutionConfigured();
    }

    private static boolean isAbsolutePath(String directory) {
        try {
            return directory != null && Path.of(directory).isAbsolute();
        } catch (InvalidPathException invalid) {
            return false;
        }
    }

    /** Static eligibility for the separately configured external foreground-Shell profile. */
    public default boolean isExternalWorkspaceShellConfigured() {
        return false;
    }

    public Automation getAutomation();
    public Channels getChannels();
    public EventTransport getEventTransport();

    default Diagnostics getDiagnostics() {
        return () -> true;
    }

    public interface Diagnostics {
        boolean isExposeTraceId();
    }
    public SessionStore getSessionStore();
    public ClientFiles getClientFiles();
    public default PersonalWorker getPersonalWorker() {
        return PersonalWorker.DISABLED;
    }
    public ToolPublication getToolPublication();
    /** Null means session-resource OSS externalization and journal compaction are disabled. */
    public default SessionResources getSessionResources() { return null; }
    public Artifacts getArtifacts();
    /** Null means default deliverable settings apply. */
    public default Deliverables getDeliverables() { return null; }
    public ManagedExtensions getManagedExtensions();
    public Extensions getExtensions();
    public Dispatch getDispatch();
    public Events getEvents();
    public RuntimeBroker getRuntimeBroker();
    public String getAgentRevision();
    /** The account the server runs as; blank means the launching account. */
    public default String getServiceUser() { return ""; }
    public List<String> getDefinitionToolProfiles();
    public List<String> getDefinitionModels();
    public List<? extends ModelOption> getModelCatalog();
    public default List<String> getModelConfigBaseUrls() { return List.of(); }
    public default boolean isMemoryEnabled() { return false; }
    public default boolean isSideQueriesEnabled() { return false; }
    public interface ModelOption {
        public String getModelId();
        public String getLabel();
    }
    public interface Harness {
        public Duration getApprovalTimeout();
        public boolean isEnabled();
        public boolean isWorkspaceFilesEnabled();
        public boolean isWorkspaceChildAgentsEnabled();
        public default boolean isExternalWorkspacePackageChildAgentsEnabled() { return false; }
        public boolean isWorkspaceShellEnabled();
        /**
         * Explicit switch for the external foreground-Shell profile. The full
         * external extension execution profile uses {@link #isWorkspaceShellEnabled()}.
         */
        public default boolean isExternalWorkspaceShellEnabled() {
            return false;
        }
        public String getToken();
        public String getCapabilityDigest();
        public String getCredentialsFile();
        public String getApprovalMode();
        public Duration getLoadTimeout();
        public Duration getConnectTimeout();
        public Duration getRequestTimeout();
        public Duration getHeartbeatInterval();
        public Duration getTurnDeadline();
        public default Duration getClaimDeadline() {
            return Duration.ofSeconds(120);
        }
    }
    public interface SessionStore {
        public boolean isEnabled();
        public String getBaseUrl();
        public String getWorkspaceId();
        public Duration getWriterLeaseDuration();
        public String getBindingKey();
        public boolean isAllowInsecureHttp();
    }
    public interface ClientFiles {
        public boolean isEnabled();
        public int getQueueDepth();
        public Duration getRequestTtl();
        public Duration getBindingTtl();
        public int getMaxPayloadBytes();
        public String getRelayUrl();
    }
    public interface PersonalWorker {
        PersonalWorker DISABLED = new PersonalWorker() {
            @Override
            public boolean isEnabled() {
                return false;
            }
        };

        public boolean isEnabled();
        public default int getMaxNodesPerActor() {
            return 16;
        }
        public default int getMaxNodesPerTenant() {
            return 0;
        }
        public default Duration getPairingTtl() {
            return Duration.ofMinutes(10);
        }
        public default Duration getEnrollmentTokenTtl() {
            return Duration.ofMinutes(15);
        }
        public default Duration getPollHoldTimeout() {
            return Duration.ofSeconds(25);
        }
        public default Duration getOfflineGracePeriod() {
            return Duration.ofSeconds(45);
        }
        public default int getMaxQueueDepthPerNode() {
            return 64;
        }
        public default Duration getRequestTtl() {
            return Duration.ofSeconds(120);
        }
        public default int getMaxPayloadBytes() {
            return 1_048_576;
        }
        public default int getMinProtocolVersion() {
            return 1;
        }
        public default String getMinClientVersion() {
            return "";
        }
        public default boolean isAllowAnonymousDevicePairing() {
            return true;
        }
    }
    public interface ToolPublication {
        public int getVerificationConcurrency();
        public boolean isGcEnabled();
        public Duration getDeletionGrace();
        public boolean isEnabled();
        public String getOssEndpoint();
        public String getOssRegion();
        public String getOssBucket();
        public String getServiceBaseUrl();
        public Long getExecutionBytes();
        public Long getSessionBytes();
        public Long getTenantBytes();
        public Long getActiveCaptures();
        public Integer getEntryConcurrency();
        public Duration getOperationTimeout();
        public Duration getClaimTimeout();
        public Long getVerificationBytesPerSecond();
        public Duration getMaxVerificationTimeout();
    }
    public interface SessionResources {
        public boolean isEnabled();
        public String getOssKeyPrefix();
        public boolean isPackJobEnabled();
        public boolean isDeletionEnabled();
        public long getPackTargetBytes();
        public int getPackMaxTransactions();
        public Duration getDeletionGrace();
    }
    public interface ManagedExtensions {
        public boolean isEnabled();
        public String getMode();
        public String getCacheDirectory();
        public String getCgroupRoot();
    }
    public interface Extensions {
        public boolean isEnabled();
        public default boolean isSelfServiceEnabled() { return false; }
        public default boolean isRuntimeSkillImportEnabled() { return false; }
        public default boolean isSkillAllowedToolsEnabled() { return false; }
        public default List<String> getSkillGrantAllowedActors() { return List.of(); }
        public default List<String> getSkillGrantAllowedSources() { return List.of(); }
        public default List<String> getSkillGrantAllowedRules() { return List.of(); }
        public default List<String> getSkillGrantDeniedRules() { return List.of(); }
        public default boolean isMcpTrustEnabled() { return false; }
        public default List<String> getMcpTrustAllowedActors() { return List.of(); }
        public default List<String> getMcpTrustAllowedSources() { return List.of(); }
        public default List<String> getMcpTrustAllowedServers() { return List.of(); }
        public default boolean isSubagentApprovalModeEnabled() { return false; }
        public default List<String> getSubagentApprovalModeAllowedActors() { return List.of(); }
        public default List<String> getSubagentApprovalModeAllowedSources() { return List.of(); }
        public default String getSubagentApprovalModeMax() { return "default"; }
        public String getArtifactDirectory();
        public List<String> getAllowedActors();
    }
    public interface Artifacts {
        public boolean isEnabled();
        public boolean isPublishOriginal();
        public boolean isPublishPreview();
        public int getMaxConcurrentReads();
        public Duration getReadTimeout();
        public Duration getReadRevalidationInterval();
    }
    public interface Deliverables {
        public long getMaxContentBytes();
        public String getOssKeyPrefix();
        public int getMaxConcurrentReads();
        public Duration getReadTimeout();
        public Duration getReadRevalidationInterval();
    }
    public interface Dispatch {
        public Duration getLeaseDuration();
        public Duration getLeaseRenewInterval();
        public Duration getRetryInitialDelay();
        public Duration getRetryMaxDelay();
        public int getMaxPreAdmissionRetries();
        public int getMaxPostAdmissionRetries();
        public int getMaxOperationRetries();
    }
    public interface Events {
        public Duration getPollInterval();
        public Duration getReadGrantRecheckInterval();
        public Duration getHeartbeatInterval();
        public Duration getStreamTimeout();
        public Duration getBatchInterval();
        public Duration getMaterializeInterval();
        public Duration getDeltaMaterializeDelay();
        public int getBatchMaxEvents();
        public int getBatchMaxBytes();
        public boolean isReplayFloorEnabled();
    }
    public interface RuntimeBroker {
        public SshSettings getSsh();
        public Retention getRetention();
        public McpParking getMcpParking();
        public interface McpParking {
            public boolean isEnabled();
            public Duration getIdleDuration();
            public int getBatchSize();
            public Duration getScanDelay();
        }
        public interface Retention {
            public Duration getMaxAge();
            public int getBatchSize();
            public Duration getScanDelay();
        }
        public boolean isEnabled();
        public Duration getV3ResultWindow();
        public String getToken();
        public String getProvisioner();
        public Map<String, String> getProviderOptions();
        public default String privateRootfs() {
            return getProviderOptions().get("private-rootfs");
        }
        public String getWorkspaceId();
        public String getWorkspaceGeneration();
        public String getWorkspaceCwd();
        public String getIsolationClass();
        public String getBoundSessionIsolationClass();
        public default boolean isToolMeasurements() {
            return false;
        }

        /** Whether placed Workspaces gain the user-terminal surface. */
        public default boolean isWebTerminal() {
            return false;
        }

        /**
         * Whether external Shell workers ({@code hosted-workspace-external-shell/1}
         * and developer-capability {@code hosted-workspace-shell/1}) admit direct
         * user-initiated {@code !cmd} commands. Kept distinct from {@link #isWebTerminal()}
         * so external hosts opt in explicitly without exposing interactive WebSocket PTYs.
         */
        public default boolean isExternalUserShell() {
            return false;
        }

        public List<? extends WorkspaceMount> getWorkspaceMounts();
        public String getWorkspaceCreationRoot();
        public boolean isLocalDirectoryImportEnabled();
        public interface WorkspaceMount {
            public String tenantId();
            public String storageId();
            public String root();
        }
        public boolean isDurableLocalProcess();
        public static final int MAX_LOCAL_WARM_POOL_SIZE = 16;

        public default int getLocalWarmPoolSize() {
            return 0;
        }
        public boolean isTrustedLocalRebootRecovery();
        public boolean isOperatorRecoveryEnabled();
        public boolean isVerifiedWorkspaceRecoveryEnabled();
        public boolean isChildWorkspacesEnabled();
        public boolean isSessionWorktreesEnabled();
        public boolean isChildSnapshotsEnabled();
        public String getChildWorkspaceGit();
        public Duration getChildWorkspaceGitTimeout();
        public String getStateDirectory();
        public String getCredentialKeyId();
        public String getCredentialKey();
        public Map<String, String> getPreviousCredentialKeys();
        public String getNodeExecutable();
        public String getWorkerEntry();
        public String getStaticEndpoint();
        public String getStaticToken();
        public String getExternalProviderUrl();
        public String getExternalProviderToken();
        public String getExternalProviderId();
        public Duration getExternalRequestTimeout();
        public Duration getExternalStartupTimeout();
        public String getStaticRuntimeInstanceId();
        public String getStaticLeaseId();
        public long getStaticEpoch();
        public Map<String, String> getEnvironment();
    }
    public interface Automation {
        public boolean isEnabled();
        public Duration getScanDelay();
        public Duration getLease();
        public Duration getLateTolerance();
        public Duration getLookback();
        public int getMaxSlotsPerTick();
        public int getConcurrency();
        public int getScannerThreads();
    }
    public interface Channels {
        public boolean isEnabled();
        public Duration getClaimLease();
    }
    public interface EventTransport {
        public String getCapabilityProbeGroup();
        public String getWakeBootstrapLiteTopic();
        public int getWakeBootstrapShards();
        public String getWakeBootstrapGroup();
        public String getOwnerGroup();
        public Duration getOwnerReconcileInterval();
        public int getProducerRetryBufferCapacity();
        public boolean isEnabled();
        public String getEndpoints();
        public String getTopic();
        public String getNamespace();
        public boolean isSslEnabled();
        public String getAccessKey();
        public String getSecretKey();
    }
}
