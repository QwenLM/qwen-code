package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrPreview;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.BindSessionPrCommand;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.CredentialStatusResponse;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService.SessionPrsResponse;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

/**
 * WebShell and internal Harness routes for Managed Agent shared GitHub PR support
 * (Slice 1 session PR bindings + Slice 2 read-only Workspace PR browsing and refresh).
 */
@RestController
public class ManagedGitHubPrController {
    private static final String WEB_SHELL_BASE = "/api/agent/web-shell/v1";

    private final ManagedGitHubPrService service;

    private final ManagedGitHubPrPreview preview;

    public ManagedGitHubPrController(ManagedGitHubPrService service, ManagedGitHubPrPreview preview) {
        this.service = service;
        this.preview = preview;
    }

    @PostMapping(WEB_SHELL_BASE + "/workspaces/github/prs/preview")
    public Map<String, Object> preview(TenantContext tenant, @RequestBody Map<String, Object> request,
            HttpServletResponse response) {
        return readPreview(tenant, request, response, false);
    }

    @PostMapping(WEB_SHELL_BASE + "/workspaces/github/prs/preview-checks")
    public Map<String, Object> previewChecks(TenantContext tenant, @RequestBody Map<String, Object> request,
            HttpServletResponse response) {
        return readPreview(tenant, request, response, true);
    }

    private Map<String, Object> readPreview(TenantContext tenant, Map<String, Object> request,
            HttpServletResponse response, boolean detail) {
        response.setHeader("Cache-Control", "no-store");
        String actor = tenant.requireActorId();
        String workspace = request.get("workspaceId") instanceof String id ? id : null;
        try {
            service.requireReadableWorkspace(tenant.tenantId(), actor, workspace);
        } catch (RuntimeException denied) {
            preview.revoke(tenant.tenantId(), actor, workspace);
            throw denied;
        }
        return preview.read(tenant.tenantId(), actor, request, detail);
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
}
