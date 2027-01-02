package com.alibaba.qwen.code.managedagent.settings;

import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;

public interface ManagedAgentSettings {
    String LOCAL_OPERATOR_ACTOR_ID = "local-user";

    public default boolean isSessionComponentTimingsEnabled() {
        return false;
    }

    public default boolean defaultWorkspaceSessionsToPrivate() {
        return false;
    }

    public default String localOperatorActorId() {
        return LOCAL_OPERATOR_ACTOR_ID;
    }

    public Harness getHarness();
    public boolean admitsPublicChildAgents();
    public boolean isExternalWorkspaceFilesConfigured();
    /** Full execution on a registered external Worker; never inferred from files alone. */
    public default boolean isExternalWorkspaceExecutionConfigured() {
        return getRuntimeBroker().isExternalWorkspaceEnabled()
                && getHarness().isEnabled() && getSessionStore().isEnabled()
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

    default WakeRecovery getWakeRecovery() {
        return new WakeRecovery() {};
    }

    default Diagnostics getDiagnostics() {
        return () -> true;
    }

    public interface Diagnostics {
        boolean isExposeTraceId();

        default boolean isPhaseTimingsPersistenceEnabled() {
            return true;
        }
    }
    public SessionStore getSessionStore();
    public ClientFiles getClientFiles();
    public ToolPublication getToolPublication();
    /** Null means session-resource OSS externalization and journal compaction are disabled. */
    public default SessionResources getSessionResources() { return null; }
    /** Null means cloud-native JSONL Session import is disabled. */
    public default SessionImport getSessionImport() { return null; }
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
    /** The environment variable names a host may set for Shell children; empty turns the feature off. */
    public default List<String> getShellEnvironmentKeys() { return List.of(); }
    /** Whether a host may set additional instructions for a Session or one Turn. */
    public default boolean isHostInstructionsEnabled() { return false; }

    public default boolean isSkillDisablingEnabled() { return false; }
    public default boolean isMemoryEnabled() { return false; }
    public default boolean isSideQueriesEnabled() { return false; }
    public interface ModelOption {
        public String getModelId();
        public String getLabel();
        public default List<String> getReasoningEfforts() { return List.of(); }
        public default Long getContextWindowSize() { return null; }
    }
    public interface Harness {
        public Duration getApprovalTimeout();
        public boolean isEnabled();
        public boolean isWorkspaceFilesEnabled();
        public boolean isWorkspaceChildAgentsEnabled();
        public default boolean isExternalWorkspacePackageChildAgentsEnabled() { return false; }
        /** Lets a Session hand a task to a Session of another Workspace. */
        public default boolean isCrossWorkspaceDelegationEnabled() { return false; }
        public default boolean isSameWorkspaceWorktreeDelegationEnabled() { return false; }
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
        public Duration getTurnDeadline();
        public static final Duration DEFAULT_CLAIM_DEADLINE = Duration.ofSeconds(120);
        public default Duration getClaimDeadline() {
            return DEFAULT_CLAIM_DEADLINE;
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
        public static final int MAX_PAYLOAD_BYTES = 16_777_215;

        public boolean isEnabled();
        public int getQueueDepth();
        public Duration getRequestTtl();
        public Duration getBindingTtl();
        public int getMaxPayloadBytes();
        public String getRelayUrl();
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
    public interface SessionImport {
        public static final long MAX_IMPORT_BYTES_CAP = 1024L * 1024L * 1024L;
        public static final int MAX_HOT_JOURNAL_BYTES_CAP = 32 * 1024 * 1024;
        public static final int MAX_HOT_JOURNAL_TURNS_CAP = 2_000;
        public static final int MAX_RECORDS_CAP = 500_000;
        public static final int MAX_LINE_BYTES_CAP = 16 * 1024 * 1024;

        public boolean isEnabled();
        public long getMaxImportBytes();
        public long getSinglePutMaxBytes();
        public Duration getUploadTtl();
        public Duration getPresignTtl();
        public Duration getSourcePresignTtl();
        public int getPartSizeBytes();
        public int getHotJournalMaxBytes();
        public int getHotJournalMaxTurns();
        public int getMaxRecords();
        public int getMaxLineBytes();
        public int getMaxConcurrentPerTenant();
        public int getMaxAttempts();
        public Duration getLeaseDuration();
        public Duration getRetryDelay();
        public Duration getStagingGcInterval();
        public String getOssKeyPrefix();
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
        public default String getPlatformPackagesFile() { return ""; }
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

        /** Whether external-workspace is also mounted alongside a local/ssh primary backend. */
        public default boolean isExternalWorkspaceCompanionEnabled() {
            return false;
        }

        /** Whether external-workspace provisioning is active either as primary or as companion. */
        public default boolean isExternalWorkspaceEnabled() {
            return isEnabled() && ("external-workspace".equals(getProvisioner())
                    || isExternalWorkspaceCompanionEnabled());
        }

        /** Whether external-workspace shell bindings admit interactive WebSocket Web Terminal. */
        public default boolean isExternalWebTerminal() {
            return false;
        }

        /** Deployment gate for owner-confirmed external binding loss recovery (requires storage opt-in too). */
        public default boolean isExternalOwnerRecoveryEnabled() {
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
        public default boolean isLocalGithubAuthEnabled() {
            return false;
        }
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
        public default boolean isPhysicalWorkerPoolEnabled() {
            return false;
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
        public int getScannerQueueCapacity();
        public int getScannerPagesPerScan();
        public boolean isShardingEnabled();
    }
    public interface Channels {
        public boolean isEnabled();
        public Duration getClaimLease();
    }
    public interface WakeRecovery {
        long MAX_CLAIM_RETRY_DELAY_MILLIS = 30_000L;

        default int getThreads() {
            return 4;
        }
        default int getQueueCapacity() {
            return 64;
        }
        default int getPageSize() {
            return 16;
        }
        default int getPagesPerScan() {
            return 4;
        }
        default Duration getClaimRetryDelay() {
            return Duration.ofMillis(MAX_CLAIM_RETRY_DELAY_MILLIS);
        }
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
