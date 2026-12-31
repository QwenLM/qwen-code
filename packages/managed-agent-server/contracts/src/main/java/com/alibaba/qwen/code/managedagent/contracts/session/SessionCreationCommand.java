package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.DirectModelSelection;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;

import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The one workspace-bound Session creation command. Replaces the former
 * telescoping {@code insertWorkspaceSessionCommand} overload chain: the
 * store API keeps a single signature while capabilities grow as named
 * components.
 *
 * <p>Prefer {@link #builder()} at call sites. The canonical constructor
 * stays positional, so swapping two same-typed arguments still compiles;
 * the builder's per-component methods are the named-construction path
 * that closes that misordering risk. Adding a component changes the
 * canonical constructor signature, so every construction call site must
 * be updated in the same change.
 */
public record SessionCreationCommand(
        String tenantId, String actorId, String idempotencyKey,
        String requestDigest, String agentId, String requestedRevision,
        String title, List<Map<String, Object>> input, String payloadDigest,
        WorkspaceSelection selection, String requestedApprovalMode,
        boolean approvalSelectionSupported, Boolean requestedPlanMode,
        boolean planModeSupported, List<Map<String, Object>> skills,
        boolean publicChildrenSupported, boolean sessionSkillsSupported, String modelId,
        List<ManagedExtensionPackages.Pin> extensionPins,
        ExtensionPackages.Selection extensionSelection,
        Set<String> extensionLifecycleProfiles,
        SessionWorktreeStore.Plan worktree, SessionModelConfig modelConfig, String memoryStoreId,
        String requestedToolProfile, String sessionId,
        String reasoningEffort, boolean reasoningEffortSupported,
        boolean askUserQuestionEnabled, boolean hostModelCatalogSupported, Map<String, String> shellEnvironment,
        String hostInstructions, DelegationOrigin delegation, List<String> disabledSkills,
        DirectModelSelection directModel, boolean modelReasoningSupported) {
    public SessionCreationCommand(
            String tenantId, String actorId, String idempotencyKey,
            String requestDigest, String agentId, String requestedRevision,
            String title, List<Map<String, Object>> input, String payloadDigest,
            WorkspaceSelection selection, String requestedApprovalMode,
            boolean approvalSelectionSupported, Boolean requestedPlanMode,
            boolean planModeSupported, List<Map<String, Object>> skills,
            boolean publicChildrenSupported, boolean sessionSkillsSupported, String modelId,
            List<ManagedExtensionPackages.Pin> extensionPins,
            ExtensionPackages.Selection extensionSelection,
            Set<String> extensionLifecycleProfiles,
            SessionWorktreeStore.Plan worktree, SessionModelConfig modelConfig, String memoryStoreId,
            String requestedToolProfile, String sessionId,
            String reasoningEffort, boolean reasoningEffortSupported) {
        this(tenantId, actorId, idempotencyKey, requestDigest, agentId, requestedRevision, title,
                input, payloadDigest, selection, requestedApprovalMode, approvalSelectionSupported,
                requestedPlanMode, planModeSupported, skills, publicChildrenSupported,
                sessionSkillsSupported, modelId, extensionPins, extensionSelection,
                extensionLifecycleProfiles, worktree, modelConfig, memoryStoreId,
                requestedToolProfile, sessionId, reasoningEffort, reasoningEffortSupported, true, false, null, null, null,
                null, null, false);
    }
    public SessionCreationCommand(
            String tenantId, String actorId, String idempotencyKey,
            String requestDigest, String agentId, String requestedRevision,
            String title, List<Map<String, Object>> input, String payloadDigest,
            WorkspaceSelection selection, String requestedApprovalMode,
            boolean approvalSelectionSupported, Boolean requestedPlanMode,
            boolean planModeSupported, List<Map<String, Object>> skills,
            boolean publicChildrenSupported, boolean sessionSkillsSupported, String modelId,
            List<ManagedExtensionPackages.Pin> extensionPins,
            ExtensionPackages.Selection extensionSelection,
            Set<String> extensionLifecycleProfiles,
            SessionWorktreeStore.Plan worktree, SessionModelConfig modelConfig, String memoryStoreId,
            String requestedToolProfile, String sessionId) {
        this(tenantId, actorId, idempotencyKey, requestDigest, agentId, requestedRevision, title,
                input, payloadDigest, selection, requestedApprovalMode, approvalSelectionSupported,
                requestedPlanMode, planModeSupported, skills, publicChildrenSupported,
                sessionSkillsSupported, modelId, extensionPins, extensionSelection,
                extensionLifecycleProfiles, worktree, modelConfig, memoryStoreId,
                requestedToolProfile, sessionId, null, false, true, false, null, null, null,
                null, null, false);
    }
    public static Builder builder() {
        return new Builder();
    }

    /** Named construction; unset components keep the former chain's defaults. */
    public static final class Builder {
        private String tenantId;
        private String actorId;
        private String idempotencyKey;
        private String requestDigest;
        private String agentId;
        private String requestedRevision;
        private String title;
        private List<Map<String, Object>> input = List.of();
        private String payloadDigest;
        private WorkspaceSelection selection;
        private String requestedApprovalMode;
        private boolean approvalSelectionSupported;
        private Boolean requestedPlanMode;
        private boolean planModeSupported;
        private List<Map<String, Object>> skills = List.of();
        private boolean publicChildrenSupported;
        private boolean sessionSkillsSupported;
        private String modelId;
        private List<ManagedExtensionPackages.Pin> extensionPins;
        private ExtensionPackages.Selection extensionSelection;
        private Set<String> extensionLifecycleProfiles = Set.of();
        private SessionWorktreeStore.Plan worktree;
        private SessionModelConfig modelConfig;
        private String memoryStoreId;
        private String requestedToolProfile;
        private String sessionId;
        private String reasoningEffort;
        private boolean reasoningEffortSupported;
        private boolean askUserQuestionEnabled = true;
        private boolean hostModelCatalogSupported;
        private Map<String, String> shellEnvironment;
        private String hostInstructions;
        private DelegationOrigin delegation;
        private List<String> disabledSkills;
        private DirectModelSelection directModel;
        private boolean modelReasoningSupported;

        public Builder tenantId(String value) {
            this.tenantId = value;
            return this;
        }

        public Builder actorId(String value) {
            this.actorId = value;
            return this;
        }

        public Builder idempotencyKey(String value) {
            this.idempotencyKey = value;
            return this;
        }

        public Builder requestDigest(String value) {
            this.requestDigest = value;
            return this;
        }

        public Builder agentId(String value) {
            this.agentId = value;
            return this;
        }

        public Builder requestedRevision(String value) {
            this.requestedRevision = value;
            return this;
        }

        public Builder title(String value) {
            this.title = value;
            return this;
        }

        public Builder input(List<Map<String, Object>> value) {
            this.input = value;
            return this;
        }

        public Builder payloadDigest(String value) {
            this.payloadDigest = value;
            return this;
        }

        public Builder selection(WorkspaceSelection value) {
            this.selection = value;
            return this;
        }

        public Builder requestedApprovalMode(String value) {
            this.requestedApprovalMode = value;
            return this;
        }

        public Builder approvalSelectionSupported(boolean value) {
            this.approvalSelectionSupported = value;
            return this;
        }

        public Builder requestedPlanMode(Boolean value) {
            this.requestedPlanMode = value;
            return this;
        }

        public Builder planModeSupported(boolean value) {
            this.planModeSupported = value;
            return this;
        }

        public Builder skills(List<Map<String, Object>> value) {
            this.skills = value;
            return this;
        }

        public Builder publicChildrenSupported(boolean value) {
            this.publicChildrenSupported = value;
            return this;
        }

        public Builder sessionSkillsSupported(boolean value) {
            this.sessionSkillsSupported = value;
            return this;
        }

        public Builder modelId(String value) {
            this.modelId = value;
            return this;
        }

        public Builder extensionPins(List<ManagedExtensionPackages.Pin> value) {
            this.extensionPins = value;
            return this;
        }

        public Builder extensionSelection(ExtensionPackages.Selection value) {
            this.extensionSelection = value;
            return this;
        }

        public Builder extensionLifecycleProfiles(Set<String> value) {
            this.extensionLifecycleProfiles = value;
            return this;
        }

        public Builder worktree(SessionWorktreeStore.Plan value) {
            this.worktree = value;
            return this;
        }

        public Builder modelConfig(SessionModelConfig value) {
            this.modelConfig = value;
            return this;
        }

        public Builder memoryStoreId(String value) {
            this.memoryStoreId = value;
            return this;
        }

        /**
         * The Hosted tool profile the caller asks for. Unset means the
         * placement's default profile; the admission decides whether the
         * requested profile is negotiated, so this is a request, never a grant.
         */
        public Builder requestedToolProfile(String value) {
            this.requestedToolProfile = value;
            return this;
        }

        /** The caller-supplied Session ID; unset lets admission generate one. */
        public Builder sessionId(String value) {
            this.sessionId = value;
            return this;
        }

        public Builder reasoningEffort(String value) {
            this.reasoningEffort = value;
            return this;
        }

        public Builder reasoningEffortSupported(boolean value) {
            this.reasoningEffortSupported = value;
            return this;
        }

        public Builder askUserQuestionEnabled(boolean value) {
            this.askUserQuestionEnabled = value;
            return this;
        }

        public Builder hostModelCatalogSupported(boolean value) {
            this.hostModelCatalogSupported = value;
            return this;
        }

        /** The initial Shell environment; unset means that the Session does not use the feature. */
        public Builder shellEnvironment(Map<String, String> value) {
            this.shellEnvironment = value;
            return this;
        }

        /** The initial text of the host; unset means that the Session does not use the feature. */
        public Builder hostInstructions(String value) {
            this.hostInstructions = value;
            return this;
        }

        /** The delegation this creation answers; unset for a Session a person asks for directly. */
        public Builder delegation(DelegationOrigin value) {
            this.delegation = value;
            return this;
        }

        public Builder disabledSkills(List<String> value) {
            this.disabledSkills = value;
            return this;
        }

        /** The host's own model selection; it excludes modelId, reasoningEffort and modelConfig. */
        public Builder directModel(DirectModelSelection value) {
            this.directModel = value;
            return this;
        }

        public Builder modelReasoningSupported(boolean value) {
            this.modelReasoningSupported = value;
            return this;
        }

        public SessionCreationCommand build() {
            return new SessionCreationCommand(tenantId, actorId, idempotencyKey,
                    requestDigest, agentId, requestedRevision, title, input,
                    payloadDigest, selection, requestedApprovalMode,
                    approvalSelectionSupported, requestedPlanMode, planModeSupported,
                    skills, publicChildrenSupported, sessionSkillsSupported, modelId, extensionPins, extensionSelection,
                    extensionLifecycleProfiles, worktree, modelConfig, memoryStoreId,
                    requestedToolProfile, sessionId, reasoningEffort, reasoningEffortSupported,
                    askUserQuestionEnabled, hostModelCatalogSupported, shellEnvironment, hostInstructions, delegation,
                    disabledSkills, directModel, modelReasoningSupported);
        }
    }
}
