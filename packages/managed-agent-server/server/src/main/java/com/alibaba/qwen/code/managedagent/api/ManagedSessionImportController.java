package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.PublicCreateRequest;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.PublicImport;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.PublicProgress;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.PublicStartPart;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.PublicStartRequest;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.PublicUploadPlan;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.PublicUploadUrl;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.PublicUploadUrlsRequest;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.WebShellCreateRequest;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.WebShellImport;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.WebShellImportRequest;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.WebShellProgress;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.WebShellStartPart;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.WebShellStartRequest;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.WebShellUploadPlan;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.WebShellUploadUrl;
import com.alibaba.qwen.code.managedagent.model.SessionImportApiModels.WebShellUploadUrlsRequest;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.SessionImportService;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.ImportView;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.InitiateRequest;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.ProgressView;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.StartPart;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.StartRequest;
import com.alibaba.qwen.code.managedagent.session.SessionImportService.UploadPlan;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.lang.Nullable;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

/**
 * Public ({@code /v1/agents/session-imports}) and WebShell
 * ({@code /api/agent/web-shell/v1/session-imports/*}) HTTP surfaces for cloud-native JSONL
 * Session import.
 */
@RestController
public class ManagedSessionImportController {
    private static final String PUBLIC_BASE = "/v1/agents/session-imports";
    private static final String WEBSHELL_BASE = "/api/agent/web-shell/v1/session-imports";

    private final SessionImportService service;

    public ManagedSessionImportController(SessionImportService service) {
        this.service = service;
    }

    @PostMapping(PUBLIC_BASE)
    public ResponseEntity<PublicImport> create(
            TenantContext tenant,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody PublicCreateRequest request) {
        String actor = tenant.requireActorId();
        WorkspaceSelection workspace = parseWorkspace(request.workspace(), false);
        var initiated = service.initiate(tenant.tenantId(), actor, idempotencyKey, new InitiateRequest(
                request.agentId(),
                request.agentRevision(),
                request.title(),
                workspace,
                request.modelId(),
                request.approvalMode(),
                request.sourceFormat(),
                request.expectedBytes(),
                request.expectedSha256(),
                request.hotContextMode()));
        return noStoreOk(toPublicImport(initiated.view()));
    }

    @PostMapping(PUBLIC_BASE + "/{importId}/upload-urls")
    public ResponseEntity<PublicUploadPlan> uploadUrls(
            TenantContext tenant,
            @PathVariable String importId,
            @Valid @RequestBody PublicUploadUrlsRequest request) {
        String actor = tenant.requireActorId();
        UploadPlan plan = service.refreshUploadUrls(tenant.tenantId(), actor, importId, request.partNumbers());
        return noStoreOk(toPublicUploadPlan(plan));
    }

    @PostMapping(PUBLIC_BASE + "/{importId}/start")
    public ResponseEntity<PublicImport> start(
            TenantContext tenant,
            @PathVariable String importId,
            @RequestBody(required = false) @Valid PublicStartRequest request) {
        String actor = tenant.requireActorId();
        StartRequest startRequest = toStartRequest(request);
        var started = service.start(tenant.tenantId(), actor, importId, startRequest);
        return noStoreAccepted(toPublicImport(started.view()));
    }

    @GetMapping(PUBLIC_BASE + "/{importId}")
    public ResponseEntity<PublicImport> get(
            TenantContext tenant,
            @PathVariable String importId) {
        String actor = tenant.requireActorId();
        return noStoreOk(toPublicImport(service.get(tenant.tenantId(), actor, importId)));
    }

    @PostMapping(PUBLIC_BASE + "/{importId}/cancel")
    public ResponseEntity<PublicImport> cancel(
            TenantContext tenant,
            @PathVariable String importId) {
        String actor = tenant.requireActorId();
        return noStoreOk(toPublicImport(service.cancel(tenant.tenantId(), actor, importId)));
    }

    @PostMapping(WEBSHELL_BASE + "/create")
    public ResponseEntity<WebShellImport> webCreate(
            TenantContext tenant,
            @Valid @RequestBody WebShellCreateRequest request,
            HttpServletRequest httpRequest,
            HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        String actor = tenant.requireActorId();
        WorkspaceSelection workspace = parseWorkspace(request.workspace(), true);
        var initiated = service.initiate(tenant.tenantId(), actor, request.idempotencyKey(), new InitiateRequest(
                request.agentId(),
                request.agentRevision(),
                request.title(),
                workspace,
                request.modelId(),
                request.approvalMode(),
                request.sourceFormat(),
                request.expectedBytes(),
                request.expectedSha256(),
                request.hotContextMode()));
        return noStoreOk(toWebShellImport(initiated.view()));
    }

    @PostMapping(WEBSHELL_BASE + "/upload-urls")
    public ResponseEntity<WebShellUploadPlan> webUploadUrls(
            TenantContext tenant,
            @Valid @RequestBody WebShellUploadUrlsRequest request,
            HttpServletRequest httpRequest,
            HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        String actor = tenant.requireActorId();
        UploadPlan plan = service.refreshUploadUrls(
                tenant.tenantId(), actor, request.importId(), request.partNumbers());
        return noStoreOk(toWebShellUploadPlan(plan));
    }

    @PostMapping(WEBSHELL_BASE + "/start")
    public ResponseEntity<WebShellImport> webStart(
            TenantContext tenant,
            @Valid @RequestBody WebShellStartRequest request,
            HttpServletRequest httpRequest,
            HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        String actor = tenant.requireActorId();
        var started = service.start(tenant.tenantId(), actor, request.importId(), toStartRequest(request));
        return noStoreAccepted(toWebShellImport(started.view()));
    }

    @PostMapping(WEBSHELL_BASE + "/get")
    public ResponseEntity<WebShellImport> webGet(
            TenantContext tenant,
            @Valid @RequestBody WebShellImportRequest request,
            HttpServletRequest httpRequest,
            HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        String actor = tenant.requireActorId();
        return noStoreOk(toWebShellImport(service.get(tenant.tenantId(), actor, request.importId())));
    }

    @PostMapping(WEBSHELL_BASE + "/cancel")
    public ResponseEntity<WebShellImport> webCancel(
            TenantContext tenant,
            @Valid @RequestBody WebShellImportRequest request,
            HttpServletRequest httpRequest,
            HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        String actor = tenant.requireActorId();
        return noStoreOk(toWebShellImport(service.cancel(tenant.tenantId(), actor, request.importId())));
    }

    @Nullable
    private static WorkspaceSelection parseWorkspace(@Nullable JsonNode workspace, boolean camelCase) {
        if (workspace == null) {
            return null;
        }
        if (workspace.isNull()) {
            throw new ManagedAgentException(400, "invalid_request", "Workspace cannot be null.");
        }
        return WorkspaceSelection.parse(workspace, camelCase);
    }

    @Nullable
    private static StartRequest toStartRequest(@Nullable PublicStartRequest request) {
        if (request == null) {
            return null;
        }
        List<StartPart> parts = request.parts() == null ? null : request.parts().stream()
                .map(ManagedSessionImportController::toStartPart)
                .toList();
        return new StartRequest(parts, request.sha256());
    }

    private static StartRequest toStartRequest(WebShellStartRequest request) {
        List<StartPart> parts = request.parts() == null ? null : request.parts().stream()
                .map(ManagedSessionImportController::toStartPart)
                .toList();
        return new StartRequest(parts, request.sha256());
    }

    private static StartPart toStartPart(PublicStartPart part) {
        return new StartPart(part.partNumber(), part.etag());
    }

    private static StartPart toStartPart(WebShellStartPart part) {
        return new StartPart(part.partNumber(), part.etag());
    }

    private static PublicImport toPublicImport(ImportView view) {
        return new PublicImport(
                view.importId(),
                view.state(),
                view.phase(),
                view.sessionId(),
                view.expiresAt(),
                view.upload() == null ? null : toPublicUploadPlan(view.upload()),
                view.progress() == null ? null : toPublicProgress(view.progress()),
                view.report(),
                view.failureCode(),
                view.failureMessage(),
                view.diagnostics());
    }

    private static PublicUploadPlan toPublicUploadPlan(UploadPlan plan) {
        List<PublicUploadUrl> urls = plan.urls().stream()
                .map(url -> new PublicUploadUrl(
                        url.partNumber(), url.url(), url.method(), url.headers(), url.expiresAt()))
                .toList();
        return new PublicUploadPlan(plan.mode(), plan.partSizeBytes(), plan.partCount(), urls);
    }

    private static PublicProgress toPublicProgress(ProgressView progress) {
        return new PublicProgress(
                progress.processedBytes(), progress.totalBytes(),
                progress.importedTurns(), progress.totalTurns());
    }

    private static WebShellImport toWebShellImport(ImportView view) {
        return new WebShellImport(
                view.importId(),
                view.state(),
                view.phase(),
                view.sessionId(),
                view.expiresAt(),
                view.upload() == null ? null : toWebShellUploadPlan(view.upload()),
                view.progress() == null ? null : toWebShellProgress(view.progress()),
                view.report(),
                view.failureCode(),
                view.failureMessage(),
                view.diagnostics());
    }

    private static WebShellUploadPlan toWebShellUploadPlan(UploadPlan plan) {
        List<WebShellUploadUrl> urls = plan.urls().stream()
                .map(url -> new WebShellUploadUrl(
                        url.partNumber(), url.url(), url.method(), url.headers(), url.expiresAt()))
                .toList();
        return new WebShellUploadPlan(plan.mode(), plan.partSizeBytes(), plan.partCount(), urls);
    }

    private static WebShellProgress toWebShellProgress(ProgressView progress) {
        return new WebShellProgress(
                progress.processedBytes(), progress.totalBytes(),
                progress.importedTurns(), progress.totalTurns());
    }

    private static <T> ResponseEntity<T> noStoreOk(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore().cachePrivate()).body(body);
    }

    private static <T> ResponseEntity<T> noStoreAccepted(T body) {
        return ResponseEntity.accepted().cacheControl(CacheControl.noStore().cachePrivate()).body(body);
    }
}
