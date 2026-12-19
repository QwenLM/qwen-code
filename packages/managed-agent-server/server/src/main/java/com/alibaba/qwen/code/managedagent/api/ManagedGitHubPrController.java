package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.BindSessionPrCommand;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.CredentialStatusResponse;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.InternalCreatedPr;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.SessionPrsResponse;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Map;

/**
 * WebShell and internal Harness routes for Managed Agent shared GitHub PR support
 * (Slice 1 session PR bindings + Slice 2 read-only Workspace PR browsing and refresh).
 */
@RestController
public class ManagedGitHubPrController {
    private static final String WEB_SHELL_BASE = "/api/agent/web-shell/v1";
    private static final String INTERNAL_STORE_BASE =
            "/internal/managed-session-store/v1/sessions/{sessionId}";

    private final ManagedGitHubPrService service;

    public ManagedGitHubPrController(ManagedGitHubPrService service) {
        this.service = service;
    }

    public record BindRequest(
            String sessionId,
            String ref,
            Integer number,
            String url,
            String state,
            String headRefName,
            String baseRefName,
            Boolean isDraft,
            String role) {
    }

    public record UnbindRequest(String sessionId, int number, String url) {
    }

    public record RefreshRequest(String sessionId) {
    }

    public record ListWorkspacePrsRequest(
            String workspaceId,
            String cwdRelative,
            String state,
            String author,
            String search,
            Integer limit) {
    }

    public record ResolveWorkspacePrRequest(
            String workspaceId,
            String cwdRelative,
            String ref) {
    }

    public record ListWorkspacePrFilesRequest(
            String workspaceId,
            String cwdRelative,
            int number) {
    }

    public record CredentialStatusRequest(String workspaceId) {
    }

    public record SetCredentialRequest(
            String workspaceId,
            String token,
            String host,
            boolean clear) {
    }

    public record InternalRecordPrsRequest(
            String workspaceId,
            String writerId,
            long writerGeneration,
            List<InternalCreatedPr> prs) {
    }

    @PostMapping(WEB_SHELL_BASE + "/sessions/prs/bind")
    public SessionPrsResponse bindSessionPr(TenantContext tenant, @RequestBody BindRequest request) {
        return service.bindSessionPr(
                tenant.tenantId(),
                tenant.requireActorId(),
                new BindSessionPrCommand(
                        request.sessionId(),
                        request.ref(),
                        request.number(),
                        request.url(),
                        request.state(),
                        request.headRefName(),
                        request.baseRefName(),
                        request.isDraft(),
                        request.role()));
    }

    @PostMapping(WEB_SHELL_BASE + "/sessions/prs/unbind")
    public SessionPrsResponse unbindSessionPr(TenantContext tenant, @RequestBody UnbindRequest request) {
        return service.unbindSessionPr(
                tenant.tenantId(),
                tenant.requireActorId(),
                request.sessionId(),
                request.number(),
                request.url());
    }

    @PostMapping(WEB_SHELL_BASE + "/sessions/prs/refresh")
    public SessionPrsResponse refreshSessionPrs(TenantContext tenant, @RequestBody RefreshRequest request) {
        return service.refreshSessionPrs(
                tenant.tenantId(),
                tenant.requireActorId(),
                request.sessionId());
    }

    @PostMapping(WEB_SHELL_BASE + "/workspaces/github/prs/list")
    public Map<String, Object> listWorkspacePrs(TenantContext tenant, @RequestBody ListWorkspacePrsRequest request) {
        return service.listWorkspacePrs(
                tenant.tenantId(),
                tenant.requireActorId(),
                request.workspaceId(),
                request.cwdRelative(),
                request.state(),
                request.author(),
                request.search(),
                request.limit());
    }

    @PostMapping(WEB_SHELL_BASE + "/workspaces/github/prs/resolve")
    public Map<String, Object> resolveWorkspacePr(
            TenantContext tenant, @RequestBody ResolveWorkspacePrRequest request) {
        return service.resolveWorkspacePr(
                tenant.tenantId(),
                tenant.requireActorId(),
                request.workspaceId(),
                request.cwdRelative(),
                request.ref());
    }

    @PostMapping(WEB_SHELL_BASE + "/workspaces/github/prs/files")
    public Map<String, Object> listWorkspacePrFiles(
            TenantContext tenant, @RequestBody ListWorkspacePrFilesRequest request) {
        return service.listWorkspacePrFiles(
                tenant.tenantId(),
                tenant.requireActorId(),
                request.workspaceId(),
                request.cwdRelative(),
                request.number());
    }

    @PostMapping(WEB_SHELL_BASE + "/workspaces/github/credentials/status")
    public CredentialStatusResponse credentialStatus(
            TenantContext tenant, @RequestBody CredentialStatusRequest request) {
        return service.getCredentialStatus(
                tenant.tenantId(),
                tenant.requireActorId(),
                request.workspaceId());
    }

    @PostMapping(WEB_SHELL_BASE + "/workspaces/github/credentials/set")
    public CredentialStatusResponse setCredential(
            TenantContext tenant, @RequestBody SetCredentialRequest request) {
        return service.setWorkspaceCredential(
                tenant.tenantId(),
                tenant.requireActorId(),
                request.workspaceId(),
                request.token(),
                request.host(),
                request.clear());
    }

    @PostMapping(INTERNAL_STORE_BASE + "/prs:record")
    public SessionPrsResponse recordCreatedPrsInternal(
            TenantContext tenant,
            @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestBody InternalRecordPrsRequest request) {
        return service.recordCreatedPrsInternal(
                tenant.tenantId(),
                sessionId,
                writerToken,
                request.workspaceId(),
                request.writerId(),
                request.writerGeneration(),
                request.prs());
    }
}
