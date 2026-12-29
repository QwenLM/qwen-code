package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitCapabilities;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrPreview;
import com.alibaba.qwen.code.managedagent.github.ManagedGitHubPrService;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCreationStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.WorkspaceSummary;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.WorkspaceDiscoveryService;
import com.alibaba.qwen.code.managedagent.workspace.WorkspaceDiscoveryService.WorkspacePage;
import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Locale;

@RestController
public class WorkspaceDiscoveryController {
    private final WorkspaceDiscoveryService service;
    private final WorkspaceCreationStore creation;
    private final ManagedAgentSettings settings;
    private final ManagedArtifactReader artifacts;
    private ManagedGitHubPrPreview preview;
    private ManagedGitHubPrService github;
    private WorkspaceGitCapabilities gitCapabilities;

    @Autowired(required = false)
    public void configureGitCapabilities(WorkspaceGitCapabilities value) {
        gitCapabilities = value;
    }

    @Autowired
    public void configureGitHub(ManagedGitHubPrService value) {
        github = value;
    }

    @Autowired
    public void configurePreview(ManagedGitHubPrPreview value) {
        preview = value;
    }

    public WorkspaceDiscoveryController(WorkspaceDiscoveryService service, WorkspaceCreationStore creation,
            ManagedAgentSettings settings, ManagedArtifactReader artifacts) {
        this.service = service;
        this.creation = creation;
        this.settings = settings;
        this.artifacts = artifacts;
    }

    @GetMapping("/v1/agents/workspaces")
    public ResponseEntity<PublicPage> publicList(TenantContext tenant,
            @RequestParam(required = false) String cursor,
            @RequestParam(required = false) Integer limit) {
        WorkspacePage page = service.list(tenant.tenantId(),
                tenant.requireActorId(), cursor, limit);
        return noStore(new PublicPage("list", page.data().stream()
                .map(WorkspaceDiscoveryController::publicItem).toList(),
                page.defaultWorkspace() == null ? null
                        : publicItem(page.defaultWorkspace()),
                page.hasMore(), page.nextCursor(),
                new PublicCapabilities(true, false)));
    }

    @GetMapping("/v1/agents/workspaces/{workspaceId}")
    public ResponseEntity<PublicItem> publicGet(TenantContext tenant,
            @PathVariable String workspaceId) {
        return noStore(publicItem(service.get(tenant.tenantId(),
                tenant.requireActorId(), workspaceId)));
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/query")
    public ResponseEntity<WebShellPage> webShellList(TenantContext tenant,
            @RequestBody QueryRequest request) {
        WorkspacePage page = service.list(tenant.tenantId(),
                tenant.requireActorId(), request.cursor(), request.limit());
        boolean previewAvailable = preview != null && preview.available();
        Integer previewCache = previewAvailable && preview.previewCacheAvailable() ? 1 : null;
        var projected = page.data().stream().map(item -> webShellItem(tenant, item)).toList();
        WorkspaceSummary defaultWorkspace = page.defaultWorkspace() == null ? null
                : projected.stream().filter(item -> item.workspaceId().equals(page.defaultWorkspace().workspaceId()))
                        .findFirst().orElseGet(() -> webShellItem(tenant, page.defaultWorkspace()));
        return noStore(new WebShellPage(projected, defaultWorkspace, page.hasMore(), page.nextCursor(),
                new WebShellCapabilities(true, false, creation.enabled(), true,
                        creation.directorySelectionEnabled(), creation.localDirectoryImportEnabled(),
                        settings.getArtifacts().isEnabled() && artifacts.supported(),
                        previewAvailable ? 1 : null,
                        previewCache,
                        github != null && github.listCacheAvailable() ? 1 : null)));
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/get")
    public ResponseEntity<WorkspaceSummary> webShellGet(TenantContext tenant,
            @Valid @RequestBody GetRequest request) {
        return noStore(webShellItem(tenant, service.get(tenant.tenantId(),
                tenant.requireActorId(), request.workspaceId())));
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/create")
    public ResponseEntity<WorkspaceSummary> webShellCreate(TenantContext tenant,
            @Valid @RequestBody CreateRequest request) {
        return noStore(webShellItem(tenant, creation.create(tenant.tenantId(), tenant.requireActorId(),
                request.displayName(), request.idempotencyKey(), request.sourceWorkspaceId(), request.cwdRelative(),
                request.localPath())));
    }

    @PostMapping("/api/agent/web-shell/v1/workspaces/directories/query")
    public ResponseEntity<WorkspaceCreationStore.DirectoryPage> webShellDirectories(TenantContext tenant,
            @Valid @RequestBody DirectoryRequest request) {
        String actor = tenant.requireActorId();
        if (request.localPath() != null) {
            if (request.workspaceId() != null || request.cwdRelative() != null) {
                throw new ManagedAgentException(
                        400, "invalid_request",
                        "Local path and source Workspace must not be combined.");
            }
            return noStore(creation.localDirectories(request.localPath()));
        }
        if (request.workspaceId() == null || request.cwdRelative() == null) {
            throw new ManagedAgentException(
                    400, "invalid_request",
                    "Source Workspace and directory are required.");
        }
        return noStore(creation.directories(tenant.tenantId(), actor,
                request.workspaceId(), request.cwdRelative()));
    }

    public record CreateRequest(@NotBlank String displayName, @NotBlank String idempotencyKey,
            String sourceWorkspaceId, String cwdRelative, String localPath) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown Workspace creation field");
        }
    }

    public record DirectoryRequest(String workspaceId, String cwdRelative, String localPath) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) {
            throw new IllegalArgumentException("Unknown directory query field");
        }
    }

    private static PublicItem publicItem(WorkspaceSummary item) {
        return new PublicItem(item.workspaceId(), "agent.workspace",
                item.displayName(),
                item.state().toLowerCase(Locale.ROOT),
                item.canCreateSession());
    }

    private WorkspaceSummary webShellItem(TenantContext tenant, WorkspaceSummary item) {
        String state = item.state().toLowerCase(Locale.ROOT);
        List<String> operations = gitCapabilities == null || !"active".equals(state) ? List.of()
                : WorkspaceGitCapabilities.sanitize(() -> gitCapabilities.workspace(tenant.tenantId(),
                        tenant.requireActorId(), item.workspaceId(), item.defaultCwdRelative()));
        return new WorkspaceSummary(item.workspaceId(), item.displayName(), state,
                item.canCreateSession(), item.defaultCwdRelative(), item.canSelectDirectory(), operations);
    }

    private static <T> ResponseEntity<T> noStore(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(body);
    }

    public record QueryRequest(String cursor, Integer limit) {
    }

    public record GetRequest(@NotBlank String workspaceId) {
    }

    public record WebShellCapabilities(boolean workspaceBinding,
            boolean workspaceContext, boolean workspaceCreation, boolean approvalModeSelection,
            boolean workspaceDirectorySelection, boolean localDirectoryImport,
            boolean workspaceArtifactLibrary,
            @JsonInclude(JsonInclude.Include.NON_NULL) Integer githubPrCiPreview,
            @JsonInclude(JsonInclude.Include.NON_NULL) Integer githubPrPreviewCache,
            @JsonInclude(JsonInclude.Include.NON_NULL) Integer githubPrListCache) {
        public WebShellCapabilities(boolean workspaceBinding,
                boolean workspaceContext, boolean workspaceCreation, boolean approvalModeSelection,
                boolean workspaceDirectorySelection, boolean localDirectoryImport, boolean workspaceArtifactLibrary) {
            this(workspaceBinding, workspaceContext, workspaceCreation, approvalModeSelection,
                    workspaceDirectorySelection, localDirectoryImport, workspaceArtifactLibrary, null, null, null);
        }
        public WebShellCapabilities(boolean workspaceBinding,
                boolean workspaceContext, boolean workspaceCreation, boolean approvalModeSelection,
                boolean workspaceDirectorySelection, boolean localDirectoryImport) {
            this(workspaceBinding, workspaceContext, workspaceCreation, approvalModeSelection,
                    workspaceDirectorySelection, localDirectoryImport, false);
        }
        public WebShellCapabilities(boolean workspaceBinding,
                boolean workspaceContext, boolean workspaceCreation, boolean approvalModeSelection,
                boolean workspaceDirectorySelection) {
            this(workspaceBinding, workspaceContext, workspaceCreation, approvalModeSelection,
                    workspaceDirectorySelection, false);
        }
        public WebShellCapabilities(boolean workspaceBinding,
                boolean workspaceContext, boolean workspaceCreation, boolean approvalModeSelection) {
            this(workspaceBinding, workspaceContext, workspaceCreation, approvalModeSelection, false);
        }
        public WebShellCapabilities(boolean workspaceBinding,
                boolean workspaceContext, boolean workspaceCreation) {
            this(workspaceBinding, workspaceContext, workspaceCreation, false);
        }
    }

    public record WebShellPage(List<WorkspaceSummary> data,
            WorkspaceSummary defaultWorkspace, boolean hasMore,
            String nextCursor, WebShellCapabilities capabilities) {
    }

    public record PublicCapabilities(
            @JsonProperty("workspace_binding") boolean workspaceBinding,
            @JsonProperty("workspace_context") boolean workspaceContext) {
    }

    public record PublicItem(String id, String object,
            @JsonProperty("display_name") String displayName,
            String state,
            @JsonProperty("can_create_session") boolean canCreateSession) {
    }

    public record PublicPage(String object, List<PublicItem> data,
            @JsonProperty("default_workspace") PublicItem defaultWorkspace,
            @JsonProperty("has_more") boolean hasMore,
            @JsonProperty("next_cursor") String nextCursor,
            PublicCapabilities capabilities) {
    }
}
