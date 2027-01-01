package com.alibaba.qwen.code.daemon;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

/** Input for creating a Hosted Harness session with a caller-owned UUID. */
public final class CreateHarnessSession {
    private final String harnessSessionId;
    private final HostedHarnessPlacement harnessPlacement;
    private final String approvalMode;
    private final ManagedSessionStoreConnection managedSessionStore;
    private final String toolProfile;
    private final Long approvalTimeoutMs;
    private final Long captureBytes;
    private final Map<String, Object> agentDefinition;
    private final String modelConfigDigest;
    private final String memoryStoreId;
    private final Map<String, Object> sessionSkillsRef;
    private final Map<String, Object> workspaceInstructionsRef;
    private final Map<String, Object> userInstructionsRef;
    private final Map<String, Object> workspaceRulesRef;
    private final Map<String, Object> initialSelection;
    private final List<Map<String, Object>> mcpServers;
    private final Map<String, Object> hookCatalog;
    private final Map<String, Object> lineage;
    private final boolean suppressChildAgents;
    private final int publicChildAgentsVersion;
    private final boolean externalPackageChildren;
    private final Map<String, Object> publicChildModelRoute;
    private final Map<String, Object> publicChildExtensionAgent;
    private final boolean childWorkspaces;
    private final boolean foregroundOnly;
    private final boolean childSnapshots;
    private final boolean crossWorkspaceDelegation;
    private final boolean sameWorkspaceWorktreeDelegation;
    private final boolean askUserQuestionEnabled;

    private CreateHarnessSession(Builder builder) {
        this.harnessSessionId = HostedHarnessClient.requireUuid(
                builder.harnessSessionId, "harnessSessionId");
        this.approvalMode = builder.approvalMode;
        this.harnessPlacement = builder.harnessPlacement;
        this.managedSessionStore = builder.managedSessionStore;
        this.toolProfile = builder.toolProfile;
        this.approvalTimeoutMs = builder.approvalTimeoutMs;
        this.captureBytes = builder.captureBytes;
        this.agentDefinition = builder.agentDefinition;
        this.modelConfigDigest = builder.modelConfigDigest;
        this.memoryStoreId = builder.memoryStoreId;
        if (memoryStoreId != null && managedSessionStore == null) {
            throw new IllegalArgumentException("Personal memory requires a Managed Session Store");
        }
        if (modelConfigDigest != null && managedSessionStore == null) {
            throw new IllegalArgumentException("Session model configuration requires a Managed Session Store");
        }
        this.sessionSkillsRef = builder.sessionSkillsRef;
        this.workspaceInstructionsRef = builder.workspaceInstructionsRef;
        this.userInstructionsRef = builder.userInstructionsRef;
        this.workspaceRulesRef = builder.workspaceRulesRef;
        this.initialSelection = builder.initialSelection;
        this.mcpServers = builder.mcpServers;
        this.hookCatalog = builder.hookCatalog;
        this.lineage = builder.lineage;
        this.suppressChildAgents = builder.suppressChildAgents;
        this.publicChildAgentsVersion = builder.publicChildAgentsVersion;
        this.externalPackageChildren = builder.externalPackageChildren;
        this.publicChildModelRoute = builder.publicChildModelRoute;
        this.publicChildExtensionAgent = builder.publicChildExtensionAgent;
        this.childWorkspaces = builder.childWorkspaces;
        this.foregroundOnly = builder.foregroundOnly;
        this.childSnapshots = builder.childWorkspaces && builder.childSnapshots;
        this.crossWorkspaceDelegation = builder.crossWorkspaceDelegation;
        this.sameWorkspaceWorktreeDelegation = builder.sameWorkspaceWorktreeDelegation;
        this.askUserQuestionEnabled = builder.askUserQuestionEnabled;
    }

    public static Builder builder() {
        return new Builder();
    }

    String getHarnessSessionId() {
        return harnessSessionId;
    }

    Map<String, Object> toJson() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("sessionId", harnessSessionId);
        result.put("sessionScope", "thread");
        if (harnessPlacement != null) {
            result.put("harnessPlacement", harnessPlacement.toJson());
        }
        if (approvalMode != null) {
            result.put("approvalMode", approvalMode);
        }
        if (managedSessionStore != null) {
            result.put("managedSessionStore", managedSessionStore.toJson());
        }
        if (toolProfile != null) {
            result.put("toolProfile", toolProfile);
        }
        if (publicChildExtensionAgent != null) {
            result.put("publicChildExtensionAgent", publicChildExtensionAgent);
        }
        if (publicChildModelRoute != null) {
            result.put("publicChildModelRoute", publicChildModelRoute);
        }
        if (publicChildAgentsVersion != 0) {
            result.put("publicChildAgentsVersion", publicChildAgentsVersion);
        }
        if (externalPackageChildren) {
            result.put("externalPackageChildren", true);
        }
        if (suppressChildAgents) {
            result.put("suppressChildAgents", true);
        }
        if (approvalTimeoutMs != null) {
            result.put("approvalTimeoutMs", approvalTimeoutMs);
        }
        if (captureBytes != null) {
            result.put("captureBytes", captureBytes);
        }
        if (agentDefinition != null) {
            result.put("agentDefinition", agentDefinition);
        }
        if (modelConfigDigest != null) {
            result.put("modelConfigDigest", modelConfigDigest);
        }
        if (memoryStoreId != null) {
            result.put("memoryStoreId", memoryStoreId);
        }
        if (initialSelection != null) {
            result.put("initialSelection", initialSelection);
        }
        if (sessionSkillsRef != null) {
            result.put("sessionSkillsRef", sessionSkillsRef);
        }
        if (workspaceInstructionsRef != null) {
            result.put("workspaceInstructionsRef", workspaceInstructionsRef);
        }
        if (userInstructionsRef != null) {
            result.put("userInstructionsRef", userInstructionsRef);
        }
        if (workspaceRulesRef != null) {
            result.put("workspaceRulesRef", workspaceRulesRef);
        }
        if (mcpServers != null) {
            result.put("mcpServers", mcpServers);
        }
        if (hookCatalog != null) {
            result.put("hookCatalog", hookCatalog);
        }
        if (lineage != null) {
            result.put("lineage", lineage);
        }
        if (childWorkspaces) {
            result.put("childWorkspaces", true);
        }
        if (foregroundOnly) {
            result.put("foregroundOnly", true);
        }
        if (childSnapshots) {
            result.put("childSnapshots", true);
        }
        if (sameWorkspaceWorktreeDelegation) {
            result.put("sameWorkspaceWorktreeDelegation", true);
        }
        if (crossWorkspaceDelegation) {
            result.put("crossWorkspaceDelegation", true);
        }
        if (!askUserQuestionEnabled) {
            result.put("askUserQuestionEnabled", false);
        }
        return result;
    }

    public static final class Builder {
        private String harnessSessionId;
        private HostedHarnessPlacement harnessPlacement;
        private String approvalMode;
        private ManagedSessionStoreConnection managedSessionStore;
        private String toolProfile;
        private Long approvalTimeoutMs;
        private Long captureBytes;
        private Map<String, Object> agentDefinition;
        private String modelConfigDigest;
        private String memoryStoreId;
        private Map<String, Object> sessionSkillsRef;
        private Map<String, Object> workspaceInstructionsRef;
        private Map<String, Object> userInstructionsRef;
        private Map<String, Object> workspaceRulesRef;
        private Map<String, Object> initialSelection;
        private List<Map<String, Object>> mcpServers;
        private Map<String, Object> hookCatalog;
        private Map<String, Object> lineage;
        private boolean suppressChildAgents;
        private int publicChildAgentsVersion;
        private boolean externalPackageChildren;
        private Map<String, Object> publicChildModelRoute;
        private Map<String, Object> publicChildExtensionAgent;
        private boolean childWorkspaces;
        private boolean foregroundOnly;
        private boolean childSnapshots;
        private boolean crossWorkspaceDelegation;
        private boolean sameWorkspaceWorktreeDelegation;
        private boolean askUserQuestionEnabled = true;

        /** Restricts the saved Session to files and foreground Shell on an SSH Runtime. */
        public Builder foregroundOnly(boolean value) {
            this.foregroundOnly = value;
            return this;
        }

        /** Opts this Session out of structured ask_user_question prompts when false. */
        public Builder askUserQuestionEnabled(boolean value) {
            this.askUserQuestionEnabled = value;
            return this;
        }

        /**
         * #13753 I2: whether this control plane serves child Workspaces, so
         * the Hosted Agent tool admits {@code isolation: "worktree"}. It
         * describes the host, so it travels on every create and load and is
         * never persisted with the Session.
         */
        public Builder childWorkspaces(boolean value) {
            this.childWorkspaces = value;
            return this;
        }

        /**
         * #13753 I3: whether this control plane also serves read-only
         * snapshot children, so the Hosted Agent tool admits {@code
         * isolation: "snapshot"}. Sent only beside {@link #childWorkspaces};
         * like it, it describes the host and is never persisted.
         */
        public Builder childSnapshots(boolean value) {
            this.childSnapshots = value;
            return this;
        }

        /**
         * #22906: whether this Session may hand work to another Workspace,
         * so the Hosted side offers it {@code create_sub_session}. The
         * control plane decides it anew for every create and load.
         */
        public Builder crossWorkspaceDelegation(boolean value) {
            this.crossWorkspaceDelegation = value;
            return this;
        }

        public Builder sameWorkspaceWorktreeDelegation(boolean value) {
            this.sameWorkspaceWorktreeDelegation = value;
            return this;
        }

        public Builder agentDefinition(Map<String, Object> value) {
            this.agentDefinition = Map.copyOf(value);
            return this;
        }

        public Builder memoryStoreId(String value) {
            if (value != null && !value.matches("[A-Za-z0-9_-]{1,128}")) {
                throw new IllegalArgumentException("Invalid memoryStoreId");
            }
            this.memoryStoreId = value;
            return this;
        }

        public Builder modelConfigDigest(String value) {
            this.modelConfigDigest = value == null ? null : HostedHarnessClient.requireDigest(value, "modelConfigDigest");
            return this;
        }

        public Builder mcpServers(List<Map<String, Object>> value) {
            this.mcpServers = value.stream().map(Map::copyOf).collect(Collectors.toUnmodifiableList());
            return this;
        }

        public Builder hookCatalog(Map<String, Object> value) {
            this.hookCatalog = Map.copyOf(value);
            return this;
        }

        public Builder approvalTimeoutMs(long value) {
            if (value < 1000 || value > 86400000) {
                throw new IllegalArgumentException("Invalid approval timeout");
            }
            this.approvalTimeoutMs = value;
            return this;
        }

        /** Raw Shell output budget for remote publication, persisted with the Session. */
        public Builder captureBytes(long value) {
            if (value < 1 || value > (1L << 41)) {
                throw new IllegalArgumentException("Invalid capture byte budget");
            }
            this.captureBytes = value;
            return this;
        }

        private Builder() {
        }

        public Builder harnessPlacement(HostedHarnessPlacement value) {
            this.harnessPlacement = value;
            return this;
        }

        public Builder harnessSessionId(String harnessSessionId) {
            this.harnessSessionId = harnessSessionId;
            return this;
        }

        public Builder approvalMode(DaemonApprovalMode approvalMode) {
            if (approvalMode == null) {
                throw new IllegalArgumentException(
                        "approvalMode must not be null");
            }
            this.approvalMode = approvalMode.getWireValue();
            return this;
        }

        public Builder managedSessionStore(
                ManagedSessionStoreConnection managedSessionStore) {
            if (managedSessionStore == null) {
                throw new IllegalArgumentException(
                        "managedSessionStore must not be null");
            }
            this.managedSessionStore = managedSessionStore;
            return this;
        }

        public CreateHarnessSession build() {
            return new CreateHarnessSession(this);
        }

        public Builder initialSelection(Map<String, Object> value) {
            this.initialSelection = value == null ? null : Map.copyOf(value);
            return this;
        }

        public Builder sessionSkillsRef(Map<String, Object> value) {
            this.sessionSkillsRef = value == null ? null : Map.copyOf(value);
            return this;
        }

        /** The Workspace instruction layer the Session pins; null for an empty layer, which is omitted. */
        public Builder workspaceInstructionsRef(Map<String, Object> value) {
            this.workspaceInstructionsRef = value == null ? null : Map.copyOf(value);
            return this;
        }

        /** The user instruction layer the Session pins; null for an empty layer, which is omitted. */
        public Builder userInstructionsRef(Map<String, Object> value) {
            this.userInstructionsRef = value == null ? null : Map.copyOf(value);
            return this;
        }

        /** The Workspace rules the Session pins; null when there are none, which is omitted. */
        public Builder workspaceRulesRef(Map<String, Object> value) {
            this.workspaceRulesRef = value == null ? null : Map.copyOf(value);
            return this;
        }

        public Builder toolProfile(String toolProfile) {
            this.toolProfile = toolProfile;
            return this;
        }

        public Builder publicChildExtensionAgent(Map<String, Object> value) {
            this.publicChildExtensionAgent = value == null ? null : Map.copyOf(value);
            return this;
        }

        public Builder publicChildModelRoute(Map<String, Object> value) {
            this.publicChildModelRoute = value == null ? null : Map.copyOf(value);
            return this;
        }

        public Builder publicChildAgentsVersion(int value) {
            if (value != 0 && value != 1) {
                throw new IllegalArgumentException("Invalid public child agents version");
            }
            this.publicChildAgentsVersion = value;
            return this;
        }

        public Builder externalPackageChildren(boolean value) {
            this.externalPackageChildren = value;
            return this;
        }

        /** Public Shell admission keeps the private Shell lane's child agent tool off this Session. */
        public Builder suppressChildAgents() {
            this.suppressChildAgents = true;
            return this;
        }

        /**
         * H4b: a child Session's ancestry. The body names the parent and
         * root Sessions, the launching child run id and the tree depth; the
         * Hosted side persists it with the Session's definition, so a load
         * answers the same depth.
         */
        public Builder lineage(String parentSessionId, String rootSessionId,
                String parentChildRunId, int depth) {
            HostedHarnessClient.requireUuid(parentSessionId,
                    "lineage.parentSessionId");
            HostedHarnessClient.requireUuid(rootSessionId,
                    "lineage.rootSessionId");
            if (parentChildRunId == null || parentChildRunId.isBlank()
                    || parentChildRunId.length() > 128) {
                throw new IllegalArgumentException(
                        "Invalid lineage child run id");
            }
            if (depth < 1 || depth > 8) {
                throw new IllegalArgumentException(
                        "lineage depth must be 1..8");
            }
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("parentSessionId", parentSessionId);
            value.put("rootSessionId", rootSessionId);
            value.put("parentChildRunId", parentChildRunId);
            value.put("depth", depth);
            this.lineage = value;
            return this;
        }
    }
}
