package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ExternalReattachResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.SessionRecovery;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCancelRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellChangeModelRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellConfirmExternalReattachRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCreateRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellExportPage;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellExportRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellLifecycleRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellListRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellOperationRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellRecoveryRecheckRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellRenameRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellRenameResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSession;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionModels;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionModelsRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionOptions;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionOptionsRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionSearchRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionSearchResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellStreamRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSubmitRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTask;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTaskCancelRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTaskEvent;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTaskEventQueryRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTaskGetRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTaskPage;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTaskQueryRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTranscript;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellTranscriptRequest;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ContextCompressionService;
import com.alibaba.qwen.code.managedagent.session.ExternalOwnerRecoveryService;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedEventStreamService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskCancelService;
import com.alibaba.qwen.code.managedagent.session.ManagedTaskService;
import com.alibaba.qwen.code.managedagent.session.SessionLifecycleService;
import com.alibaba.qwen.code.managedagent.session.SessionRecoveryService;
import com.alibaba.qwen.code.managedagent.workspace.SessionWorktreeService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import java.util.List;

@RestController
@RequestMapping("/api/agent/web-shell/v1")
public class WebShellAgentController {
    private final ManagedAgentService service;
    private final ManagedActionService actions;
    private final ManagedEventStreamService streams;
    private final SessionLifecycleService lifecycle;
    private final ManagedTaskService tasks;
    private final ManagedTaskCancelService taskCancels;
    private final SessionRecoveryService recovery;
    private ContextCompressionService compressions;

    @Autowired
    void setCompressions(ContextCompressionService compressions) {
        this.compressions = compressions;
    }

    public WebShellAgentController(ManagedAgentService service, ManagedActionService actions,
            ManagedEventStreamService streams,
            SessionLifecycleService lifecycle, ManagedTaskService tasks,
            ManagedTaskCancelService taskCancels, SessionRecoveryService recovery) {
        this.service = service;
        this.actions = actions;
        this.streams = streams;
        this.lifecycle = lifecycle;
        this.tasks = tasks;
        this.taskCancels = taskCancels;
        this.recovery = recovery;
    }

    @PostMapping("/tasks/query")
    public WebShellTaskPage tasks(TenantContext tenant,
            @Valid @RequestBody WebShellTaskQueryRequest request) {
        return tasks.queryWebShellTasks(tenant.tenantId(), tenant.actorId(),
                request.sessionId(), request.cursor(),
                request.limit() == null ? 20 : request.limit());
    }

    @PostMapping("/tasks/get")
    public WebShellTask task(TenantContext tenant,
            @Valid @RequestBody WebShellTaskGetRequest request) {
        return tasks.getWebShellTask(tenant.tenantId(), tenant.actorId(),
                request.sessionId(), request.taskId());
    }

    @PostMapping("/tasks/events/query")
    public WebShellPage<WebShellTaskEvent> taskEvents(TenantContext tenant,
            @Valid @RequestBody WebShellTaskEventQueryRequest request) {
        return tasks.queryWebShellTaskEvents(tenant.tenantId(),
                tenant.actorId(), request.sessionId(), request.taskId(),
                request.after(),
                request.limit() == null ? 20 : request.limit());
    }

    @PostMapping("/tasks/cancel")
    public ResponseEntity<WebShellCommandOperation> cancelTask(
            TenantContext tenant,
            @Valid @RequestBody WebShellTaskCancelRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse,
                request.requestId());
        return ResponseEntity.accepted().body(taskCancels.cancelWebShell(
                tenant.tenantId(), tenant.actorId(), request.idempotencyKey(),
                request.sessionId(), request.taskId()));
    }

    @PostMapping("/sessions/query")
    public WebShellPage<WebShellSession> list(TenantContext tenant,
            @RequestBody WebShellListRequest request) {
        var page = service.listWebShellSessions(tenant.tenantId(),
                tenant.actorId(), request.cursor(), request.limit() == null ? 20
                        : request.limit(), request.archiveState(), request.titleQuery());
        return actions.withAttention(tenant.tenantId(), tenant.actorId(), page);
    }

    @PostMapping("/sessions/search")
    public WebShellSessionSearchResponse search(TenantContext tenant,
            @RequestBody WebShellSessionSearchRequest request) {
        return service.searchWebShellSessions(tenant.tenantId(),
                tenant.actorId(), request.query(), request.archiveState(),
                request.workspaceId(), request.unassignedOnly(),
                request.limit() == null ? 20 : request.limit());
    }

    @PostMapping("/sessions/export/query")
    public ApiModels.WebShellExportPage export(TenantContext tenant,
            @Valid @RequestBody ApiModels.WebShellExportRequest request) {
        return service.exportPage(tenant.tenantId(), tenant.actorId(), request.sessionId(),
                request.cursor(), request.limit() == null ? 100 : request.limit());
    }

    @PostMapping("/sessions/get")
    public WebShellSession get(TenantContext tenant,
            @Valid @RequestBody WebShellSessionRequest request) {
        return service.getWebShellSession(tenant.tenantId(),
                tenant.actorId(),
                request.sessionId());
    }

    @PostMapping("/sessions/title-history")
    public ResponseEntity<ApiModels.WebShellSessionTitleHistoryResponse> titleHistory(
            TenantContext tenant,
            @Valid @RequestBody WebShellSessionRequest request) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(service.getWebShellSessionTitleHistory(
                        tenant.tenantId(), tenant.actorId(), request.sessionId()));
    }

    @PostMapping("/session-recovery/query")
    public ResponseEntity<SessionRecovery> recovery(TenantContext tenant,
            @Valid @RequestBody WebShellSessionRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(recovery.query(tenant.tenantId(), tenant.actorId(), request.sessionId()));
    }

    @PostMapping("/session-recovery/recheck")
    public ResponseEntity<SessionRecovery> recheckRecovery(TenantContext tenant,
            @Valid @RequestBody WebShellRecoveryRecheckRequest request) {
        return ResponseEntity.accepted().body(recovery.recheck(tenant.tenantId(),
                tenant.actorId(), request.sessionId(), request.turnId()));
    }

    private ExternalOwnerRecoveryService externalOwnerRecovery;

    @Autowired(required = false)
    void setExternalOwnerRecovery(ExternalOwnerRecoveryService externalOwnerRecovery) {
        this.externalOwnerRecovery = externalOwnerRecovery;
    }

    @PostMapping("/session-recovery/confirm-reattach")
    public ResponseEntity<ExternalReattachResult> confirmExternalReattach(TenantContext tenant,
            @Valid @RequestBody WebShellConfirmExternalReattachRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        if (externalOwnerRecovery == null) {
            throw new ManagedAgentException(409, "external_owner_recovery_unavailable",
                    "Owner-confirmed external recovery is unavailable.");
        }
        ExternalReattachResult result = externalOwnerRecovery.confirmReattach(
                tenant.tenantId(), tenant.actorId(), request.sessionId(),
                request.idempotencyKey(), request.reason());
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .header("X-Qwen-Idempotent-Replay", Boolean.toString(result.replayed()))
                .body(result);
    }

    @PostMapping("/sessions/rename")
    public ResponseEntity<WebShellRenameResult> rename(TenantContext tenant,
            @Valid @RequestBody WebShellRenameRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        var result = service.renameSession(tenant.tenantId(), tenant.actorId(),
                request.idempotencyKey(), request.sessionId(), request.title());
        return ResponseEntity.ok().header("X-Qwen-Idempotent-Replay", Boolean.toString(result.replayed()))
                .body(new WebShellRenameResult(result.body().id(),
                        (String) result.body().metadata().get("title"), result.replayed()));
    }

    @PostMapping("/transcript/query")
    public WebShellTranscript transcript(TenantContext tenant,
            @Valid @RequestBody WebShellTranscriptRequest request) {
        return service.transcript(tenant.tenantId(), tenant.actorId(),
                request.sessionId(),
                request.cursor(),
                request.limit() == null ? 100 : request.limit());
    }

    @PostMapping("/transcript/items/query")
    public WebShellExportPage recentTranscriptItems(TenantContext tenant,
            @Valid @RequestBody WebShellExportRequest request) {
        return service.recentTranscriptItems(tenant.tenantId(), tenant.actorId(), request.sessionId(),
                request.cursor(), request.limit() == null ? 100 : request.limit());
    }

    @PostMapping(value = "/events/stream",
            produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter stream(TenantContext tenant,
            @Valid @RequestBody WebShellStreamRequest request) {
        long after = request.afterSequence() == null ? 0
                : request.afterSequence();
        return streams.webShellStream(tenant.tenantId(), tenant.actorId(),
                request.sessionId(),
                after);
    }

    @PostMapping("/sessions/compress")
    public ResponseEntity<ApiModels.WebShellContextCompressionOperation> compress(TenantContext tenant,
            @Valid @RequestBody ApiModels.WebShellContextCompressionRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        return ResponseEntity.accepted().body(compressions.admitWebShell(tenant.tenantId(),
                tenant.actorId(), request.sessionId(), request.idempotencyKey(), request.expectedCompactionRevision()));
    }

    @PostMapping("/sessions/create")
    public ResponseEntity<WebShellAdmission> create(TenantContext tenant,
            @Valid @RequestBody WebShellCreateRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse,
                request.requestId());
        WorkspaceSelection selection = null;
        if (request.workspace() != null) {
            if (request.workspace().isNull()) {
                throw new ManagedAgentException(400,
                        "invalid_request", "Workspace cannot be null.");
            }
            selection = WorkspaceSelection.parse(request.workspace(), true);
            tenant.requireActorId();
        }
        if (selection == null && (request.approvalMode() != null || request.planMode() != null)) {
            throw WorkspaceToolProfiles.unsupportedApprovalMode(
                    "Approval mode selection requires a bound Workspace.", List.of());
        }
        if (selection == null && (request.modelId() != null || request.reasoningEffort() != null)) {
            throw new ManagedAgentException(400, "unsupported_feature",
                    "Model selection requires a bound Workspace.");
        }
        if (selection == null && request.skills() != null && !request.skills().isEmpty()) {
            throw new ManagedAgentException(400, "unsupported_feature",
                    "Session Skills require a bound Workspace.");
        }
        if (selection == null && request.extensionPins() != null) {
            throw new ManagedAgentException(400, "unsupported_feature", "Extension packages require a bound Workspace.");
        }
        var worktree = SessionWorktreeService.parse(request.worktree(), true);
        if (selection == null && worktree != null) {
            throw new ManagedAgentException(400, "unsupported_feature", "Session worktrees require a bound Workspace.");
        }
        if (selection == null && request.toolProfile() != null) {
            throw new ManagedAgentException(400, "invalid_tool_profile",
                    "A requested tool profile requires a bound Workspace.");
        }
        // The WebShell handlers forward no metadata at all (null in its
        // slot): whatever the client sends is accepted and ignored, so no
        // clientId-only contract is asserted here and immediately
        // discarded. The Session title travels in the title field.
        WebShellAdmission admission = webShell(selection == null
                ? service.createSession(tenant.tenantId(), tenant.requireActorId(),
                        request.idempotencyKey(), request.agentId(), null,
                        request.title(), null, request.input(),
                        SessionModelConfig.parse(request.modelConfig()), request.memoryStoreId(),
                        request.askUserQuestionEnabled())
                : service.createWorkspaceSession(tenant.tenantId(), tenant.requireActorId(), request.idempotencyKey(),
                        request.agentId(), null, request.title(), null, request.input(), selection,
                        request.approvalMode(), request.planMode(), request.skills(), request.modelId(), request.extensionPins(), worktree,
                        SessionModelConfig.parse(request.modelConfig()),
                        request.memoryStoreId(), request.toolProfile(), null, request.reasoningEffort(),
                        request.askUserQuestionEnabled(), null, null, null));
        return ResponseEntity.accepted().body(admission);
    }

    @PostMapping("/session-options/query")
    public ResponseEntity<WebShellSessionOptions> sessionOptions(TenantContext tenant,
            @Valid @RequestBody WebShellSessionOptionsRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(service.queryWebShellSessionOptions(tenant.tenantId(),
                        tenant.requireActorId(), request.agentId(), request.workspaceId()));
    }

    @PostMapping("/turns/submit")
    public ResponseEntity<WebShellAdmission> submit(TenantContext tenant,
            @Valid @RequestBody WebShellSubmitRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse,
                request.requestId());
        WebShellAdmission admission = webShell(service.submitTurn(
                tenant.tenantId(), tenant.actorId(),
                request.idempotencyKey(), request.sessionId(),
                request.input()));
        return ResponseEntity.accepted().body(admission);
    }

    @PostMapping("/turns/cancel")
    public ResponseEntity<WebShellAdmission> cancel(TenantContext tenant,
            @Valid @RequestBody WebShellCancelRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse,
                request.requestId());
        WebShellAdmission admission = webShell(service.cancelTurn(
                tenant.tenantId(), tenant.actorId(),
                request.idempotencyKey(), request.sessionId(),
                request.turnId()));
        return ResponseEntity.accepted().body(admission);
    }

    @PostMapping("/sessions/close")
    public ResponseEntity<WebShellCommandOperation> close(
            TenantContext tenant,
            @Valid @RequestBody WebShellLifecycleRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        return operation(tenant, request, OperationKind.CLOSE);
    }

    @PostMapping("/sessions/archive")
    public ResponseEntity<WebShellCommandOperation> archive(
            TenantContext tenant,
            @Valid @RequestBody WebShellLifecycleRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        return operation(tenant, request, OperationKind.ARCHIVE);
    }

    @PostMapping("/sessions/delete")
    public ResponseEntity<WebShellCommandOperation> delete(
            TenantContext tenant,
            @Valid @RequestBody WebShellLifecycleRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        return operation(tenant, request, OperationKind.DELETE);
    }

    @PostMapping("/sessions/unarchive")
    public ResponseEntity<WebShellSession> unarchive(TenantContext tenant,
            @Valid @RequestBody WebShellLifecycleRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        var result = service.unarchiveWebShellSession(tenant.tenantId(), tenant.actorId(),
                request.idempotencyKey(), request.sessionId());
        return ResponseEntity.ok().header("X-Qwen-Idempotent-Replay", Boolean.toString(result.replayed()))
                .body(result.body());
    }

    @PostMapping("/operations/query")
    public Object queryOperation(TenantContext tenant,
            @Valid @RequestBody WebShellOperationRequest request) {
        return lifecycle.getWebShellOperation(tenant.tenantId(),
                tenant.actorId(), request.sessionId(), request.operationId());
    }

    @PostMapping("/session-approval/query")
    public ApiModels.WebShellSessionApproval querySessionApproval(TenantContext tenant,
            @Valid @RequestBody ApiModels.WebShellSessionApprovalRequest request) {
        return service.queryWebShellSessionApproval(tenant.tenantId(), tenant.actorId(), request.sessionId());
    }

    @PostMapping("/session-approval/change")
    public ApiModels.WebShellApprovalChangeResult changeSessionApproval(TenantContext tenant,
            @Valid @RequestBody ApiModels.WebShellChangeApprovalRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        return service.changeWebShellSessionApproval(tenant.tenantId(), tenant.actorId(), request.sessionId(),
                request.idempotencyKey(), request.approvalMode(), request.expectedRevision(), request.planMode(), request.permissionRules());
    }

    @PostMapping("/session-models/query")
    public WebShellSessionModels querySessionModels(TenantContext tenant,
            @Valid @RequestBody WebShellSessionModelsRequest request) {
        return service.queryWebShellSessionModels(tenant.tenantId(), tenant.actorId(), request.sessionId());
    }

    @PostMapping("/session-models/change")
    public WebShellModelChangeResult changeSessionModel(TenantContext tenant,
            @Valid @RequestBody WebShellChangeModelRequest request,
            HttpServletRequest httpRequest, HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        return service.changeWebShellSessionModel(tenant.tenantId(), tenant.actorId(), request.sessionId(),
                request.idempotencyKey(), request.modelId(), request.expectedRevision(),
                request.reasoningEffort());
    }

    private ResponseEntity<WebShellCommandOperation> operation(
            TenantContext tenant, WebShellLifecycleRequest request,
            OperationKind kind) {
        return ResponseEntity.accepted().body(lifecycle.admitWebShell(
                tenant.tenantId(), tenant.actorId(),
                request.idempotencyKey(), request.sessionId(), kind));
    }

    private static WebShellAdmission webShell(CommandAdmission admission) {
        return new WebShellAdmission(admission.sessionId(),
                admission.turnId(), admission.status(),
                admission.replayed(), admission.operationId(),
                admission.admissionStage(), admission.deliveryState());
    }
}
