package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedDelegationRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.DelegatedApprovalMode;
import com.alibaba.qwen.code.managedagent.contracts.session.DelegationOrigin;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionDelegationModels.Answer;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionDelegationModels.Dispatch;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.WorkspaceSummary;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.FrozenStack;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Row;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Source;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;

/**
 * Dispatches a committed delegation (#22906): creates its target Session in
 * the destination Workspace, or submits a Turn to the existing Session it
 * names, or records why neither will ever happen. The ledger row is the
 * answer. The Harness and the relay may both ask, any number of times, and
 * always get the same one. See
 * docs/design/2026-12-29-managed-cross-workspace-delegation.md.
 */
@Service
public class SessionDelegationService {
    static final String TARGET_UNAVAILABLE = "delegation_target_unavailable";
    static final String SESSION_UNAVAILABLE = "delegation_session_unavailable";
    static final String BASE_UNAVAILABLE = "delegation_base_unavailable";
    static final String UNSETTLED = "delegation_unsettled";
    private static final int MAX_STACK_ID_LENGTH = 256;
    private static final Set<String> WORKTREE_KEYS = Set.of("isolation", "prompt", "baseSessionId",
            "dependsOnSessionIds");
    private static final Set<String> WORKTREE_LAUNCH_KEYS = Set.of("schemaVersion", "sourcePromptId",
            "targetWorkspaceId", "worktree");
    private static final Set<String> FOLLOW_UP_LAUNCH_KEYS = Set.of("schemaVersion", "sourcePromptId",
            "targetWorkspaceId", "followUp");
    private static final Set<String> CREATION_LAUNCH_KEYS = Set.of("schemaVersion", "sourcePromptId",
            "targetWorkspaceId", "name", "prompt");
    /** The creation refusals that would tell whether the destination exists. */
    private static final Set<String> HIDDEN_REFUSALS = Set.of("workspace_not_found", "workspace_forbidden",
            "runtime_node_forbidden", "workspace_unavailable", "actor_scope_mismatch");
    /** A concurrent dispatch won, so its row is the answer. */
    private static final Set<String> LOST_RACES = Set.of(SessionDelegationStore.ALREADY_RECORDED,
            "idempotency_conflict");
    /** The Session to continue takes no Turn now, but will once its work is done. */
    private static final Set<String> BUSY = Set.of("turn_active", "user_message_queue_pending",
            "session_context_busy");
    /** Wake-turn suffixes minted by hosted-child-agent-session for child outcomes. */
    private static final List<String> NOTIFICATION_SUFFIXES = List.of(":accept:notify", ":blocked:notify");

    private final ManagedSessionStore writers;
    private final SessionDelegationStore delegations;
    private final ChildResultRelayStore records;
    private final ManagedAgentService sessions;
    private final AgentStateStore policies;
    private final ManagedWorkspaceRegistry workspaces;
    private final HarnessConnector harness;
    private final ManagedAgentSettings settings;
    private final ObjectMapper mapper;

    public SessionDelegationService(ManagedSessionStore writers, SessionDelegationStore delegations,
            ChildResultRelayStore records, ManagedAgentService sessions, AgentStateStore policies,
            ManagedWorkspaceRegistry workspaces, HarnessConnector harness, ManagedAgentSettings settings,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper) {
        this.writers = writers;
        this.delegations = delegations;
        this.records = records;
        this.sessions = sessions;
        this.policies = policies;
        this.workspaces = workspaces;
        this.harness = harness;
        this.settings = settings;
        this.mapper = mapper;
    }

    /** The answer for the Harness that holds the delegating Session. */
    public Answer dispatch(String tenantId, String sessionId, String writerToken, Dispatch request) {
        writers.authorizeOrdinary(tenantId, sessionId, writerToken, new AuthorizeLifecycleRequest(
                request.workspaceId(), request.writerId(), request.writerGeneration()));
        Row row = settle(tenantId, sessionId, request.childRunId());
        if (row.hasTarget()) {
            return new Answer("dispatched", row.targetSessionId(), row.targetTurnId(), null, null);
        }
        return new Answer(SessionDelegationStore.STOP_REQUESTED.equals(row.failureCode()) ? "cancelled" : "refused",
                null, null, row.failureCode(), row.message());
    }

    /**
     * The delegation's ledger row, written first if it has none. A failure
     * that a retry may cure throws and leaves no row behind.
     */
    Row settle(String tenantId, String sessionId, String childRunId) {
        Row recorded = delegations.find(tenantId, sessionId, childRunId);
        if (recorded != null) {
            if (recorded.hasTarget()) {
                FrozenStack frozen = delegations.findLocalStack(tenantId, sessionId, childRunId);
                if (frozen != null) {
                    verifyStackedReplay(tenantId, sessionId, childRunId, frozen);
                }
            }
            return recorded;
        }
        JsonNode record = records.childRunBody(tenantId, sessionId, childRunId);
        if (record == null || !ManagedDelegationRecords.KIND.equals(record.path("kind").textValue())) {
            throw new ManagedAgentException(404, "delegation_not_found", "The delegation was not found.");
        }
        try {
            create(tenantId, sessionId, childRunId, record);
        } catch (ManagedAgentException error) {
            if (error.getStatus() >= 500) {
                throw error;
            }
            if (!LOST_RACES.contains(error.getCode()) && !BUSY.contains(error.getCode())) {
                ManagedAgentException refusal = HIDDEN_REFUSALS.contains(error.getCode()) ? targetUnavailable() : error;
                delegations.recordWithoutTarget(tenantId, sessionId, childRunId, refusal.getCode(),
                        refusal.getMessage());
            }
        }
        Row answer = delegations.find(tenantId, sessionId, childRunId);
        if (answer == null) {
            throw new ManagedAgentException(503, UNSETTLED, "The delegation has no answer yet.");
        }
        return answer;
    }

    private void create(String tenantId, String sessionId, String childRunId, JsonNode record) {
        if (record.path("stopRequested").booleanValue()) {
            throw refused(SessionDelegationStore.STOP_REQUESTED, "The delegation was stopped before it started.");
        }
        Source source = delegations.source(tenantId, sessionId);
        String targetWorkspaceId = record.required("targetWorkspaceId").textValue();
        if (source == null || !source.mayDelegate()) {
            throw refused("delegation_unavailable", "This Session cannot delegate work.");
        }
        boolean local = targetWorkspaceId.equals(source.workspaceId());
        if (local && !settings.getHarness().isSameWorkspaceWorktreeDelegationEnabled()) {
            throw refused("delegation_same_workspace", "This Session cannot delegate in this Workspace.");
        }
        if (!local && !settings.getHarness().isCrossWorkspaceDelegationEnabled()) {
            throw refused("delegation_unavailable", "This Session cannot delegate work to another Workspace.");
        }
        if (local && !harness.supportsSameWorkspaceWorktreeDelegation()) {
            throw refused("delegation_unavailable", "The Harness cannot start an isolated Session.");
        }
        if (!local && !harness.supportsCrossWorkspaceDelegation()) {
            // An unreachable Harness answers this way too, so it is no refusal.
            throw new ManagedAgentException(503, "delegation_harness_unavailable",
                    "The Hosted Harness does not support delegation now.");
        }
        JsonNode launch = launch(tenantId, sessionId, record);
        JsonNode tree = launch.path("worktree");
        JsonNode followUp = launch.get("followUp");
        String completion = record.path("completion").asText("");
        boolean validFollowUpEnvelope = hasExactFields(launch, FOLLOW_UP_LAUNCH_KEYS)
                && schemaVersionOne(launch);
        boolean validWorktreeEnvelope = hasExactFields(launch, WORKTREE_LAUNCH_KEYS)
                && schemaVersionOne(launch);
        boolean validCreationEnvelope = hasExactFields(launch, CREATION_LAUNCH_KEYS)
                && schemaVersionOne(launch)
                && (launch.get("name").isNull() || launch.get("name").isTextual())
                && launch.get("prompt").isTextual();
        if (followUp != null && (!validFollowUpEnvelope || !Set.of("sent", "tool").contains(completion)
                || !followUp.isObject() || followUp.size() != 2
                || StringUtils.isBlank(followUp.path("prompt").textValue())
                || StringUtils.isBlank(followUp.path("targetSessionId").textValue()))) {
            throw refused("delegation_unavailable", "The delegation continuation envelope is invalid.");
        }
        boolean isolated = validWorktreeEnvelope && "sent".equals(completion) && tree.isObject()
                && "worktree".equals(tree.path("isolation").textValue())
                && StringUtils.isNotBlank(tree.path("prompt").textValue());
        if (!local && (launch.has("worktree") || launch.has("baseSessionId") || launch.has("dependsOnSessionIds"))
                || local && (!sessionId.equals(record.path("ownerScopeId").textValue())
                || followUp == null && !isolated)) {
            throw refused("delegation_same_workspace", "An explicit isolated worktree launch is required.");
        }
        if (!local && followUp == null && !validCreationEnvelope) {
            throw refused("delegation_unavailable", "The delegation launch envelope is invalid.");
        }
        StackInput stackInput = local && followUp == null ? parseStackInput(tree, sessionId) : null;
        String sourcePromptId = sourcePrompt(tenantId, sessionId, targetWorkspaceId, launch);
        if (delegations.isDelegatedTurn(tenantId, sessionId, sourcePromptId)) {
            throw refused("delegation_unavailable", "A Turn that a delegation started cannot delegate work.");
        }
        List<String> actors = delegations.actors(tenantId, sessionId, sourcePromptId);
        if (actors.isEmpty() || StringUtils.isBlank(source.ownerId())) {
            throw refused("delegation_actor_unknown", "Nobody can be named as the person who asked for this delegation.");
        }
        String acting = actors.getFirst();
        Set<String> others = new HashSet<>(actors);
        others.add(source.ownerId());
        others.remove(acting);
        // Every person's access comes before any refusal that would show the destination exists.
        var target = requireAccess(tenantId, acting, targetWorkspaceId);
        others.forEach(person -> requireAccess(tenantId, person, targetWorkspaceId));
        var current = policies.findApprovalSelections(tenantId, List.of(sessionId)).get(sessionId);
        var frozen = policies.findTurnApprovalSelection(tenantId, sessionId, sourcePromptId);
        if (current != null && current.planMode() || frozen != null && frozen.planMode()) {
            throw refused("delegation_plan_mode", "A Session in Plan mode cannot delegate work.");
        }
        if (frozen == null || !frozen.equals(current) || frozen.permissionRules() != null) {
            throw refused("delegation_approval_mode", "The originating Turn's policy cannot be applied.");
        }
        String targetSessionId = followUp == null ? null : followUp.required("targetSessionId").textValue();
        ContextBinding project = local ? delegations.localProject(tenantId, sessionId) : null;
        if (local && (project == null || !targetWorkspaceId.equals(project.getWorkspaceId()))) {
            throw targetUnavailable();
        }
        if (local && followUp != null && (sessionId.equals(targetSessionId)
                || !delegations.ownsLocalTarget(tenantId, sessionId, targetSessionId, project))) {
            throw refused(SESSION_UNAVAILABLE, "The Session to continue is not available for this delegation.");
        }
        DelegationOrigin.LocalStack localStack = null;
        if (stackInput != null) {
            List<DelegationOrigin.LocalReceipt> receipts = policies.resolveLocalDeliveries(
                    tenantId, sessionId, targetWorkspaceId, stackInput.dependsOnSessionIds(), records);
            String baseCommit = null;
            for (var receipt : receipts) {
                if (receipt.workspaceGeneration() != project.getWorkspaceGeneration()) {
                    throw baseUnavailable("The referenced local delivery belongs to another Workspace generation.");
                }
                if (receipt.targetSessionId().equals(stackInput.baseSessionId())) {
                    baseCommit = receipt.head();
                }
            }
            if (stackInput.baseSessionId() != null && baseCommit == null) {
                throw baseUnavailable("The selected base session was not resolved.");
            }
            localStack = new DelegationOrigin.LocalStack(stackInput.baseSessionId(), stackInput.requestedDependsOn(),
                    stackInput.dependsOnSessionIds(), receipts, baseCommit);
        }
        var destination = followUp == null ? new WebShellApprovalSelection(
                policies.workspaceSessionOptions(tenantId, "qwen-code").approvalMode(), 0)
                : continuationPolicy(tenantId, targetWorkspaceId, targetSessionId);
        String mode = approvalMode(frozen, destination.mode(), followUp != null);
        var binding = new DelegationOrigin.Binding(sourcePromptId, frozen.mode(), frozen.revision(),
                targetWorkspaceId, targetSessionId, mode, destination.revision(), destination.planMode());
        var origin = new DelegationOrigin(sessionId, childRunId, others, binding, project, localStack);
        if (local && followUp == null) {
            sessions.createDelegatedSession(tenantId, acting, origin,
                    new WorkspaceSelection(targetWorkspaceId, project.getCwdRelative()), null,
                    tree.required("prompt").textValue(), mode);
            return;
        }
        if (followUp != null) {
            sessions.submitDelegatedTurn(tenantId, acting, origin, targetSessionId, followUp.required("prompt").textValue(),
                    admission -> delegations.admitTurn(tenantId, origin, acting, admission));
            return;
        }
        var selection = new WorkspaceSelection(targetWorkspaceId, target.defaultCwdRelative());
        sessions.createDelegatedSession(tenantId, acting, origin, selection, launch.path("name").textValue(),
                launch.required("prompt").textValue(), mode);
    }

    private void verifyStackedReplay(String tenantId, String sessionId, String childRunId, FrozenStack frozen) {
        if (!settings.getHarness().isSameWorkspaceWorktreeDelegationEnabled()) {
            throw baseUnavailable("Local stacked worktree delegation is unavailable.");
        }
        JsonNode record = records.childRunBody(tenantId, sessionId, childRunId);
        if (record == null || !ManagedDelegationRecords.KIND.equals(record.path("kind").textValue())
                || !sessionId.equals(record.path("ownerScopeId").textValue())
                || !"sent".equals(record.path("completion").asText(""))) {
            throw baseUnavailable("The stacked delegation record is unavailable.");
        }
        JsonNode launch = launch(tenantId, sessionId, record);
        JsonNode tree = launch.path("worktree");
        if (!hasExactFields(launch, WORKTREE_LAUNCH_KEYS) || !schemaVersionOne(launch)
                || !tree.isObject() || !"worktree".equals(tree.path("isolation").textValue())
                || StringUtils.isBlank(tree.path("prompt").textValue())) {
            throw baseUnavailable("The stacked delegation launch envelope changed.");
        }
        StackInput parsed = parseStackInput(tree, sessionId);
        if (parsed == null
                || !Objects.equals(parsed.baseSessionId(), frozen.stack().baseSessionId())
                || !Objects.equals(parsed.requestedDependsOn(), frozen.stack().requestedDependsOn())
                || !parsed.dependsOnSessionIds().equals(frozen.stack().dependsOnSessionIds())) {
            throw baseUnavailable("The stacked delegation input changed.");
        }
        Source source = delegations.source(tenantId, sessionId);
        ContextBinding project = delegations.localProject(tenantId, sessionId);
        String targetWorkspaceId = record.path("targetWorkspaceId").textValue();
        if (source == null || !source.mayDelegate() || StringUtils.isBlank(source.ownerId())
                || project == null || !source.workspaceId().equals(project.getWorkspaceId())
                || !project.getWorkspaceId().equals(targetWorkspaceId)) {
            throw baseUnavailable("The source Workspace is unavailable for replay.");
        }
        try {
            String sourcePromptId = sourcePrompt(tenantId, sessionId, targetWorkspaceId, launch);
            List<String> actors = delegations.actors(tenantId, sessionId, sourcePromptId);
            if (!frozen.sourcePromptId().equals(sourcePromptId) || actors.isEmpty()
                    || !frozen.actorId().equals(actors.getFirst())) {
                throw baseUnavailable("The stacked delegation participants changed.");
            }
            Set<String> others = new HashSet<>(actors);
            others.add(source.ownerId());
            others.remove(frozen.actorId());
            if (!others.equals(Set.copyOf(frozen.others()))) {
                throw baseUnavailable("The stacked delegation participants changed.");
            }
            requireAccess(tenantId, frozen.actorId(), targetWorkspaceId);
            others.forEach(person -> requireAccess(tenantId, person, targetWorkspaceId));
            sessions.verifyLocalStackCommits(tenantId, frozen.actorId(),
                    new WorkspaceSelection(targetWorkspaceId, project.getCwdRelative()), project, frozen.stack());
        } catch (ManagedAgentException error) {
            if (BASE_UNAVAILABLE.equals(error.getCode())) {
                throw error;
            }
            throw baseUnavailable(error.getMessage());
        }
    }

    private record StackInput(String baseSessionId, List<String> requestedDependsOn,
            List<String> dependsOnSessionIds) { }

    private static StackInput parseStackInput(JsonNode tree, String selfSessionId) {
        Iterator<String> fieldNames = tree.fieldNames();
        while (fieldNames.hasNext()) {
            if (!WORKTREE_KEYS.contains(fieldNames.next())) {
                throw baseUnavailable("Unsupported worktree delegation field.");
            }
        }
        boolean hasBase = tree.has("baseSessionId");
        boolean hasDeps = tree.has("dependsOnSessionIds");
        if (!hasBase && !hasDeps) {
            return null;
        }
        String baseSessionId = null;
        if (hasBase) {
            JsonNode baseNode = tree.get("baseSessionId");
            if (baseNode == null || !baseNode.isTextual()) {
                throw baseUnavailable("Invalid baseSessionId.");
            }
            baseSessionId = requireValidStackId(baseNode.textValue(), selfSessionId);
        }
        List<String> requestedDependsOn = null;
        LinkedHashSet<String> merged = new LinkedHashSet<>();
        if (hasDeps) {
            JsonNode depsNode = tree.get("dependsOnSessionIds");
            if (depsNode == null || !depsNode.isArray() || depsNode.isEmpty()
                    || depsNode.size() > DelegationOrigin.MAX_STACK_DEPENDENCIES) {
                throw baseUnavailable("Invalid dependsOnSessionIds.");
            }
            requestedDependsOn = new ArrayList<>(depsNode.size());
            for (JsonNode item : depsNode) {
                if (item == null || !item.isTextual()) {
                    throw baseUnavailable("Invalid dependsOnSessionIds entry.");
                }
                String id = requireValidStackId(item.textValue(), selfSessionId);
                requestedDependsOn.add(id);
                merged.add(id);
            }
        }
        if (baseSessionId != null) {
            merged.add(baseSessionId);
        }
        if (merged.isEmpty() || merged.size() > DelegationOrigin.MAX_STACK_DEPENDENCIES) {
            throw baseUnavailable("Too many stacked dependencies.");
        }
        return new StackInput(baseSessionId, requestedDependsOn == null ? null : List.copyOf(requestedDependsOn),
                List.copyOf(merged));
    }

    private static boolean hasExactFields(JsonNode value, Set<String> fields) {
        if (value == null || !value.isObject() || value.size() != fields.size()) {
            return false;
        }
        Iterator<String> names = value.fieldNames();
        while (names.hasNext()) {
            if (!fields.contains(names.next())) {
                return false;
            }
        }
        return true;
    }

    private static boolean schemaVersionOne(JsonNode launch) {
        return launch.path("schemaVersion").isIntegralNumber()
                && "1".equals(launch.path("schemaVersion").asText());
    }

    private static String requireValidStackId(String value, String selfSessionId) {
        if (value == null || value.isEmpty() || value.length() > MAX_STACK_ID_LENGTH
                || !value.trim().equals(value)
                || value.codePoints().anyMatch(Character::isISOControl)
                || value.equals(selfSessionId)) {
            throw baseUnavailable("Invalid local stacked session reference.");
        }
        return value;
    }

    private static ManagedAgentException baseUnavailable(String message) {
        return refused(BASE_UNAVAILABLE, message);
    }

    private WebShellApprovalSelection continuationPolicy(String tenantId, String targetWorkspaceId,
            String targetSessionId) {
        Source target = delegations.source(tenantId, targetSessionId);
        // One answer for all of these, so a private Session looks like one that does not exist.
        if (target == null || !"ACTIVE".equals(target.status()) || !targetWorkspaceId.equals(target.workspaceId())
                || target.ownerOnly() || target.child()) {
            throw refused(SESSION_UNAVAILABLE, "The Session to continue is not available for this delegation.");
        }
        var policy = policies.findApprovalSelections(tenantId, List.of(targetSessionId)).get(targetSessionId);
        if (policy == null || policy.permissionRules() != null) {
            throw refused("delegation_approval_mode", "The destination policy cannot be applied.");
        }
        return policy;
    }

    private WorkspaceSummary requireAccess(String tenantId, String person, String workspaceId) {
        var workspace = workspaces.findReadable(tenantId, person, workspaceId);
        if (workspace == null || !workspace.canCreateSession()) {
            throw targetUnavailable();
        }
        return workspace;
    }

    /** The mode for work where {@code target} applies; one that is {@code fixed} cannot be narrowed, only refused. */
    private static String approvalMode(WebShellApprovalSelection caller, String target, boolean fixed) {
        String mode = DelegatedApprovalMode.of(caller.mode(), target);
        if (mode == null || fixed && !mode.equals(target)) {
            throw refused("delegation_approval_mode", "This Session's approval mode " + caller.mode()
                    + " does not fit the destination's approval mode " + target + ".");
        }
        return mode;
    }

    private String sourcePrompt(String tenantId, String sessionId, String workspaceId, JsonNode launch) {
        if (!workspaceId.equals(launch.path("targetWorkspaceId").textValue())) {
            throw targetUnavailable();
        }
        String prompt = launch.path("sourcePromptId").textValue();
        // A result notification has no Turn of its own. Follow only committed causes in this Session.
        Set<String> seen = new HashSet<>();
        while (prompt != null) {
            String suffix = notificationSuffix(prompt);
            if (suffix == null) {
                break;
            }
            String run = StringUtils.removeEnd(prompt, suffix);
            Row cause = delegations.find(tenantId, sessionId, run);
            if (cause == null || !cause.hasTarget() || !seen.add(run)) {
                throw refused("delegation_actor_unknown", "The originating Turn is unknown.");
            }
            JsonNode record = records.childRunBody(tenantId, sessionId, run);
            if (record == null || !ManagedDelegationRecords.KIND.equals(record.path("kind").textValue())) {
                throw refused("delegation_actor_unknown", "The originating Turn is unknown.");
            }
            prompt = launch(tenantId, sessionId, record).path("sourcePromptId").textValue();
        }
        if (StringUtils.isBlank(prompt)) {
            throw refused("delegation_actor_unknown", "The originating Turn is unknown.");
        }
        return prompt;
    }

    private static String notificationSuffix(String prompt) {
        for (String suffix : NOTIFICATION_SUFFIXES) {
            if (prompt.endsWith(suffix)) {
                return suffix;
            }
        }
        return null;
    }

    private JsonNode launch(String tenantId, String sessionId, JsonNode record) {
        String text = records.readResource(tenantId, sessionId,
                record.required("inputRef").required("resourceId").textValue());
        if (text == null) {
            throw new IllegalStateException("The delegation's launch envelope is unavailable");
        }
        try {
            return mapper.readTree(text);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("The delegation's launch envelope is unreadable", error);
        }
    }

    private static ManagedAgentException targetUnavailable() {
        return refused(TARGET_UNAVAILABLE, "The destination Workspace is not available for this delegation.");
    }

    private static ManagedAgentException refused(String code, String message) {
        return new ManagedAgentException(409, code, message);
    }
}
