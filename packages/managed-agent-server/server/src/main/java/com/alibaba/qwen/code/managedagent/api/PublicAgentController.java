package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.session.DisabledSkillsStore.SessionDisabledSkills;
import com.alibaba.qwen.code.managedagent.contracts.session.HostInstructionsStore.SessionInstructions;
import com.alibaba.qwen.code.managedagent.contracts.session.ShellEnvironmentStore.SessionEnvironment;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CompressSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ConfirmExternalReattachRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CreateSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ExternalReattachResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicContextCompressionOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicDisabledSkills;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicHostInstructions;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicItemList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicShellEnvironment;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTask;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTaskEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicTurn;
import com.alibaba.qwen.code.managedagent.model.ApiModels.RecoveryRecheckRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionEventRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionRecovery;
import com.alibaba.qwen.code.managedagent.model.ApiModels.UpdateDisabledSkillsRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.UpdateHostInstructionsRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.UpdateSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.UpdateShellEnvironmentRequest;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ContextCompressionService;
import com.alibaba.qwen.code.managedagent.session.ExternalOwnerRecoveryService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService.SessionMutationResult;
import com.alibaba.qwen.code.managedagent.session.ManagedEventStreamService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskCancelService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskService;
import com.alibaba.qwen.code.managedagent.session.SessionDisabledSkillsService;
import com.alibaba.qwen.code.managedagent.session.SessionHostInstructionsService;
import com.alibaba.qwen.code.managedagent.session.SessionLifecycleService;
import com.alibaba.qwen.code.managedagent.session.SessionRecoveryService;
import com.alibaba.qwen.code.managedagent.session.SessionShellEnvironmentService;
import com.alibaba.qwen.code.managedagent.workspace.SessionWorktreeService;
import jakarta.validation.Valid;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.concurrent.CompletionStage;

@RestController
@RequestMapping("/v1/agents/sessions")
public class PublicAgentController {
    private final ManagedAgentService service;
    private final ManagedEventStreamService streams;
    private final SessionLifecycleService lifecycle;
    private final ManagedTaskService tasks;
    private final ManagedTaskCancelService taskCancels;
    private final SessionRecoveryService recovery;
    private ContextCompressionService compressions;
    private ExternalOwnerRecoveryService externalOwnerRecovery;
    private SessionShellEnvironmentService shellEnvironments;
    private SessionHostInstructionsService hostInstructions;
    private SessionDisabledSkillsService disabledSkills;

    @Autowired
    void setShellEnvironments(SessionShellEnvironmentService shellEnvironments) {
        this.shellEnvironments = shellEnvironments;
    }

    @Autowired
    void setHostInstructions(SessionHostInstructionsService hostInstructions) {
        this.hostInstructions = hostInstructions;
    }

    @Autowired
    void setDisabledSkills(SessionDisabledSkillsService disabledSkills) {
        this.disabledSkills = disabledSkills;
    }

    @Autowired(required = false)
    void setExternalOwnerRecovery(ExternalOwnerRecoveryService externalOwnerRecovery) {
        this.externalOwnerRecovery = externalOwnerRecovery;
    }

    @Autowired
    void setCompressions(ContextCompressionService compressions) {
        this.compressions = compressions;
    }

    public PublicAgentController(ManagedAgentService service,
            ManagedEventStreamService streams,
            SessionLifecycleService lifecycle, ManagedTaskService tasks,
            ManagedTaskCancelService taskCancels, SessionRecoveryService recovery) {
        this.service = service;
        this.streams = streams;
        this.lifecycle = lifecycle;
        this.tasks = tasks;
        this.taskCancels = taskCancels;
        this.recovery = recovery;
    }

    @PostMapping
    public ResponseEntity<PublicSession> create(TenantContext tenant,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody CreateSessionRequest request) {
        WorkspaceSelection selection = null;
        if (request.workspace() != null) {
            if (request.workspace().isNull()) {
                throw new ManagedAgentException(400,
                        "invalid_request", "Workspace cannot be null.");
            }
            selection = WorkspaceSelection.parse(request.workspace(), false);
            tenant.requireActorId();
        }
        if (Boolean.TRUE.equals(request.stream())) {
            throw new ManagedAgentException(400,
                    "unsupported_feature",
                    "Phase 1 streams through the Session events route.");
        }
        if (selection == null && request.skills() != null && !request.skills().isEmpty()) {
            throw new ManagedAgentException(400, "unsupported_feature",
                    "Session Skills require a bound Workspace.");
        }
        if (selection == null && request.extensionPins() != null) {
            throw new ManagedAgentException(400, "unsupported_feature", "Extension packages require a bound Workspace.");
        }
        var worktree = SessionWorktreeService.parse(request.worktree(), false);
        if (selection == null && worktree != null) {
            throw new ManagedAgentException(400, "unsupported_feature", "Session worktrees require a bound Workspace.");
        }
        if (selection == null && request.toolProfile() != null) {
            throw new ManagedAgentException(400, "invalid_tool_profile",
                    "A requested tool profile requires a bound Workspace.");
        }
        if (selection == null && request.environment() != null
                && !(request.environment().isObject() && request.environment().isEmpty())) {
            throw new ManagedAgentException(400, "unsupported_feature",
                    "Shell environment variables require a bound Workspace.");
        }
        CommandAdmission admission = selection == null
                ? service.createSession(tenant.tenantId(), tenant.requireActorId(),
                        idempotencyKey, request.agentId(),
                        request.agentRevision(), null, request.metadata(),
                        request.input(), SessionModelConfig.parse(request.modelConfig()),
                        request.memoryStoreId(), request.askUserQuestionEnabled(), request.additionalInstructions(),
                        request.disabledSkills())
                : service.createWorkspaceSession(tenant.tenantId(), tenant.requireActorId(), idempotencyKey,
                        request.agentId(), request.agentRevision(), null, request.metadata(), request.input(),
                        selection, null, null, request.skills(), null, request.extensionPins(), worktree,
                        SessionModelConfig.parse(request.modelConfig()),
                        request.memoryStoreId(), request.toolProfile(), null, null,
                        request.askUserQuestionEnabled(), request.environment(), request.additionalInstructions(),
                        request.disabledSkills());
        PublicSession session = service.getPublicSession(tenant.tenantId(),
                tenant.actorId(), admission.sessionId());
        return ResponseEntity.status(HttpStatus.ACCEPTED)
                .header("X-Qwen-Idempotent-Replay",
                        Boolean.toString(admission.replayed()))
                .body(session);
    }

    @GetMapping
    public PublicList<PublicSession> list(TenantContext tenant,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit,
            @RequestParam(name = "archive_state", required = false) String archiveState,
            @RequestParam(name = "title_query", required = false) String titleQuery) {
        return service.listPublicSessions(tenant.tenantId(), tenant.actorId(),
                cursor, limit, archiveState, titleQuery);
    }

    @GetMapping("/{sessionId}")
    public PublicSession get(TenantContext tenant,
            @PathVariable String sessionId) {
        return service.getPublicSession(tenant.tenantId(),
                tenant.actorId(), sessionId);
    }

    @GetMapping("/{sessionId}/environment")
    public ResponseEntity<PublicShellEnvironment> shellEnvironment(TenantContext tenant,
            @PathVariable String sessionId) {
        return shellEnvironment(sessionId, shellEnvironments.get(tenant.tenantId(), tenant.actorId(), sessionId));
    }

    @PutMapping("/{sessionId}/environment")
    public ResponseEntity<PublicShellEnvironment> replaceShellEnvironment(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody UpdateShellEnvironmentRequest request) {
        return shellEnvironment(sessionId, shellEnvironments.replace(tenant.tenantId(), tenant.requireActorId(),
                sessionId, idempotencyKey, request.expectedRevision(), request.environment()));
    }

    private static ResponseEntity<PublicShellEnvironment> shellEnvironment(String sessionId,
            SessionEnvironment environment) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new PublicShellEnvironment(
                "agent.session.environment", sessionId, environment.revision(), environment.values()));
    }

    @GetMapping("/{sessionId}/instructions")
    public ResponseEntity<PublicHostInstructions> hostInstructions(TenantContext tenant,
            @PathVariable String sessionId) {
        return hostInstructions(sessionId, hostInstructions.get(tenant.tenantId(), tenant.actorId(), sessionId));
    }

    @PutMapping("/{sessionId}/instructions")
    public ResponseEntity<PublicHostInstructions> replaceHostInstructions(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody UpdateHostInstructionsRequest request) {
        return hostInstructions(sessionId, hostInstructions.replace(tenant.tenantId(), tenant.requireActorId(),
                sessionId, idempotencyKey, request.expectedRevision(), request.additionalInstructions()));
    }

    private static ResponseEntity<PublicHostInstructions> hostInstructions(String sessionId,
            SessionInstructions instructions) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new PublicHostInstructions(
                "agent.session.instructions", sessionId, instructions.revision(), instructions.text()));
    }

    @GetMapping("/{sessionId}/disabled-skills")
    public ResponseEntity<PublicDisabledSkills> disabledSkills(TenantContext tenant,
            @PathVariable String sessionId) {
        return disabledSkills(sessionId, disabledSkills.get(tenant.tenantId(), tenant.actorId(), sessionId));
    }

    @PutMapping("/{sessionId}/disabled-skills")
    public ResponseEntity<PublicDisabledSkills> replaceDisabledSkills(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody UpdateDisabledSkillsRequest request) {
        return disabledSkills(sessionId, disabledSkills.replace(tenant.tenantId(), tenant.requireActorId(),
                sessionId, idempotencyKey, request.expectedRevision(), request.disabledSkills()));
    }

    private static ResponseEntity<PublicDisabledSkills> disabledSkills(String sessionId,
            SessionDisabledSkills skills) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new PublicDisabledSkills(
                "agent.session.disabled_skills", sessionId, skills.revision(), skills.names()));
    }

    @GetMapping("/{sessionId}/recovery")
    public ResponseEntity<SessionRecovery> recovery(TenantContext tenant,
            @PathVariable String sessionId) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(recovery.query(tenant.tenantId(), tenant.actorId(), sessionId));
    }

    @PostMapping("/{sessionId}/recovery/recheck")
    public ResponseEntity<SessionRecovery> recheckRecovery(TenantContext tenant,
            @PathVariable String sessionId,
            @Valid @RequestBody RecoveryRecheckRequest request) {
        return ResponseEntity.accepted().body(recovery.recheck(tenant.tenantId(),
                tenant.actorId(), sessionId, request.turnId()));
    }

    @PostMapping("/{sessionId}/recovery/confirm-reattach")
    public ResponseEntity<ExternalReattachResult> confirmExternalReattach(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody(required = false) ConfirmExternalReattachRequest request) {
        if (externalOwnerRecovery == null) {
            throw new ManagedAgentException(409, "external_owner_recovery_unavailable",
                    "Owner-confirmed external recovery is unavailable.");
        }
        ExternalReattachResult result = externalOwnerRecovery.confirmReattach(
                tenant.tenantId(), tenant.actorId(), sessionId, idempotencyKey,
                request == null ? null : request.reason());
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .header("X-Qwen-Idempotent-Replay", Boolean.toString(result.replayed()))
                .body(result);
    }

    @PostMapping("/{sessionId}/runtime/retry")
    public CompletionStage<ResponseEntity<Void>> retryInitialWorkspaceRuntime(TenantContext tenant,
            @PathVariable String sessionId) {
        return service.retryInitialWorkspaceRuntime(tenant.tenantId(), tenant.requireActorId(), sessionId)
                .thenApply(ignored -> ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build());
    }

    @PatchMapping("/{sessionId}")
    public ResponseEntity<PublicSession> rename(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody UpdateSessionRequest request) {
        return mutation(service.renameSession(tenant.tenantId(), tenant.actorId(),
                idempotencyKey, sessionId, request.title()));
    }

    @PostMapping("/{sessionId}/close")
    public ResponseEntity<PublicCommandOperation> close(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey) {
        return operation(tenant, idempotencyKey, sessionId,
                OperationKind.CLOSE);
    }

    @PostMapping("/{sessionId}/archive")
    public ResponseEntity<PublicCommandOperation> archive(
            TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey) {
        return operation(tenant, idempotencyKey, sessionId,
                OperationKind.ARCHIVE);
    }

    @PostMapping("/{sessionId}/unarchive")
    public ResponseEntity<PublicSession> unarchive(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey) {
        return mutation(service.unarchiveSession(tenant.tenantId(), tenant.actorId(),
                idempotencyKey, sessionId));
    }

    @DeleteMapping("/{sessionId}")
    public ResponseEntity<PublicCommandOperation> delete(
            TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey) {
        return operation(tenant, idempotencyKey, sessionId,
                OperationKind.DELETE);
    }

    @GetMapping("/{sessionId}/operations/{operationId}")
    public Object getOperation(TenantContext tenant,
            @PathVariable String sessionId,
            @PathVariable String operationId) {
        return lifecycle.getPublicOperation(tenant.tenantId(),
                tenant.actorId(), sessionId, operationId);
    }

    @PostMapping("/{sessionId}/compress")
    public ResponseEntity<PublicContextCompressionOperation> compress(
            TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody CompressSessionRequest request) {
        return ResponseEntity.accepted().body(compressions.admitPublic(tenant.tenantId(),
                tenant.actorId(), sessionId, idempotencyKey, request.expectedCompactionRevision()));
    }

    @PostMapping("/{sessionId}/events")
    public ResponseEntity<CommandAdmission> postEvent(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody SessionEventRequest request) {
        CommandAdmission admission;
        if ("agent.session.input.message".equals(request.type())) {
            admission = service.submitTurn(tenant.tenantId(), tenant.actorId(),
                    idempotencyKey, sessionId, request.input(), request.environment(), request.additionalInstructions(),
                    request.disabledSkills());
        } else if (request.environment() != null) {
            throw new ManagedAgentException(400, "invalid_request",
                    "Only an input message accepts Shell environment variables.");
        } else if (request.additionalInstructions() != null) {
            throw new ManagedAgentException(400, "invalid_request",
                    "Only an input message accepts additional instructions.");
        } else if (request.disabledSkills() != null) {
            throw new ManagedAgentException(400, "invalid_request",
                    "Only an input message accepts disabled Skills.");
        } else if ("agent.session.cancel".equals(request.type())) {
            if (request.turnId() == null || request.turnId().isBlank()) {
                throw new ManagedAgentException(400,
                        "turn_id_required",
                        "Cancellation requires turn_id.");
            }
            admission = service.cancelTurn(tenant.tenantId(), tenant.actorId(),
                    idempotencyKey, sessionId, request.turnId());
        } else {
            throw new ManagedAgentException(400,
                    "unsupported_event",
                    "Phase 1 accepts input message and cancellation events.");
        }
        return ResponseEntity.accepted().body(admission);
    }

    @GetMapping(value = "/{sessionId}/events",
            produces = {MediaType.APPLICATION_JSON_VALUE,
                    MediaType.TEXT_EVENT_STREAM_VALUE})
    public Object events(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(defaultValue = "false") boolean stream,
            @RequestParam(defaultValue = "0") long after,
            @RequestParam(defaultValue = "100") int limit,
            @RequestHeader(value = "Last-Event-ID", required = false)
                    String lastEventId,
            @RequestHeader(value = HttpHeaders.ACCEPT, required = false)
                    String accept) {
        long cursor = parseSequence(lastEventId, after);
        boolean wantsStream = stream || (accept != null
                && accept.contains(MediaType.TEXT_EVENT_STREAM_VALUE));
        if (wantsStream) {
            return streams.publicStream(tenant.tenantId(), tenant.actorId(),
                    sessionId, cursor);
        }
        return service.publicEvents(tenant.tenantId(), tenant.actorId(),
                sessionId, cursor, limit);
    }

    @GetMapping("/{sessionId}/items")
    public PublicItemList items(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(defaultValue = "0") String after,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit) {
        long sequence = 0;
        if (cursor == null && after.matches("-?[0-9]+")) {
            try {
                sequence = Long.parseLong(after);
            } catch (NumberFormatException error) {
                throw new ManagedAgentException(
                        400,
                        "invalid_event_cursor",
                        "Item sequence is invalid.");
            }
        } else if (cursor == null) {
            cursor = after;
        }
        return service.listPublicItems(tenant.tenantId(), tenant.actorId(), sessionId, cursor, sequence, limit);
    }

    @GetMapping("/{sessionId}/turns")
    public PublicList<PublicTurn> turns(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit) {
        return service.listPublicTurns(tenant.tenantId(), tenant.actorId(),
                sessionId, cursor, limit);
    }

    @GetMapping("/{sessionId}/turns/{turnId}")
    public PublicTurn turn(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String turnId) {
        return service.getPublicTurn(tenant.tenantId(), tenant.actorId(),
                sessionId, turnId);
    }

    @GetMapping("/{sessionId}/tasks")
    public PublicList<PublicTask> tasks(TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit) {
        return tasks.listPublicTasks(tenant.tenantId(), tenant.actorId(),
                sessionId, cursor, limit);
    }

    @GetMapping("/{sessionId}/tasks/{taskId}")
    public PublicTask task(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String taskId) {
        return tasks.getPublicTask(tenant.tenantId(), tenant.actorId(),
                sessionId, taskId);
    }

    @GetMapping("/{sessionId}/tasks/{taskId}/events")
    public PublicList<PublicTaskEvent> taskEvents(TenantContext tenant,
            @PathVariable String sessionId, @PathVariable String taskId,
            @RequestParam(required = false) String after,
            @RequestParam(defaultValue = "20") int limit) {
        return tasks.listPublicTaskEvents(tenant.tenantId(), tenant.actorId(),
                sessionId, taskId, after, limit);
    }

    @PostMapping("/{sessionId}/tasks/{taskId}/cancel")
    public ResponseEntity<PublicCommandOperation> cancelTask(
            TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String taskId,
            @RequestHeader("Idempotency-Key") String idempotencyKey) {
        return ResponseEntity.accepted().body(taskCancels.cancelPublic(
                tenant.tenantId(), tenant.actorId(), idempotencyKey,
                sessionId, taskId));
    }

    private static long parseSequence(String header, long fallback) {
        if (StringUtils.isBlank(header)) {
            return fallback;
        }
        try {
            long value = Long.parseLong(header);
            if (value < 0) {
                throw new NumberFormatException();
            }
            return value;
        } catch (NumberFormatException error) {
            throw new ManagedAgentException(400,
                    "invalid_event_cursor", "Last-Event-ID is invalid.");
        }
    }

    private ResponseEntity<PublicCommandOperation> operation(
            TenantContext tenant, String idempotencyKey, String sessionId,
            OperationKind kind) {
        return ResponseEntity.accepted().body(lifecycle.admitPublic(
                tenant.tenantId(), tenant.actorId(), idempotencyKey,
                sessionId, kind));
    }

    private static ResponseEntity<PublicSession> mutation(
            SessionMutationResult<PublicSession> result) {
        return ResponseEntity.ok()
                .header("X-Qwen-Idempotent-Replay",
                        Boolean.toString(result.replayed()))
                .body(result.body());
    }
}
