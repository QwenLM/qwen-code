package com.alibaba.qwen.code.managedagent.github;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceGitHubExecutor.ListOptions;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionPr;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionPrStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.CredentialStatus;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceGitHubCredentialStore.ResolvedCredential;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.net.URI;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Coordinates Managed Agent GitHub PR bindings (Slice 1) and read-only Workspace PR
 * browsing/refresh (Slice 2) by delegating GitHub execution to the shared Node worker
 * while keeping persistence, tenant authorization, and credential isolation in the control plane.
 */
public class ManagedGitHubPrService {
    private static final int SESSION_PR_URL_MAX_LENGTH = 2048;
    private static final Pattern PR_URL_PATH_PATTERN = Pattern.compile(
            "^/([\\w.-]+)/([\\w.-]+)/pull/(\\d+)(?:/.*|\\.diff|\\.patch)?$");
    private static final Pattern BARE_OR_HASH_PR_PATTERN = Pattern.compile("^#?([1-9]\\d{0,8})$");

    private final ManagedAgentService sessions;
    private final ManagedWorkspaceRegistry workspaces;
    private final ManagedSessionPrStore prStore;
    private final WorkspaceGitHubCredentialStore credentialStore;
    private final WorkspaceGitHubExecutor executor;
    private final ManagedSessionStore internalSessions;
    private final ManagedAgentSettings settings;
    private final ObjectMapper json;
    private final boolean listCache;

    public boolean listCacheAvailable() {
        return listCache && executor != null && executor.supportsListCache();
    }

    public ManagedGitHubPrService(
            ManagedAgentService sessions,
            ManagedWorkspaceRegistry workspaces,
            ManagedSessionPrStore prStore,
            WorkspaceGitHubCredentialStore credentialStore,
            WorkspaceGitHubExecutor executor,
            ManagedSessionStore internalSessions,
            ManagedAgentSettings settings,
            ObjectMapper json, boolean listCache) {
        this.listCache = listCache;
        this.sessions = sessions;
        this.workspaces = workspaces;
        this.prStore = prStore;
        this.credentialStore = credentialStore;
        this.executor = executor;
        this.internalSessions = internalSessions;
        this.settings = settings;
        this.json = json;
    }

    public record BindSessionPrCommand(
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

    public record SessionPrsResponse(
            String sessionId,
            List<WebShellSessionPr> prs) {
    }

    public record CredentialStatusResponse(
            String workspaceId,
            boolean configured,
            String source,
            String host,
            boolean localGhFallbackEnabled) {
        public static CredentialStatusResponse from(String workspaceId, CredentialStatus status) {
            return new CredentialStatusResponse(
                    workspaceId,
                    status.configured(),
                    status.source().wireName(),
                    status.host(),
                    status.localGhFallbackEnabled());
        }
    }

    public record InternalCreatedPr(
            int number,
            String url,
            String state,
            String headRefName) {
    }

    public SessionPrsResponse bindSessionPr(String tenantId, String actorId, BindSessionPrCommand command) {
        if (command == null || isBlank(command.sessionId())) {
            throw new ManagedAgentException(400, "invalid_request", "sessionId is required.");
        }
        SessionRecord session = requireMutableSession(tenantId, actorId, command.sessionId());
        String workspaceId = session.workspace() == null ? null : session.workspace().getWorkspaceId();
        String role = normalizeRole(command.role());

        WebShellSessionPr resolved;
        if (!isBlank(command.url()) && command.number() != null && command.number() > 0) {
            ParsedPrUrl parsed = parseCanonicalPrUrl(command.url());
            if (parsed == null || parsed.number() != command.number()) {
                throw new ManagedAgentException(400, "invalid_pr_reference",
                        "Pull request URL and number do not match.");
            }
            resolved = new WebShellSessionPr(
                    parsed.number(),
                    parsed.canonicalUrl(),
                    Instant.now().toString(),
                    normalizeState(command.state()),
                    trimToNull(command.headRefName()),
                    trimToNull(command.baseRefName()),
                    command.isDraft(),
                    null,
                    "manual",
                    role,
                    null);
        } else if (!isBlank(command.ref())) {
            String trimmedRef = command.ref().trim();
            ParsedPrUrl offlineUrl = parseCanonicalPrUrl(trimmedRef);
            if (offlineUrl != null) {
                resolved = new WebShellSessionPr(
                        offlineUrl.number(),
                        offlineUrl.canonicalUrl(),
                        Instant.now().toString(),
                        normalizeState(command.state()),
                        trimToNull(command.headRefName()),
                        trimToNull(command.baseRefName()),
                        command.isDraft(),
                        null,
                        "manual",
                        role,
                        null);
            } else if (BARE_OR_HASH_PR_PATTERN.matcher(trimmedRef).matches()) {
                if (workspaceId == null) {
                    throw new ManagedAgentException(409, "workspace_required",
                            "Resolving a PR number requires a Workspace-bound Session; provide a full PR URL instead.");
                }
                Map<String, Object> resolvedPayload = resolveViaWorker(
                        tenantId, actorId, session.sessionId(), workspaceId, null, trimmedRef);
                if (!"ok".equals(resolvedPayload.get("kind"))
                        || !(resolvedPayload.get("pr") instanceof Map<?, ?> prMap)) {
                    throw new ManagedAgentException(404, "pr_not_found",
                            "Could not resolve pull request reference.");
                }
                ParsedPrUrl workerPr = canonicalWorkerPr(prMap.get("number"), prMap.get("url"));
                if (workerPr == null) {
                    throw new ManagedAgentException(404, "pr_not_found",
                            "Could not resolve pull request reference.");
                }
                int number = workerPr.number();
                String url = workerPr.canonicalUrl();
                String state = normalizeState(prMap.get("state") == null ? null : String.valueOf(prMap.get("state")));
                resolved = new WebShellSessionPr(
                        number,
                        url,
                        Instant.now().toString(),
                        state,
                        null,
                        null,
                        null,
                        null,
                        "manual",
                        role,
                        null);
            } else {
                throw new ManagedAgentException(400, "invalid_pr_reference",
                        "Provide a PR number (e.g. #123) or a valid GitHub PR URL.");
            }
        } else {
            throw new ManagedAgentException(400, "invalid_request",
                    "Provide either ref or url and number.");
        }

        List<WebShellSessionPr> updated = prStore.upsertPrs(
                tenantId, session.sessionId(), workspaceId == null ? "" : workspaceId, List.of(resolved));
        return new SessionPrsResponse(session.sessionId(), updated);
    }

    public SessionPrsResponse unbindSessionPr(String tenantId, String actorId,
            String sessionId, int number, String url) {
        if (isBlank(sessionId) || number <= 0) {
            throw new ManagedAgentException(400, "invalid_request", "sessionId and positive number are required.");
        }
        String canonicalUrl = null;
        if (!isBlank(url)) {
            ParsedPrUrl parsed = parseCanonicalPrUrl(url);
            if (parsed == null || parsed.number() != number) {
                throw new ManagedAgentException(400, "invalid_pr_reference",
                        "Pull request URL and number do not match.");
            }
            canonicalUrl = parsed.canonicalUrl();
        }
        SessionRecord session = requireMutableSession(tenantId, actorId, sessionId);
        String workspaceId = session.workspace() == null ? "" : session.workspace().getWorkspaceId();
        List<WebShellSessionPr> updated = prStore.unbindPr(
                tenantId, session.sessionId(), workspaceId, number, canonicalUrl);
        return new SessionPrsResponse(session.sessionId(), updated);
    }

    public SessionPrsResponse refreshSessionPrs(String tenantId, String actorId, String sessionId) {
        if (isBlank(sessionId)) {
            throw new ManagedAgentException(400, "invalid_request", "sessionId is required.");
        }
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        List<WebShellSessionPr> current = prStore.findSessionPrs(tenantId, session.sessionId());
        if (current.isEmpty()) {
            return new SessionPrsResponse(session.sessionId(), List.of());
        }
        if (session.workspace() == null) {
            return new SessionPrsResponse(session.sessionId(), current);
        }
        String workspaceId = session.workspace().getWorkspaceId();
        Map<String, Object> auth = buildWorkerAuth(tenantId, workspaceId);
        List<String> urls = current.stream().map(WebShellSessionPr::url).toList();
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("protocolVersion", 1);
        request.put("operation", "refresh");
        request.put("urls", urls);
        request.put("auth", auth);

        Map<String, Object> response = executeWorker(tenantId, actorId, null, workspaceId, null, request);
        if (!"ok".equals(response.get("kind")) || !(response.get("results") instanceof List<?> rawResults)) {
            return new SessionPrsResponse(session.sessionId(), prStore.findSessionPrs(tenantId, session.sessionId()));
        }
        Map<String, Map<?, ?>> byRequestedUrl = new LinkedHashMap<>();
        for (Object item : rawResults) {
            if (item instanceof Map<?, ?> map && "ok".equals(map.get("kind"))) {
                Object requestedUrl = map.get("requestedUrl");
                if (requestedUrl instanceof String key) {
                    ParsedPrUrl parsedKey = parseCanonicalPrUrl(key);
                    String lookup = parsedKey != null
                            ? parsedKey.canonicalUrl().toLowerCase(Locale.ROOT)
                            : key.trim().toLowerCase(Locale.ROOT);
                    byRequestedUrl.put(lookup, map);
                }
            }
        }
        Map<String, WebShellSessionPr> updatesByRequestedUrl = new LinkedHashMap<>();
        for (WebShellSessionPr pr : current) {
            ParsedPrUrl parsedPr = parseCanonicalPrUrl(pr.url());
            String lookup = parsedPr != null
                    ? parsedPr.canonicalUrl().toLowerCase(Locale.ROOT)
                    : pr.url().trim().toLowerCase(Locale.ROOT);
            Map<?, ?> update = byRequestedUrl.get(lookup);
            if (update == null) {
                continue;
            }
            String workerUrl = canonicalWorkerPrUrl(update.get("url"), pr.number());
            String updatedUrl = workerUrl != null ? workerUrl : pr.url();
            String state = update.get("state") instanceof String s ? normalizeState(s) : pr.state();
            String headRefName = update.get("headRefName") instanceof String s ? s : pr.headRefName();
            String baseRefName = update.get("baseRefName") instanceof String s ? s : pr.baseRefName();
            Boolean isDraft = update.get("isDraft") instanceof Boolean b ? b : pr.isDraft();
            String mergeStateStatus = update.get("mergeStateStatus") instanceof String s
                    ? s : pr.mergeStateStatus();
            JsonNode activity = update.get("activity") != null
                    ? json.valueToTree(update.get("activity")) : pr.activity();
            updatesByRequestedUrl.put(pr.url(), new WebShellSessionPr(
                    pr.number(),
                    updatedUrl,
                    pr.createdAt(),
                    state,
                    headRefName,
                    baseRefName,
                    isDraft,
                    mergeStateStatus,
                    pr.source(),
                    pr.role(),
                    activity));
        }
        List<WebShellSessionPr> persisted = prStore.applyRefreshUpdates(
                tenantId, session.sessionId(), workspaceId, updatesByRequestedUrl);
        return new SessionPrsResponse(session.sessionId(), persisted);
    }

    public SessionPrsResponse recordCreatedPrsInternal(String tenantId, String sessionId,
            String writerToken, String workspaceId, String writerId, long writerGeneration,
            List<InternalCreatedPr> prs) {
        if (internalSessions == null) {
            throw new ManagedAgentException(503, "session_store_unavailable",
                    "Internal session store is not available.");
        }
        if (isBlank(workspaceId) || isBlank(writerId) || writerGeneration < 1) {
            throw new ManagedAgentException(400, "invalid_request",
                    "workspaceId, writerId, and writerGeneration are required.");
        }
        AuthorizeLifecycleRequest authRequest =
                new AuthorizeLifecycleRequest(workspaceId, writerId, writerGeneration);
        List<WebShellSessionPr> additions = new ArrayList<>();
        if (prs != null && !prs.isEmpty()) {
            String now = Instant.now().toString();
            for (InternalCreatedPr item : prs) {
                if (item == null || item.number() <= 0 || isBlank(item.url())) {
                    continue;
                }
                ParsedPrUrl parsed = parseCanonicalPrUrl(item.url());
                if (parsed == null || parsed.number() != item.number()) {
                    continue;
                }
                additions.add(new WebShellSessionPr(
                        parsed.number(),
                        parsed.canonicalUrl(),
                        now,
                        normalizeState(item.state()),
                        trimToNull(item.headRefName()),
                        null,
                        null,
                        null,
                        "create",
                        null,
                        null));
            }
        }
        List<WebShellSessionPr> updated = prStore.upsertPrsAuthorized(
                tenantId,
                sessionId,
                workspaceId == null ? "" : workspaceId,
                additions,
                () -> internalSessions.authorizeOrdinary(tenantId, sessionId, writerToken, authRequest));
        return new SessionPrsResponse(sessionId, updated);
    }

    public Map<String, Object> listWorkspacePrs(String tenant, String actor, Map<String, Object> input) {
        boolean negotiated = input.containsKey("cacheMode") || input.containsKey("refresh") || input.containsKey("ifEntryId");
        if (!negotiated) {
            LegacyList legacy;
            try {
                legacy = json.convertValue(input, LegacyList.class);
            } catch (IllegalArgumentException invalid) {
                throw invalidList();
            }
            return listWorkspacePrs(tenant, actor, legacy.workspaceId(), legacy.cwdRelative(), legacy.state(),
                    legacy.author(), legacy.search(), legacy.limit());
        }
        Object mode = input.get("cacheMode");
        boolean automatic = "revalidate".equals(mode);
        boolean manual = Boolean.TRUE.equals(input.get("refresh"));
        Object limitInput = input.get("limit");
        Object cwdInput = input.get("cwdRelative");
        Object stateInput = input.get("state");
        Object authorInput = input.get("author");
        Object searchInput = input.get("search");
        Integer limit = limitInput == null ? 30 : limitInput instanceof Integer n ? n : -1;
        String cwd = cwdInput == null ? "." : cwdInput instanceof String s ? s : null;
        String state = stateInput == null ? "open" : stateInput instanceof String s ? s : null;
        String author = authorInput instanceof String s ? s : null;
        String search = searchInput instanceof String s ? s : null;
        boolean authorInvalid = authorInput != null && (author == null || !author.matches("@me|[A-Za-z0-9][A-Za-z0-9-]{0,38}"));
        boolean searchInvalid = searchInput != null && (search == null || search.length() > 256 || search.isBlank()
                || search.stripLeading().startsWith("-") || search.chars().anyMatch(c -> c <= 31 || c == 127));
        if (!listCache || executor == null || !(input.get("workspaceId") instanceof String workspace)
                || workspace.length() > 128 || workspace.isBlank()
                || (!automatic && !"prefer".equals(mode)) || (automatic && manual)
                || !(input.getOrDefault("refresh", false) instanceof Boolean)
                || automatic && !input.containsKey("ifEntryId")
                || input.containsKey("ifEntryId") && (!(automatic || manual)
                || !(input.get("ifEntryId") instanceof String id) || id.isBlank()
                // ifEntryId caps code points at 128; the 256 UTF-16 unit check is an O(1)
                // short-circuit before the O(n) scan, while workspace/search/cwd bound
                // UTF-16 lengths to match the Worker validators.
                || id.length() > 256 || id.codePointCount(0, id.length()) > 128)
                || limit < 1 || limit > 100 || cwd == null || cwd.length() > 1024 || cwd.isBlank() || state == null
                || !state.matches("open|closed|merged|all") || authorInvalid || searchInvalid
                || !Set.of("workspaceId", "cwdRelative", "state", "author", "search", "limit", "cacheMode",
                        "refresh", "ifEntryId").containsAll(input.keySet())) {
            throw invalidList();
        }
        var selection = new WorkspaceSelection(workspace, cwd);
        try {
            requireReadableWorkspace(tenant, actor, workspace);
        } catch (RuntimeException denied) {
            executor.revokeLists(tenant, actor, workspace);
            throw denied;
        }
        boolean defaults = "open".equals(state) && limit == 30 && author == null && search == null;
        return executor.list(tenant, actor, selection, new ListOptions(automatic, manual, (String) input.get("ifEntryId")),
                defaults, limit, () -> credentialStore.workspaceToken(tenant, workspace),
                () -> listWorkspacePrs(tenant, actor, workspace, selection.cwdRelative(), state, author, search, limit));
    }

    private record LegacyList(String workspaceId, String cwdRelative, String state, String author, String search, Integer limit) { }

    private static ManagedAgentException invalidList() {
        return new ManagedAgentException(400, "invalid_request", "Invalid GitHub list request.");
    }

    public Map<String, Object> listWorkspacePrs(String tenantId, String actorId,
            String workspaceId, String cwdRelative, String state, String author, String search, Integer limit) {
        requireReadableWorkspace(tenantId, actorId, workspaceId);
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("protocolVersion", 1);
        request.put("operation", "list");
        if (!isBlank(state)) {
            request.put("state", state.trim());
        }
        if (!isBlank(author)) {
            request.put("author", author.trim());
        }
        if (!isBlank(search)) {
            request.put("search", search.trim());
        }
        if (limit != null) {
            request.put("limit", limit);
        }
        request.put("auth", buildWorkerAuth(tenantId, workspaceId));
        return executeWorker(tenantId, actorId, null, workspaceId, normalizeCwd(cwdRelative), request);
    }

    public Map<String, Object> resolveWorkspacePr(String tenantId, String actorId,
            String workspaceId, String cwdRelative, String ref) {
        requireReadableWorkspace(tenantId, actorId, workspaceId);
        if (isBlank(ref)) {
            throw new ManagedAgentException(400, "invalid_request", "ref is required.");
        }
        return resolveViaWorker(tenantId, actorId, null, workspaceId, normalizeCwd(cwdRelative), ref.trim());
    }

    public Map<String, Object> listWorkspacePrFiles(String tenantId, String actorId,
            String workspaceId, String cwdRelative, int number) {
        requireReadableWorkspace(tenantId, actorId, workspaceId);
        if (number <= 0) {
            throw new ManagedAgentException(400, "invalid_request", "Positive PR number is required.");
        }
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("protocolVersion", 1);
        request.put("operation", "files");
        request.put("number", number);
        request.put("auth", buildWorkerAuth(tenantId, workspaceId));
        return executeWorker(tenantId, actorId, null, workspaceId, normalizeCwd(cwdRelative), request);
    }

    public CredentialStatusResponse getCredentialStatus(String tenantId, String actorId, String workspaceId) {
        requireReadableWorkspace(tenantId, actorId, workspaceId);
        return CredentialStatusResponse.from(
                workspaceId,
                credentialStore.status(tenantId, workspaceId, isLocalGithubAuthEnabled()));
    }

    public CredentialStatusResponse setWorkspaceCredential(String tenantId, String actorId,
            String workspaceId, String token, String host, boolean clear) {
        requireOperatorWorkspace(tenantId, actorId, workspaceId);
        boolean localEnabled = isLocalGithubAuthEnabled();
        CredentialStatus updated = clear
                ? credentialStore.clearWorkspaceCredential(tenantId, workspaceId, localEnabled)
                : credentialStore.setWorkspaceCredential(tenantId, workspaceId, token, host, localEnabled);
        if (listCache && executor != null) {
            executor.revokeLists(tenantId, null, workspaceId);
        }
        return CredentialStatusResponse.from(workspaceId, updated);
    }

    private Map<String, Object> resolveViaWorker(String tenantId, String actorId,
            String sessionId, String workspaceId, String cwdRelative, String ref) {
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("protocolVersion", 1);
        request.put("operation", "resolve");
        request.put("ref", ref);
        request.put("auth", buildWorkerAuth(tenantId, workspaceId));
        return executeWorker(tenantId, actorId, sessionId, workspaceId, cwdRelative, request);
    }

    private Map<String, Object> buildWorkerAuth(String tenantId, String workspaceId) {
        ResolvedCredential resolved = credentialStore.resolve(
                tenantId, workspaceId, isLocalGithubAuthEnabled());
        if (resolved.isToken()) {
            Map<String, Object> auth = new LinkedHashMap<>();
            auth.put("mode", "token");
            auth.put("token", resolved.token());
            if (resolved.host() != null) {
                auth.put("host", resolved.host());
            }
            return auth;
        }
        if (resolved.isLocalGh()) {
            return Map.of("mode", "local_gh");
        }
        throw new ManagedAgentException(409, "github_credential_required",
                "GitHub token is not configured for this Workspace. Configure a Workspace GitHub token or bind an active GitHub Channel.");
    }

    private Map<String, Object> executeWorker(String tenantId, String actorId,
            String sessionId, String workspaceId, String cwdRelative, Map<String, Object> request) {
        if (executor == null) {
            throw new ManagedAgentException(409, "workspace_github_unsupported",
                    "Workspace GitHub execution is not enabled on this server.");
        }
        if (sessionId != null) {
            return executor.execute(tenantId, actorId, sessionId, null, null, request);
        }
        return executor.execute(tenantId, actorId, null, workspaceId, normalizeCwd(cwdRelative), request);
    }

    private boolean isLocalGithubAuthEnabled() {
        return settings != null
                && settings.getRuntimeBroker() != null
                && settings.getRuntimeBroker().isLocalGithubAuthEnabled();
    }

    private SessionRecord requireMutableSession(String tenantId, String actorId, String sessionId) {
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        if (session.deletedAt() != null) {
            throw new ManagedAgentException(404, "session_not_found", "The Session was not found.");
        }
        if (session.workspace() != null) {
            WorkspaceAccess access = workspaces.accessOf(tenantId, actorId, session.workspace().getWorkspaceId());
            if (!access.atLeast(WorkspaceAccess.OPERATOR)) {
                throw new ManagedAgentException(403, "session_operation_forbidden",
                        "Modifying Session pull requests requires Operator access.");
            }
        } else if (!workspaces.isSessionOwner(tenantId, actorId, session.sessionId())) {
            throw new ManagedAgentException(403, "session_operation_forbidden",
                    "Modifying Session pull requests requires Session ownership.");
        }
        return session;
    }

    public void requireReadableWorkspace(String tenantId, String actorId, String workspaceId) {
        if (isBlank(workspaceId) || !workspaces.canRead(tenantId, actorId, workspaceId)) {
            throw new ManagedAgentException(404, "workspace_not_found", "The Workspace was not found.");
        }
    }

    private void requireOperatorWorkspace(String tenantId, String actorId, String workspaceId) {
        requireReadableWorkspace(tenantId, actorId, workspaceId);
        if (!workspaces.accessOf(tenantId, actorId, workspaceId).atLeast(WorkspaceAccess.OPERATOR)) {
            throw new ManagedAgentException(403, "workspace_forbidden",
                    "Configuring Workspace GitHub credentials requires Operator access.");
        }
    }

    private record ParsedPrUrl(int number, String canonicalUrl) { }

    private static ParsedPrUrl canonicalWorkerPr(Object rawNumber, Object rawUrl) {
        if (!(rawNumber instanceof Number number) || !(rawUrl instanceof String url)) {
            return null;
        }
        long value = number.longValue();
        if (number.doubleValue() != (double) value || value <= 0 || value > Integer.MAX_VALUE) {
            return null;
        }
        ParsedPrUrl parsed = parseCanonicalPrUrl(url);
        return parsed != null && parsed.number() == (int) value ? parsed : null;
    }

    private static String canonicalWorkerPrUrl(Object rawUrl, int expectedNumber) {
        if (!(rawUrl instanceof String url)) {
            return null;
        }
        ParsedPrUrl parsed = parseCanonicalPrUrl(url);
        return parsed != null && parsed.number() == expectedNumber ? parsed.canonicalUrl() : null;
    }

    static ParsedPrUrl parseCanonicalPrUrl(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            URI uri = URI.create(raw.trim());
            String scheme = uri.getScheme();
            if (scheme == null || (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme))) {
                return null;
            }
            if (uri.getRawUserInfo() != null) {
                return null;
            }
            String host = uri.getHost();
            if (host == null || host.isBlank()) {
                return null;
            }
            String path = uri.getPath();
            if (path == null) {
                return null;
            }
            for (String segment : path.split("/")) {
                if (".".equals(segment) || "..".equals(segment)) {
                    return null;
                }
            }
            Matcher matcher = PR_URL_PATH_PATTERN.matcher(path);
            if (!matcher.matches()) {
                return null;
            }
            int number = Integer.parseInt(matcher.group(3));
            if (number < 1) {
                return null;
            }
            String lowerScheme = scheme.toLowerCase(Locale.ROOT);
            int port = uri.getPort();
            boolean defaultPort = ("https".equals(lowerScheme) && port == 443)
                    || ("http".equals(lowerScheme) && port == 80);
            String authority = port > 0 && !defaultPort
                    ? host.toLowerCase(Locale.ROOT) + ":" + port
                    : host.toLowerCase(Locale.ROOT);
            String canonical = lowerScheme + "://" + authority
                    + "/" + matcher.group(1) + "/" + matcher.group(2) + "/pull/" + number;
            if (canonical.length() > SESSION_PR_URL_MAX_LENGTH) {
                return null;
            }
            return new ParsedPrUrl(number, canonical);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    private static String normalizeState(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        String lower = raw.trim().toLowerCase(Locale.ROOT);
        return switch (lower) {
            case "open", "merged", "closed" -> lower;
            default -> null;
        };
    }

    private static String normalizeRole(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        String lower = raw.trim().toLowerCase(Locale.ROOT);
        return switch (lower) {
            case "author", "review", "watch" -> lower;
            default -> throw new ManagedAgentException(400, "invalid_request", "Unsupported PR role.");
        };
    }

    private static String normalizeCwd(String cwdRelative) {
        return isBlank(cwdRelative) ? "." : cwdRelative.trim();
    }

    private static boolean isBlank(String value) {
        return value == null || value.isBlank();
    }

    private static String trimToNull(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}
