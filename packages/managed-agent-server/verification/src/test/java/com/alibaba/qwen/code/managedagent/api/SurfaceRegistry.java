package com.alibaba.qwen.code.managedagent.api;

import java.util.EnumSet;
import java.util.Set;

/**
 * The versioned surface registry (design D5, issue #13535 R2): one constant
 * per implemented route of this server — every public ({@code /v1/agents}),
 * WebShell ({@code /api/agent/web-shell/v1}) and internal ({@code /internal})
 * handler method of the module's controllers, with the route's capability and
 * the admission rule class that answers for it today. The Spring-mounted
 * handler set is kept in exact bijection with these constants by
 * {@code SurfaceRegistryGateTest}, and today's per-route admission is pinned
 * by {@code SurfaceAdmissionAcceptanceTest}; rule flips towards the actor
 * roles land with contract v1.37 in slice C and change this file with them.
 *
 * <p>Rule classes name today's admission as implemented, after the design's
 * D5 vocabulary. Where a route's behaviour splits by Session kind (bound vs
 * legacy), the registered class is the bound-Session class and the class
 * documents the legacy fallback. The design's {@code legacy_create} and
 * {@code legacy_tenant} names are kept here as the documented names of those
 * legacy arms rather than as separate classes, because a route carries
 * exactly one rule class.
 */
public enum SurfaceRegistry {
    PUBLIC_ACP_POST(Method.POST, "/acp", Surface.PUBLIC, RuleClass.ACP_ACTOR, EnumSet.of(Capability.MANAGED_ACP)),
    PUBLIC_ACP_STREAM(Method.GET, "/acp", Surface.PUBLIC, RuleClass.ACP_ACTOR, EnumSet.of(Capability.MANAGED_ACP)),
    PUBLIC_ACP_CLOSE(Method.DELETE, "/acp", Surface.PUBLIC, RuleClass.ACP_ACTOR, EnumSet.of(Capability.MANAGED_ACP)),
    WEBSHELL_ACP_TICKET(Method.POST, "/api/agent/web-shell/v1/acp/ticket",
            Surface.WEBSHELL, RuleClass.ACP_ACTOR, EnumSet.of(Capability.MANAGED_ACP)),
    PUBLIC_SIDE_QUERY_CREATE(Method.POST, "/v1/agents/sessions/{sessionId}/side-queries",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_OPERATOR, EnumSet.of(Capability.SIDE_QUERY_CREATE)),
    WEBSHELL_SIDE_QUERY_CREATE(Method.POST, "/api/agent/web-shell/v1/session-side-queries/create",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_OPERATOR, EnumSet.of(Capability.SIDE_QUERY_CREATE)),
    PUBLIC_SIDE_QUERY_LIST(Method.GET, "/v1/agents/sessions/{sessionId}/side-queries",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_LIST)),
    WEBSHELL_SIDE_QUERY_LIST(Method.POST, "/api/agent/web-shell/v1/session-side-queries/list",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_LIST)),
    PUBLIC_SIDE_QUERY_CONTEXT(Method.GET, "/v1/agents/sessions/{sessionId}/side-queries/context",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_CONTEXT)),
    WEBSHELL_SIDE_QUERY_CONTEXT(Method.POST, "/api/agent/web-shell/v1/session-side-queries/context",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_CONTEXT)),
    PUBLIC_SIDE_QUERY_GET(Method.GET, "/v1/agents/sessions/{sessionId}/side-queries/{queryId}",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_GET)),
    WEBSHELL_SIDE_QUERY_GET(Method.POST, "/api/agent/web-shell/v1/session-side-queries/get",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_GET)),
    PUBLIC_SIDE_QUERY_CANCEL(Method.POST, "/v1/agents/sessions/{sessionId}/side-queries/{queryId}/cancel",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_CANCEL)),
    WEBSHELL_SIDE_QUERY_CANCEL(Method.POST, "/api/agent/web-shell/v1/session-side-queries/cancel",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_CANCEL)),
    PUBLIC_SIDE_QUERY_STREAM(Method.GET, "/v1/agents/sessions/{sessionId}/side-queries/{queryId}/events",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_STREAM)),
    WEBSHELL_SIDE_QUERY_STREAM(Method.POST, "/api/agent/web-shell/v1/session-side-queries/stream",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_STREAM)),
    WEBSHELL_CLIENT_FILES_REGISTER(Method.POST, "/api/agent/web-shell/v1/client-files/register",
            Surface.WEBSHELL, RuleClass.CLIENT_FILES_OPERATOR, EnumSet.of(Capability.CLIENT_FILES_REGISTER)),
    WEBSHELL_CLIENT_FILES_UNREGISTER(Method.POST, "/api/agent/web-shell/v1/client-files/unregister",
            Surface.WEBSHELL, RuleClass.CLIENT_FILES_OPERATOR, EnumSet.of(Capability.CLIENT_FILES_UNREGISTER)),
    WEBSHELL_CLIENT_FILES_STATUS(Method.POST, "/api/agent/web-shell/v1/client-files/status",
            Surface.WEBSHELL, RuleClass.CLIENT_FILES_ACTOR, EnumSet.of(Capability.CLIENT_FILES_STATUS)),
    WEBSHELL_CLIENT_FILES_STREAM(Method.POST, "/api/agent/web-shell/v1/client-files/requests/stream",
            Surface.WEBSHELL, RuleClass.CLIENT_FILES_ACTOR, EnumSet.of(Capability.CLIENT_FILES_STREAM)),
    WEBSHELL_CLIENT_FILES_RESPOND(Method.POST, "/api/agent/web-shell/v1/client-files/responses",
            Surface.WEBSHELL, RuleClass.CLIENT_FILES_ACTOR, EnumSet.of(Capability.CLIENT_FILES_RESPOND)),
    INTERNAL_CLIENT_FILES_MCP(Method.POST, "/internal/managed-client-files/v1/sessions/{sessionId}/mcp",
            Surface.INTERNAL, RuleClass.INTERNAL_CLIENT_FILES, EnumSet.of(Capability.INTERNAL_CLIENT_FILES_MCP)),
    INTERNAL_HARNESS_WORK_POLL(Method.POST, "/internal/managed-harness-work/v1/poll",
            Surface.INTERNAL, RuleClass.INTERNAL_HARNESS_WORK, EnumSet.of(Capability.HARNESS_WORK_POLL)),
    INTERNAL_HARNESS_WORK_REPLY(Method.POST, "/internal/managed-harness-work/v1/requests/{requestId}:reply",
            Surface.INTERNAL, RuleClass.INTERNAL_HARNESS_WORK, EnumSet.of(Capability.HARNESS_WORK_REPLY)),
    INTERNAL_HARNESS_WORK_ABANDON(Method.POST, "/internal/managed-harness-work/v1/claims:abandon",
            Surface.INTERNAL, RuleClass.INTERNAL_HARNESS_WORK, EnumSet.of(Capability.HARNESS_WORK_ABANDON)),
    INTERNAL_MANAGED_OPS_STATUS(Method.GET, "/internal/managed-ops/v1/status",
            Surface.INTERNAL, RuleClass.INTERNAL_MANAGED_OPS, EnumSet.of(Capability.MANAGED_OPS_STATUS)),
    INTERNAL_SIDE_QUERY_INPUT(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/input",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_TRANSACTIONS(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/transactions",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_RESOURCES_READ(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/resources/read",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_MODEL_CONFIG(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/model-config",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_RESOURCES_STAGE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/resources/stage",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_INPUT_READY(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/input-ready",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_RUNNING(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/running",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_RESULT(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/result",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_HEARTBEAT(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/heartbeat",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SESSION_IMPORT_SOURCE(Method.GET,
            "/internal/managed-session-store/v1/session-imports/{importId}/source",
            Surface.INTERNAL, RuleClass.INTERNAL_SESSION_IMPORT, EnumSet.of(Capability.STORE_SESSION_IMPORT)),
    INTERNAL_SESSION_IMPORT_HEARTBEAT(Method.POST,
            "/internal/managed-session-store/v1/session-imports/{importId}/heartbeat",
            Surface.INTERNAL, RuleClass.INTERNAL_SESSION_IMPORT, EnumSet.of(Capability.STORE_SESSION_IMPORT)),
    INTERNAL_SESSION_IMPORT_PUBLIC_BATCHES(Method.POST,
            "/internal/managed-session-store/v1/session-imports/{importId}/public-batches",
            Surface.INTERNAL, RuleClass.INTERNAL_SESSION_IMPORT, EnumSet.of(Capability.STORE_SESSION_IMPORT)),
    INTERNAL_SESSION_IMPORT_COMPLETE(Method.POST,
            "/internal/managed-session-store/v1/session-imports/{importId}:complete",
            Surface.INTERNAL, RuleClass.INTERNAL_SESSION_IMPORT, EnumSet.of(Capability.STORE_SESSION_IMPORT)),
    INTERNAL_SESSION_IMPORT_FAIL(Method.POST,
            "/internal/managed-session-store/v1/session-imports/{importId}:fail",
            Surface.INTERNAL, RuleClass.INTERNAL_SESSION_IMPORT, EnumSet.of(Capability.STORE_SESSION_IMPORT)),
    PUBLIC_SESSION_IMPORT_CREATE(Method.POST, "/v1/agents/session-imports",
            Surface.PUBLIC, RuleClass.SESSION_IMPORT_ACTOR, EnumSet.of(Capability.SESSION_IMPORT_CREATE)),
    WEBSHELL_SESSION_IMPORT_CREATE(Method.POST, "/api/agent/web-shell/v1/session-imports/create",
            Surface.WEBSHELL, RuleClass.SESSION_IMPORT_ACTOR, EnumSet.of(Capability.SESSION_IMPORT_CREATE)),
    PUBLIC_SESSION_IMPORT_UPLOAD_URLS(Method.POST, "/v1/agents/session-imports/{importId}/upload-urls",
            Surface.PUBLIC, RuleClass.SESSION_IMPORT_ACTOR, EnumSet.of(Capability.SESSION_IMPORT_CREATE)),
    WEBSHELL_SESSION_IMPORT_UPLOAD_URLS(Method.POST, "/api/agent/web-shell/v1/session-imports/upload-urls",
            Surface.WEBSHELL, RuleClass.SESSION_IMPORT_ACTOR, EnumSet.of(Capability.SESSION_IMPORT_CREATE)),
    PUBLIC_SESSION_IMPORT_START(Method.POST, "/v1/agents/session-imports/{importId}/start",
            Surface.PUBLIC, RuleClass.SESSION_IMPORT_ACTOR, EnumSet.of(Capability.SESSION_IMPORT_CREATE)),
    WEBSHELL_SESSION_IMPORT_START(Method.POST, "/api/agent/web-shell/v1/session-imports/start",
            Surface.WEBSHELL, RuleClass.SESSION_IMPORT_ACTOR, EnumSet.of(Capability.SESSION_IMPORT_CREATE)),
    PUBLIC_SESSION_IMPORT_GET(Method.GET, "/v1/agents/session-imports/{importId}",
            Surface.PUBLIC, RuleClass.SESSION_IMPORT_ACTOR, EnumSet.of(Capability.SESSION_IMPORT_GET)),
    WEBSHELL_SESSION_IMPORT_GET(Method.POST, "/api/agent/web-shell/v1/session-imports/get",
            Surface.WEBSHELL, RuleClass.SESSION_IMPORT_ACTOR, EnumSet.of(Capability.SESSION_IMPORT_GET)),
    PUBLIC_SESSION_IMPORT_CANCEL(Method.POST, "/v1/agents/session-imports/{importId}/cancel",
            Surface.PUBLIC, RuleClass.SESSION_IMPORT_ACTOR, EnumSet.of(Capability.SESSION_IMPORT_CANCEL)),
    WEBSHELL_SESSION_IMPORT_CANCEL(Method.POST, "/api/agent/web-shell/v1/session-imports/cancel",
            Surface.WEBSHELL, RuleClass.SESSION_IMPORT_ACTOR, EnumSet.of(Capability.SESSION_IMPORT_CANCEL)),
    PUBLIC_MEMORY_STORE_CREATE(Method.POST, "/v1/agents/memory-stores",
            Surface.PUBLIC, RuleClass.PERSONAL_MEMORY, EnumSet.of(Capability.MEMORY_STORE_CREATE)),
    PUBLIC_MEMORY_STORE_LIST(Method.GET, "/v1/agents/memory-stores",
            Surface.PUBLIC, RuleClass.PERSONAL_MEMORY, EnumSet.of(Capability.MEMORY_STORE_LIST)),
    PUBLIC_WORKSPACE_INSTRUCTIONS_GET(Method.GET, "/v1/agents/workspaces/{workspaceId}/instructions",
            Surface.PUBLIC, RuleClass.WORKSPACE_INSTRUCTIONS_READER,
            EnumSet.of(Capability.WORKSPACE_INSTRUCTIONS_GET)),
    PUBLIC_WORKSPACE_INSTRUCTIONS_SET(Method.POST, "/v1/agents/workspaces/{workspaceId}/instructions",
            Surface.PUBLIC, RuleClass.WORKSPACE_INSTRUCTIONS_OPERATOR,
            EnumSet.of(Capability.WORKSPACE_INSTRUCTIONS_SET)),
    PUBLIC_WORKSPACE_RULES_GET(Method.GET, "/v1/agents/workspaces/{workspaceId}/rules",
            Surface.PUBLIC, RuleClass.WORKSPACE_INSTRUCTIONS_READER, EnumSet.of(Capability.WORKSPACE_RULES_GET)),
    PUBLIC_WORKSPACE_RULES_IMPORT(Method.POST, "/v1/agents/workspaces/{workspaceId}/rules",
            Surface.PUBLIC, RuleClass.WORKSPACE_INSTRUCTIONS_OPERATOR, EnumSet.of(Capability.WORKSPACE_RULES_IMPORT)),
    PUBLIC_USER_INSTRUCTIONS_GET(Method.GET, "/v1/agents/me/instructions",
            Surface.PUBLIC, RuleClass.PERSONAL_INSTRUCTIONS, EnumSet.of(Capability.USER_INSTRUCTIONS_GET)),
    PUBLIC_USER_INSTRUCTIONS_SET(Method.POST, "/v1/agents/me/instructions",
            Surface.PUBLIC, RuleClass.PERSONAL_INSTRUCTIONS, EnumSet.of(Capability.USER_INSTRUCTIONS_SET)),
    INTERNAL_MEMORY_QUERY(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/memory:query",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_MEMORY_QUERY)),
    INTERNAL_AUTOMATION_CREATE(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/automations:create",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_AUTOMATION_CREATE)),
    INTERNAL_AUTOMATION_LIST(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/automations:list",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_AUTOMATION_LIST)),
    INTERNAL_AUTOMATION_RETIRE(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/automations:retire",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_AUTOMATION_RETIRE)),
    INTERNAL_DELEGATION_DISPATCH(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/delegations:dispatch",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_DELEGATION_DISPATCH)),
    INTERNAL_DELIVERABLE_RECORD(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/deliverables:record",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_DELIVERABLE_RECORD)),
    INTERNAL_DELIVERABLE_UPLOAD_CONTENT(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/deliverables/{deliverableId}/content:upload",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_DELIVERABLE_UPLOAD)),
    INTERNAL_SESSION_PR_RECORD(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/prs:record",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_SESSION_PR_RECORD)),
    WEBSHELL_SESSION_PR_BIND(Method.POST, "/api/agent/web-shell/v1/sessions/prs/bind",
            Surface.WEBSHELL, RuleClass.SESSION_PR_OPERATOR, EnumSet.of(Capability.SESSION_PR_BIND)),
    WEBSHELL_SESSION_PR_UNBIND(Method.POST, "/api/agent/web-shell/v1/sessions/prs/unbind",
            Surface.WEBSHELL, RuleClass.SESSION_PR_OPERATOR, EnumSet.of(Capability.SESSION_PR_UNBIND)),
    WEBSHELL_SESSION_PR_REFRESH(Method.POST, "/api/agent/web-shell/v1/sessions/prs/refresh",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_PR_REFRESH)),
    WEBSHELL_WORKSPACE_GIT_INSPECT(Method.POST, "/api/agent/web-shell/v1/workspaces/git/inspect",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES, EnumSet.of(Capability.WORKSPACE_GIT_INSPECT)),
    WEBSHELL_WORKSPACE_GIT_MUTATE(Method.POST, "/api/agent/web-shell/v1/workspaces/git/mutate",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES, EnumSet.of(Capability.WORKSPACE_GIT_MUTATE)),
    WEBSHELL_WORKSPACE_GIT_CLONE(Method.POST, "/api/agent/web-shell/v1/workspaces/git/clone",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES, EnumSet.of(Capability.WORKSPACE_GIT_CLONE)),
    WEBSHELL_WORKSPACE_GIT_READ(Method.POST, "/api/agent/web-shell/v1/workspaces/git/read",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES, EnumSet.of(Capability.WORKSPACE_GIT_READ)),
    WEBSHELL_WORKSPACE_GITHUB_PRS(Method.POST, "/api/agent/web-shell/v1/workspaces/github/prs/list",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES, EnumSet.of(Capability.WORKSPACE_GITHUB_PRS)),
    WEBSHELL_WORKSPACE_GITHUB_PRS_PREVIEW(Method.POST, "/api/agent/web-shell/v1/workspaces/github/prs/preview",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES, EnumSet.of(Capability.WORKSPACE_GITHUB_PRS_PREVIEW)),
    WEBSHELL_WORKSPACE_GITHUB_PRS_PREVIEW_CHECKS(Method.POST, "/api/agent/web-shell/v1/workspaces/github/prs/preview-checks",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES, EnumSet.of(Capability.WORKSPACE_GITHUB_PRS_PREVIEW_CHECKS)),
    WEBSHELL_WORKSPACE_GITHUB_PR_RESOLVE(Method.POST, "/api/agent/web-shell/v1/workspaces/github/prs/resolve",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES, EnumSet.of(Capability.WORKSPACE_GITHUB_PR_RESOLVE)),
    WEBSHELL_WORKSPACE_GITHUB_PR_FILES(Method.POST, "/api/agent/web-shell/v1/workspaces/github/prs/files",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES, EnumSet.of(Capability.WORKSPACE_GITHUB_PR_FILES)),
    WEBSHELL_WORKSPACE_GITHUB_CREDENTIALS_STATUS(Method.POST,
            "/api/agent/web-shell/v1/workspaces/github/credentials/status",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES, EnumSet.of(Capability.WORKSPACE_GITHUB_CREDENTIALS_STATUS)),
    WEBSHELL_WORKSPACE_GITHUB_CREDENTIALS_SET(Method.POST,
            "/api/agent/web-shell/v1/workspaces/github/credentials/set",
            Surface.WEBSHELL, RuleClass.WORKSPACE_INSTRUCTIONS_OPERATOR,
            EnumSet.of(Capability.WORKSPACE_GITHUB_CREDENTIALS_SET)),
    PUBLIC_SESSION_ACTIVITY_STATS(Method.GET, "/v1/agents/sessions/{sessionId}/activity-stats",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_ACTIVITY_STATS)),
    WEBSHELL_SESSION_ACTIVITY_STATS(Method.POST, "/api/agent/web-shell/v1/session-activity-stats/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_ACTIVITY_STATS)),
    PUBLIC_SESSION_ACTIVITY(Method.GET, "/v1/agents/sessions/{sessionId}/activity",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_ACTIVITY)),
    WEBSHELL_SESSION_ACTIVITY(Method.POST, "/api/agent/web-shell/v1/session-activity/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_ACTIVITY)),
    PUBLIC_SESSION_CONTEXT_USAGE(Method.GET, "/v1/agents/sessions/{sessionId}/context-usage",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_CONTEXT_USAGE)),
    WEBSHELL_SESSION_CONTEXT_USAGE(Method.POST, "/api/agent/web-shell/v1/session-context-usage/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_CONTEXT_USAGE)),
    PUBLIC_SESSION_COMPONENT_TIMINGS(Method.GET, "/v1/agents/sessions/{sessionId}/component-timings",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_COMPONENT_TIMINGS)),
    WEBSHELL_SESSION_COMPONENT_TIMINGS(Method.POST, "/api/agent/web-shell/v1/session-component-timings/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_COMPONENT_TIMINGS)),
    PUBLIC_SESSION_TURN_TIMELINE(Method.GET, "/v1/agents/sessions/{sessionId}/turn-timeline",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_TURN_TIMELINE)),
    WEBSHELL_SESSION_TURN_TIMELINE(Method.POST, "/api/agent/web-shell/v1/session-turn-timeline/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_TURN_TIMELINE)),
    PUBLIC_SESSION_MODEL_STATISTICS(Method.GET, "/v1/agents/sessions/{sessionId}/stats",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_MODEL_STATISTICS)),
    WEBSHELL_SESSION_MODEL_STATISTICS(Method.POST, "/api/agent/web-shell/v1/session-stats/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_MODEL_STATISTICS)),
    PUBLIC_MODEL_HEALTH(Method.GET, "/v1/agents/model-health",
            Surface.PUBLIC, RuleClass.WORKSPACE_DISCOVERY, EnumSet.of(Capability.MODEL_HEALTH)),
    WEBSHELL_MODEL_HEALTH(Method.POST, "/api/agent/web-shell/v1/model-health/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY, EnumSet.of(Capability.MODEL_HEALTH)),
    PUBLIC_SESSION_RESOURCES(Method.GET, "/v1/agents/sessions/{sessionId}/resources",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_RESOURCES)),
    WEBSHELL_SESSION_RESOURCES(Method.POST, "/api/agent/web-shell/v1/session-resources/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_RESOURCES)),
    PUBLIC_SESSION_AGENT_TRACE(Method.GET, "/v1/agents/sessions/{sessionId}/agent-trace",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_AGENT_TRACE)),
    WEBSHELL_SESSION_AGENT_TRACE(Method.POST, "/api/agent/web-shell/v1/session-agent-trace/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_AGENT_TRACE)),
    PUBLIC_SESSION_TURN_TIMINGS(Method.GET, "/v1/agents/sessions/{sessionId}/turn-timings",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_TURN_TIMINGS)),
    WEBSHELL_SESSION_TURN_TIMINGS(Method.POST, "/api/agent/web-shell/v1/session-turn-timings/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_TURN_TIMINGS)),
    WEBSHELL_WORKTREE_OPTIONS(Method.POST, "/api/agent/web-shell/v1/workspaces/worktrees/options",
            Surface.WEBSHELL, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    WEBSHELL_WORKTREE_QUERY(Method.POST, "/api/agent/web-shell/v1/workspaces/worktrees/query",
            Surface.WEBSHELL, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    WEBSHELL_WORKTREE_INSPECT(Method.POST, "/api/agent/web-shell/v1/workspaces/worktrees/inspect",
            Surface.WEBSHELL, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    WEBSHELL_WORKTREE_CLEANUP(Method.POST, "/api/agent/web-shell/v1/workspaces/worktrees/cleanup",
            Surface.WEBSHELL, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    PUBLIC_WORKTREE_OPTIONS(Method.GET, "/v1/agents/workspaces/{workspaceId}/worktrees/options",
            Surface.PUBLIC, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    PUBLIC_WORKTREE_QUERY(Method.GET, "/v1/agents/workspaces/{workspaceId}/worktrees",
            Surface.PUBLIC, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    PUBLIC_WORKTREE_INSPECT(Method.GET, "/v1/agents/workspaces/{workspaceId}/worktrees/{worktreeId}",
            Surface.PUBLIC, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    PUBLIC_WORKTREE_CLEANUP(Method.POST, "/v1/agents/workspaces/{workspaceId}/worktrees/{worktreeId}/cleanup",
            Surface.PUBLIC, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    PUBLIC_USER_MESSAGES_QUERY(Method.GET, "/v1/agents/sessions/{sessionId}/user-messages",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.USER_MESSAGE_QUERY)),
    PUBLIC_USER_MESSAGE_GET(Method.GET, "/v1/agents/sessions/{sessionId}/user-messages/{messageId}",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.USER_MESSAGE_GET)),
    PUBLIC_USER_MESSAGES_COMMAND(Method.POST, "/v1/agents/sessions/{sessionId}/user-messages",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.USER_MESSAGE_COMMAND)),
    WEBSHELL_USER_MESSAGES_QUERY(Method.POST, "/api/agent/web-shell/v1/user-messages/query",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.USER_MESSAGE_QUERY)),
    WEBSHELL_USER_MESSAGES_COMMAND(Method.POST, "/api/agent/web-shell/v1/user-messages/command",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.USER_MESSAGE_COMMAND)),
    INTERNAL_USER_MESSAGES_CLAIM(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/user-messages:claim",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_USER_MESSAGE_CLAIM)),
    // PublicAgentController: public Session surfaces.
    PUBLIC_SESSION_CREATE(Method.POST, "/v1/agents/sessions",
            Surface.PUBLIC, RuleClass.WORKSPACE_CREATE,
            EnumSet.of(Capability.SESSION_CREATE)),
    PUBLIC_SESSION_LIST(Method.GET, "/v1/agents/sessions",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_LIST)),
    PUBLIC_SESSION_GET(Method.GET, "/v1/agents/sessions/{sessionId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_GET)),
    PUBLIC_SESSION_ENVIRONMENT_GET(Method.GET, "/v1/agents/sessions/{sessionId}/environment",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_ENVIRONMENT_GET)),
    PUBLIC_SESSION_ENVIRONMENT_REPLACE(Method.PUT, "/v1/agents/sessions/{sessionId}/environment",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_ENVIRONMENT_REPLACE)),
    PUBLIC_SESSION_DISABLED_SKILLS_GET(Method.GET, "/v1/agents/sessions/{sessionId}/disabled-skills",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_DISABLED_SKILLS_GET)),
    PUBLIC_SESSION_DISABLED_SKILLS_REPLACE(Method.PUT, "/v1/agents/sessions/{sessionId}/disabled-skills",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_DISABLED_SKILLS_REPLACE)),
    PUBLIC_SESSION_INSTRUCTIONS_GET(Method.GET, "/v1/agents/sessions/{sessionId}/instructions",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_INSTRUCTIONS_GET)),
    PUBLIC_SESSION_INSTRUCTIONS_REPLACE(Method.PUT, "/v1/agents/sessions/{sessionId}/instructions",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_INSTRUCTIONS_REPLACE)),
    PUBLIC_SESSION_RECOVERY(Method.GET, "/v1/agents/sessions/{sessionId}/recovery",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_RECOVERY_QUERY)),
    PUBLIC_SESSION_RECOVERY_RECHECK(Method.POST, "/v1/agents/sessions/{sessionId}/recovery/recheck",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_RECOVERY_RECHECK)),
    PUBLIC_SESSION_RECOVERY_CONFIRM_REATTACH(Method.POST,
            "/v1/agents/sessions/{sessionId}/recovery/confirm-reattach",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_RECOVERY_CONFIRM_REATTACH)),
    PUBLIC_SESSION_RUNTIME_RETRY(Method.POST, "/v1/agents/sessions/{sessionId}/runtime/retry",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_RUNTIME_RETRY)),
    PUBLIC_SESSION_RENAME(Method.PATCH, "/v1/agents/sessions/{sessionId}",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_RENAME)),
    PUBLIC_SESSION_CLOSE(Method.POST,
            "/v1/agents/sessions/{sessionId}/close",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_CLOSE)),
    PUBLIC_SESSION_ARCHIVE(Method.POST,
            "/v1/agents/sessions/{sessionId}/archive",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_ARCHIVE)),
    PUBLIC_SESSION_UNARCHIVE(Method.POST,
            "/v1/agents/sessions/{sessionId}/unarchive",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_UNARCHIVE)),
    PUBLIC_SESSION_DELETE(Method.DELETE, "/v1/agents/sessions/{sessionId}",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_DELETE)),
    PUBLIC_OPERATION_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/operations/{operationId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_OPERATION_GET)),
    PUBLIC_CONTEXT_COMPRESSION(Method.POST, "/v1/agents/sessions/{sessionId}/compress",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.SESSION_CONTEXT_COMPRESSION)),
    PUBLIC_TURN_EVENTS(Method.POST, "/v1/agents/sessions/{sessionId}/events",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.TURN_SUBMIT, Capability.TURN_CANCEL)),
    PUBLIC_EVENT_LIST(Method.GET, "/v1/agents/sessions/{sessionId}/events",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TAIL_EVENTS)),
    PUBLIC_ITEM_LIST(Method.GET, "/v1/agents/sessions/{sessionId}/items",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.ITEM_LIST)),
    PUBLIC_TURN_LIST(Method.GET, "/v1/agents/sessions/{sessionId}/turns",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TURN_LIST)),
    PUBLIC_TURN_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/turns/{turnId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TURN_GET)),
    PUBLIC_TASK_LIST(Method.GET, "/v1/agents/sessions/{sessionId}/tasks",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TASK_LIST)),
    PUBLIC_TASK_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/tasks/{taskId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TASK_GET)),
    PUBLIC_TASK_EVENT_LIST(Method.GET,
            "/v1/agents/sessions/{sessionId}/tasks/{taskId}/events",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TASK_EVENT_LIST)),
    PUBLIC_TASK_CANCEL(Method.POST,
            "/v1/agents/sessions/{sessionId}/tasks/{taskId}/cancel",
            Surface.PUBLIC, RuleClass.TASK_OPERATOR,
            EnumSet.of(Capability.TASK_CANCEL)),
    // ManagedActionController: Action read and respond routes.
    PUBLIC_ACTION_LIST(Method.GET,
            "/v1/agents/sessions/{sessionId}/actions",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.ACTION_LIST)),
    PUBLIC_ACTION_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/actions/{actionId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.ACTION_GET)),
    PUBLIC_ACTION_RESPOND(Method.POST,
            "/v1/agents/sessions/{sessionId}/actions/{actionId}/responses",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.ACTION_RESPOND)),
    // ManagedArtifactController: tool-result and artifact routes.
    PUBLIC_TOOL_RESULT_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/items/{itemId}/tool-result",
            Surface.PUBLIC, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.TOOL_RESULT_GET)),
    PUBLIC_ARTIFACT_LIST(Method.GET,
            "/v1/agents/sessions/{sessionId}/artifacts",
            Surface.PUBLIC, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.ARTIFACT_LIST)),
    PUBLIC_ARTIFACT_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/artifacts/{artifactId}",
            Surface.PUBLIC, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.ARTIFACT_GET)),
    PUBLIC_ARTIFACT_CONTENT(Method.GET,
            "/v1/agents/sessions/{sessionId}/artifacts/{artifactId}/content",
            Surface.PUBLIC, RuleClass.READER_ACTOR_POLICY,
            EnumSet.of(Capability.ARTIFACT_CONTENT)),
    // ManagedDeliverableController: Session-scoped deliverable artifact routes.
    PUBLIC_DELIVERABLE_LIST(Method.GET,
            "/v1/agents/sessions/{sessionId}/deliverables",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.DELIVERABLE_LIST)),
    PUBLIC_DELIVERABLE_CREATE(Method.POST,
            "/v1/agents/sessions/{sessionId}/deliverables",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.DELIVERABLE_CREATE)),
    PUBLIC_DELIVERABLE_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/deliverables/{deliverableId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.DELIVERABLE_GET)),
    PUBLIC_DELIVERABLE_DELETE(Method.DELETE,
            "/v1/agents/sessions/{sessionId}/deliverables/{deliverableId}",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.DELIVERABLE_DELETE)),
    PUBLIC_DELIVERABLE_CONTENT(Method.GET,
            "/v1/agents/sessions/{sessionId}/deliverables/{deliverableId}/content",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.DELIVERABLE_CONTENT)),
    // ManagedHookController and ManagedMcpController: Session catalogs.
    PUBLIC_HOOK_CATALOG(Method.GET,
            "/v1/agents/sessions/{sessionId}/hook-catalog",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.HOOK_CATALOG)),
    PUBLIC_MCP_CATALOG(Method.GET,
            "/v1/agents/sessions/{sessionId}/mcp-catalog",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.MCP_CATALOG)),
    PUBLIC_MCP_MANAGEMENT(Method.GET,
            "/v1/agents/sessions/{sessionId}/mcp-management",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    PUBLIC_MCP_MANAGEMENT_SUBMIT(Method.POST,
            "/v1/agents/sessions/{sessionId}/mcp-management/commands",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    PUBLIC_MCP_MANAGEMENT_OPERATION(Method.GET,
            "/v1/agents/sessions/{sessionId}/mcp-management/commands/{operationId}",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    // WorkspaceDiscoveryController: Workspace discovery routes.
    PUBLIC_WORKSPACE_LIST(Method.GET, "/v1/agents/workspaces",
            Surface.PUBLIC, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.WORKSPACE_LIST)),
    PUBLIC_WORKSPACE_GET(Method.GET, "/v1/agents/workspaces/{workspaceId}",
            Surface.PUBLIC, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.WORKSPACE_GET)),
    PUBLIC_SESSION_EXTENSIONS_GET(Method.GET, "/v1/agents/sessions/{sessionId}/extensions",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_CONFIG_GET)),
    PUBLIC_SESSION_EXTENSIONS_LOOKUP(Method.POST, "/v1/agents/sessions/{sessionId}/extensions/operations/lookup",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_CONFIG_GET)),
    WEBSHELL_SESSION_EXTENSIONS_LOOKUP(Method.POST, "/api/agent/web-shell/v1/session-extensions/operations/lookup",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_CONFIG_GET)),
    PUBLIC_EXTENSION_IMPORT(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions/imports",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    PUBLIC_RUNTIME_SKILL_CANDIDATES(Method.GET, "/v1/agents/sessions/{sessionId}/extensions/skills/candidates",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    PUBLIC_RUNTIME_SKILL_SNAPSHOT(Method.POST, "/v1/agents/sessions/{sessionId}/extensions/skills/snapshot",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    PUBLIC_RUNTIME_SKILL_IMPORT(Method.POST, "/v1/agents/sessions/{sessionId}/extensions/skills/imports",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    WEBSHELL_RUNTIME_SKILL_CANDIDATES(Method.POST, "/api/agent/web-shell/v1/session-extensions/skills/candidates/query",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    WEBSHELL_RUNTIME_SKILL_SNAPSHOT(Method.POST, "/api/agent/web-shell/v1/session-extensions/skills/snapshot",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    WEBSHELL_RUNTIME_SKILL_IMPORT(Method.POST, "/api/agent/web-shell/v1/session-extensions/skills/imports",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    PUBLIC_EXTENSION_PREVIEW(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions/imports/preview",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    WEBSHELL_EXTENSION_PREVIEW(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/imports/preview",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    WEBSHELL_EXTENSION_IMPORT(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/imports",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    PUBLIC_EXTENSION_INSPECTION(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/packages/{packageRevision}/inspection",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_INSPECTION)),
    WEBSHELL_EXTENSION_INSPECTION(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/inspection/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_INSPECTION)),
    PUBLIC_EXTENSION_LOOKUP(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions/operations/lookup",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    WEBSHELL_EXTENSION_LOOKUP(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/operations/lookup",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    PUBLIC_SESSION_EXTENSIONS_APPLY(Method.POST, "/v1/agents/sessions/{sessionId}/extensions",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    PUBLIC_SESSION_EXTENSIONS_OPERATION(Method.GET, "/v1/agents/sessions/{sessionId}/extensions/operations/{operationId}",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_CONFIG_GET)),
    PUBLIC_SESSION_EXTENSIONS_CONTINUE(Method.POST, "/v1/agents/sessions/{sessionId}/extensions/operations/{operationId}/continue",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    PUBLIC_SESSION_EXTENSIONS_RECOVER(Method.POST, "/v1/agents/sessions/{sessionId}/extensions/operations/{operationId}/recover-previous",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    WEBSHELL_SESSION_EXTENSIONS_GET(Method.POST, "/api/agent/web-shell/v1/session-extensions/query",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_CONFIG_GET)),
    WEBSHELL_SESSION_EXTENSIONS_APPLY(Method.POST, "/api/agent/web-shell/v1/session-extensions/submit",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    WEBSHELL_SESSION_EXTENSIONS_CONTINUE(Method.POST, "/api/agent/web-shell/v1/session-extensions/continue",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    WEBSHELL_SESSION_EXTENSIONS_RECOVER(Method.POST, "/api/agent/web-shell/v1/session-extensions/recover-previous",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    PUBLIC_EXTENSION_LIST(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_LIST)),
    PUBLIC_EXTENSION_CREATE(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    PUBLIC_EXTENSION_SOURCE_IMPORT(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions/source-imports",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    PUBLIC_EXTENSION_SOURCE_RECEIPT(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/source-imports/{operationId}",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    PUBLIC_EXTENSION_SOURCE_LOOKUP(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/source-imports",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    PUBLIC_EXTENSION_PUBLISH(Method.PUT, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/packages/{packageDigest}",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    PUBLIC_EXTENSION_GET(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/packages/{packageRevision}",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_GET)),
    PUBLIC_EXTENSION_ARCHIVE(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/packages/{packageRevision}/archive",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_ARCHIVE)),
    PUBLIC_EXTENSION_SETTINGS_GET(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/settings",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_SETTINGS_GET)),
    PUBLIC_EXTENSION_SETTINGS_SET(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/settings",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_SETTINGS_SET)),
    PUBLIC_EXTENSION_OPERATION(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/operations/{operationId}",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    WEBSHELL_EXTENSION_LIST(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_LIST)),
    WEBSHELL_EXTENSION_PUBLISH(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/publish",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    WEBSHELL_EXTENSION_GET(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/packages/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_GET)),
    WEBSHELL_EXTENSION_SETTINGS_GET(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/settings/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_SETTINGS_GET)),
    WEBSHELL_EXTENSION_SETTINGS_SET(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/settings/submit",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_SETTINGS_SET)),
    WEBSHELL_EXTENSION_OPERATION(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/operations/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    // ManagedChannelController: tenant-scoped channel resources (H5c), read
    // over the registered connections and filtered below the Workspace read
    // grant inside the service.
    PUBLIC_CHANNEL_LIST(Method.GET, "/v1/agent-channels",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.CHANNEL_LIST)),
    PUBLIC_CHANNEL_DELIVERY_LIST(Method.GET,
            "/v1/agent-channels/{channelId}/deliveries",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.CHANNEL_DELIVERY_LIST)),
    PUBLIC_CHANNEL_DELIVERY_GET(Method.GET,
            "/v1/agent-channels/{channelId}/deliveries/{deliveryId}",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.CHANNEL_DELIVERY_GET)),
    // ManagedChannelAdapterController: the trusted adapter surface (H5b/H5c
    // and the PR-watch bound-session slice), mounted on the isolated internal
    // listener behind qwen.managed-agent.channels.enabled. The tenant header
    // is the whole per-request admission; the deployment boundary authorizes
    // the adapter, and the service validates the channel and its Workspace.
    INTERNAL_CHANNEL_ADAPTER_REGISTER(Method.PUT,
            "/internal/managed-channels/v1/channels/{channelId}",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_REGISTER)),
    INTERNAL_CHANNEL_ADAPTER_DISCONNECT(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/disconnect",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_DISCONNECT)),
    INTERNAL_CHANNEL_ADAPTER_INBOUND(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/inbound",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_INBOUND)),
    INTERNAL_CHANNEL_ADAPTER_DELIVERY_CLAIM(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/deliveries:claim",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_DELIVERY_CLAIM)),
    INTERNAL_CHANNEL_ADAPTER_DELIVERY_RECEIPT(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/deliveries/{deliveryId}:receipt",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_DELIVERY_RECEIPT)),
    INTERNAL_CHANNEL_ADAPTER_DELIVERY_RESEND(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/deliveries/{deliveryId}:resend",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_DELIVERY_RESEND)),
    INTERNAL_PR_WATCH_BINDING_CREATE(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/pr-watch:create",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.PR_WATCH_BINDING_CREATE)),
    INTERNAL_PR_WATCH_BINDING_LIST(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/pr-watch:list",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.PR_WATCH_BINDING_LIST)),
    INTERNAL_PR_WATCH_BINDING_RETIRE(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/pr-watch:retire",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.PR_WATCH_BINDING_RETIRE)),
    INTERNAL_PR_WATCH_INJECT(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/pr-watch:inject",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.PR_WATCH_INJECT)),
    // AgentDefinitionController: tenant-scoped agent definition routes.
    PUBLIC_AGENT_DEFINITION_CREATE(Method.POST, "/v1/agents",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.AGENT_DEFINITION_CREATE)),
    PUBLIC_AGENT_DEFINITION_GET(Method.GET, "/v1/agents/{agentId}",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.AGENT_DEFINITION_GET)),
    PUBLIC_AGENT_DEFINITION_UPDATE(Method.POST, "/v1/agents/{agentId}",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.AGENT_DEFINITION_UPDATE)),
    // ManagedAutomationController (H6b): definitions and occurrences of the
    // Workspace-bound Session their creator owns. Reads follow the Workspace
    // read grant (an unreadable definition answers 404 automation_not_found);
    // mutations are the creator's, with the owner family's refusal.
    PUBLIC_AUTOMATION_CREATE(Method.POST, "/v1/agent-automations",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.AUTOMATION_CREATE)),
    PUBLIC_AUTOMATION_LIST(Method.GET, "/v1/agent-automations",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.AUTOMATION_LIST)),
    PUBLIC_AUTOMATION_GET(Method.GET, "/v1/agent-automations/{automationId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.AUTOMATION_GET)),
    PUBLIC_AUTOMATION_UPDATE(Method.POST,
            "/v1/agent-automations/{automationId}",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.AUTOMATION_UPDATE)),
    PUBLIC_AUTOMATION_RETIRE(Method.DELETE,
            "/v1/agent-automations/{automationId}",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.AUTOMATION_RETIRE)),
    PUBLIC_AUTOMATION_RUN(Method.POST,
            "/v1/agent-automations/{automationId}/runs",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.AUTOMATION_RUN)),
    PUBLIC_AUTOMATION_RUN_LIST(Method.GET,
            "/v1/agent-automations/{automationId}/runs",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.AUTOMATION_RUN_LIST)),
    // WebShellAgentController: WebShell Session surfaces.
    WEBSHELL_TASK_LIST(Method.POST, "/api/agent/web-shell/v1/tasks/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.TASK_LIST)),
    WEBSHELL_TASK_GET(Method.POST, "/api/agent/web-shell/v1/tasks/get",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.TASK_GET)),
    WEBSHELL_TASK_EVENT_LIST(Method.POST,
            "/api/agent/web-shell/v1/tasks/events/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.TASK_EVENT_LIST)),
    WEBSHELL_TASK_CANCEL(Method.POST, "/api/agent/web-shell/v1/tasks/cancel",
            Surface.WEBSHELL, RuleClass.TASK_OPERATOR,
            EnumSet.of(Capability.TASK_CANCEL)),
    WEBSHELL_SESSION_LIST(Method.POST, "/api/agent/web-shell/v1/sessions/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.SESSION_LIST)),
    WEBSHELL_SESSION_SEARCH(Method.POST, "/api/agent/web-shell/v1/sessions/search",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.SESSION_SEARCH)),
    WEBSHELL_SESSION_GET(Method.POST, "/api/agent/web-shell/v1/sessions/get",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.SESSION_GET)),
    WEBSHELL_SESSION_RECOVERY(Method.POST, "/api/agent/web-shell/v1/session-recovery/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.SESSION_RECOVERY_QUERY)),
    WEBSHELL_SESSION_RECOVERY_RECHECK(Method.POST, "/api/agent/web-shell/v1/session-recovery/recheck",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_RECOVERY_RECHECK)),
    WEBSHELL_SESSION_RECOVERY_CONFIRM_REATTACH(Method.POST,
            "/api/agent/web-shell/v1/session-recovery/confirm-reattach",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_RECOVERY_CONFIRM_REATTACH)),
    WEBSHELL_SESSION_RENAME(Method.POST, "/api/agent/web-shell/v1/sessions/rename",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_RENAME)),
    WEBSHELL_SESSION_EXPORT(Method.POST, "/api/agent/web-shell/v1/sessions/export/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.ITEM_LIST)),
    WEBSHELL_TRANSCRIPT(Method.POST,
            "/api/agent/web-shell/v1/transcript/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.TRANSCRIPT_QUERY)),
    WEBSHELL_TRANSCRIPT_ITEMS(Method.POST,
            "/api/agent/web-shell/v1/transcript/items/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.ITEM_LIST)),
    WEBSHELL_EVENT_STREAM(Method.POST, "/api/agent/web-shell/v1/events/stream",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.TAIL_EVENTS)),
    WEBSHELL_SESSION_CREATE(Method.POST,
            "/api/agent/web-shell/v1/sessions/create",
            Surface.WEBSHELL, RuleClass.WORKSPACE_CREATE,
            EnumSet.of(Capability.SESSION_CREATE)),
    WEBSHELL_SESSION_USER_SHELL(Method.POST,
            "/api/agent/web-shell/v1/sessions/shell",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_USER_SHELL)),
    WEBSHELL_SESSION_TERMINAL_TICKET(Method.POST,
            "/api/agent/web-shell/v1/sessions/terminal-ticket",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_TERMINAL_TICKET)),
    WEBSHELL_TURN_SUBMIT(Method.POST, "/api/agent/web-shell/v1/turns/submit",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.TURN_SUBMIT)),
    WEBSHELL_TURN_CANCEL(Method.POST, "/api/agent/web-shell/v1/turns/cancel",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.TURN_CANCEL)),
    WEBSHELL_SESSION_CLOSE(Method.POST, "/api/agent/web-shell/v1/sessions/close",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_CLOSE)),
    WEBSHELL_SESSION_ARCHIVE(Method.POST,
            "/api/agent/web-shell/v1/sessions/archive",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_ARCHIVE)),
    WEBSHELL_SESSION_DELETE(Method.POST,
            "/api/agent/web-shell/v1/sessions/delete",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_DELETE)),
    WEBSHELL_SESSION_UNARCHIVE(Method.POST,
            "/api/agent/web-shell/v1/sessions/unarchive",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_UNARCHIVE)),
    WEBSHELL_OPERATION_GET(Method.POST,
            "/api/agent/web-shell/v1/operations/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.SESSION_OPERATION_GET)),
    WEBSHELL_CONTEXT_COMPRESSION(Method.POST, "/api/agent/web-shell/v1/sessions/compress",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.SESSION_CONTEXT_COMPRESSION)),
    WEBSHELL_ACTION_LIST(Method.POST, "/api/agent/web-shell/v1/actions/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.ACTION_LIST)),
    WEBSHELL_ACTION_QUERY_BATCH(Method.POST, "/api/agent/web-shell/v1/actions/query-batch",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.ACTION_LIST)),
    WEBSHELL_ACTION_GET(Method.POST, "/api/agent/web-shell/v1/actions/get",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.ACTION_GET)),
    WEBSHELL_ACTION_RESPOND(Method.POST,
            "/api/agent/web-shell/v1/actions/respond",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.ACTION_RESPOND)),
    WEBSHELL_TOOL_DETAILS_GET(Method.POST,
            "/api/agent/web-shell/v1/tool-details/get",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.TOOL_RESULT_GET)),
    WEBSHELL_TOOL_DETAILS_BATCH_GET(Method.POST,
            "/api/agent/web-shell/v1/tool-details/batch-get",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.TOOL_RESULT_GET)),
    WEBSHELL_TOOL_RESULT_GET(Method.POST,
            "/api/agent/web-shell/v1/tool-results/get",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.TOOL_RESULT_GET)),
    WEBSHELL_ARTIFACT_GET(Method.POST, "/api/agent/web-shell/v1/artifacts/get",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.ARTIFACT_GET)),
    WEBSHELL_ARTIFACT_LIST(Method.POST,
            "/api/agent/web-shell/v1/artifacts/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.ARTIFACT_LIST)),
    WEBSHELL_DELIVERABLE_LIST(Method.POST,
            "/api/agent/web-shell/v1/deliverables/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.DELIVERABLE_LIST)),
    WEBSHELL_DELIVERABLE_GET(Method.POST,
            "/api/agent/web-shell/v1/deliverables/get",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.DELIVERABLE_GET)),
    WEBSHELL_DELIVERABLE_CREATE(Method.POST,
            "/api/agent/web-shell/v1/deliverables/create",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.DELIVERABLE_CREATE)),
    WEBSHELL_DELIVERABLE_DELETE(Method.POST,
            "/api/agent/web-shell/v1/deliverables/delete",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.DELIVERABLE_DELETE)),
    WEBSHELL_WORKSPACE_ARTIFACT_LIST(Method.POST,
            "/api/agent/web-shell/v1/workspaces/artifacts/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_ARTIFACT,
            EnumSet.of(Capability.WORKSPACE_ARTIFACT_LIST)),
    WEBSHELL_WORKSPACE_LIST(Method.POST,
            "/api/agent/web-shell/v1/workspaces/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.WORKSPACE_LIST)),
    WEBSHELL_WORKSPACE_ORDER_GET(Method.POST,
            "/api/agent/web-shell/v1/workspaces/order/query",
            Surface.WEBSHELL, RuleClass.PERSONAL_INSTRUCTIONS,
            EnumSet.of(Capability.WORKSPACE_ORDER_GET)),
    WEBSHELL_WORKSPACE_ORDER_SET(Method.POST,
            "/api/agent/web-shell/v1/workspaces/order/set",
            Surface.WEBSHELL, RuleClass.PERSONAL_INSTRUCTIONS,
            EnumSet.of(Capability.WORKSPACE_ORDER_SET)),
    WEBSHELL_WORKSPACE_GET(Method.POST,
            "/api/agent/web-shell/v1/workspaces/get",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.WORKSPACE_GET)),
    WEBSHELL_RUNTIME_NODE_LIST(Method.POST,
            "/api/agent/web-shell/v1/runtime-nodes/query",
            Surface.WEBSHELL, RuleClass.RUNTIME_NODE_ACCESS,
            EnumSet.of(Capability.RUNTIME_NODE_LIST)),
    WEBSHELL_WORKSPACE_DIRECTORY_CHECK(Method.POST,
            "/api/agent/web-shell/v1/workspaces/check-directory",
            Surface.WEBSHELL, RuleClass.RUNTIME_NODE_ACCESS,
            EnumSet.of(Capability.WORKSPACE_DIRECTORY_CHECK)),
    WEBSHELL_WORKSPACE_REGISTER(Method.POST,
            "/api/agent/web-shell/v1/workspaces/register",
            Surface.WEBSHELL, RuleClass.RUNTIME_NODE_ACCESS,
            EnumSet.of(Capability.WORKSPACE_REGISTER)),
    WEBSHELL_WORKSPACE_REGISTRATION_GET(Method.POST,
            "/api/agent/web-shell/v1/workspaces/operations/get",
            Surface.WEBSHELL, RuleClass.WORKSPACE_REGISTRATION_OWNER,
            EnumSet.of(Capability.WORKSPACE_REGISTRATION_GET)),
    WEBSHELL_WORKSPACE_CREATE(Method.POST,
            "/api/agent/web-shell/v1/workspaces/create",
            Surface.WEBSHELL, RuleClass.WORKSPACE_ALLOCATION,
            EnumSet.of(Capability.WORKSPACE_CREATE)),
    WEBSHELL_WORKSPACE_RENAME(Method.POST,
            "/api/agent/web-shell/v1/workspaces/rename",
            Surface.WEBSHELL, RuleClass.WORKSPACE_OWNER,
            EnumSet.of(Capability.WORKSPACE_RENAME)),
    WEBSHELL_WORKSPACE_REMOVE(Method.POST,
            "/api/agent/web-shell/v1/workspaces/remove",
            Surface.WEBSHELL, RuleClass.WORKSPACE_OWNER,
            EnumSet.of(Capability.WORKSPACE_REMOVE)),
    WEBSHELL_WORKSPACE_REMOVED_QUERY(Method.POST,
            "/api/agent/web-shell/v1/workspaces/removed/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_OWNER,
            EnumSet.of(Capability.WORKSPACE_REMOVED_QUERY)),
    WEBSHELL_WORKSPACE_RESTORE(Method.POST,
            "/api/agent/web-shell/v1/workspaces/restore",
            Surface.WEBSHELL, RuleClass.WORKSPACE_OWNER,
            EnumSet.of(Capability.WORKSPACE_RESTORE)),
    WEBSHELL_WORKSPACE_DIRECTORIES(Method.POST,
            "/api/agent/web-shell/v1/workspaces/directories/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_ALLOCATION,
            EnumSet.of(Capability.WORKSPACE_DIRECTORIES)),
    WEBSHELL_WORKSPACE_FILES_QUERY(Method.POST,
            "/api/agent/web-shell/v1/workspaces/files/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES,
            EnumSet.of(Capability.WORKSPACE_FILES_QUERY)),
    WEBSHELL_WORKSPACE_FILES_READ(Method.POST,
            "/api/agent/web-shell/v1/workspaces/files/read",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES,
            EnumSet.of(Capability.WORKSPACE_FILES_READ)),
    WEBSHELL_WORKSPACE_FILES_SAVE(Method.POST,
            "/api/agent/web-shell/v1/workspaces/files/save",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES,
            EnumSet.of(Capability.WORKSPACE_FILES_SAVE)),
    WEBSHELL_WORKSPACE_FILES_UPLOAD(Method.POST,
            "/api/agent/web-shell/v1/workspaces/files/upload",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES,
            EnumSet.of(Capability.WORKSPACE_FILES_UPLOAD)),
    WEBSHELL_WORKSPACE_FILES_UPLOAD_QUERY(Method.POST,
            "/api/agent/web-shell/v1/workspaces/files/uploads/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES,
            EnumSet.of(Capability.WORKSPACE_FILES_UPLOAD_QUERY)),
    WEBSHELL_MODEL_PREFERENCES_QUERY(Method.POST,
            "/api/agent/web-shell/v1/model-preferences/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_MODEL_PREFERENCES,
            EnumSet.of(Capability.MODEL_PREFERENCES_QUERY)),
    WEBSHELL_MODEL_PREFERENCES_UPDATE(Method.POST,
            "/api/agent/web-shell/v1/model-preferences/update",
            Surface.WEBSHELL, RuleClass.WORKSPACE_MODEL_PREFERENCES,
            EnumSet.of(Capability.MODEL_PREFERENCES_UPDATE)),
    WEBSHELL_SESSION_OPTIONS(Method.POST,
            "/api/agent/web-shell/v1/session-options/query",
            Surface.WEBSHELL, RuleClass.SESSION_OPTIONS,
            EnumSet.of(Capability.SESSION_OPTIONS)),
    WEBSHELL_SESSION_MODELS(Method.POST,
            "/api/agent/web-shell/v1/session-models/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.SESSION_MODELS)),
    PUBLIC_SESSION_SKILLS(Method.GET,
            "/v1/agents/sessions/{sessionId}/skills",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_SKILLS)),
    WEBSHELL_SESSION_SKILLS(Method.POST,
            "/api/agent/web-shell/v1/session-skills/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.SESSION_SKILLS)),
    WEBSHELL_SESSION_MCP(Method.POST,
            "/api/agent/web-shell/v1/session-mcp/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.SESSION_MCP)),
    WEBSHELL_SESSION_MODEL_CHANGE(Method.POST,
            "/api/agent/web-shell/v1/session-models/change",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_MODEL_CHANGE)),
    WEBSHELL_MCP_MANAGEMENT(Method.POST,
            "/api/agent/web-shell/v1/session-mcp/management/query",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    WEBSHELL_MCP_MANAGEMENT_SUBMIT(Method.POST,
            "/api/agent/web-shell/v1/session-mcp/management/submit",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    WEBSHELL_MCP_MANAGEMENT_OPERATION(Method.POST,
            "/api/agent/web-shell/v1/session-mcp/management/operations/query",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    WEBSHELL_SESSION_APPROVAL(Method.POST,
            "/api/agent/web-shell/v1/session-approval/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.SESSION_APPROVAL)),
    WEBSHELL_SESSION_APPROVAL_CHANGE(Method.POST,
            "/api/agent/web-shell/v1/session-approval/change",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_APPROVAL_CHANGE)),
    // ManagedSessionStoreController: internal writer routes.
    INTERNAL_EXTERNAL_STORAGE_REGISTER(Method.POST,
            "/internal/managed-workspaces/v1/storage:register-external",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.EXTERNAL_STORAGE_REGISTER)),
    INTERNAL_EXTERNAL_STORAGE_UPDATE_CAPABILITIES(Method.POST,
            "/internal/managed-workspaces/v1/storage:update-capabilities",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.EXTERNAL_STORAGE_UPDATE_CAPABILITIES)),
    INTERNAL_EXTERNAL_WORKSPACE_MANAGE(Method.POST,
            "/internal/managed-workspaces/v1/workspace:manage-external",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.EXTERNAL_WORKSPACE_MANAGE)),
    INTERNAL_EXTERNAL_WORKSPACE_MATERIALIZE(Method.POST,
            "/internal/managed-workspaces/v1/workspace:materialize-external",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.EXTERNAL_WORKSPACE_MATERIALIZE)),
    INTERNAL_EXTERNAL_WORKSPACE_RELEASE(Method.POST,
            "/internal/managed-workspaces/v1/workspace:release-external",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.EXTERNAL_WORKSPACE_RELEASE)),
    INTERNAL_DEFAULT_USER_INSTRUCTIONS_GET(Method.GET,
            "/internal/managed-workspaces/v1/default-user-instructions",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.DEFAULT_USER_INSTRUCTIONS_GET)),
    INTERNAL_DEFAULT_USER_INSTRUCTIONS_SET(Method.POST,
            "/internal/managed-workspaces/v1/default-user-instructions",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.DEFAULT_USER_INSTRUCTIONS_SET)),
    INTERNAL_WORKSPACE_INSTRUCTIONS_GET(Method.GET,
            "/internal/managed-workspaces/v1/workspaces/{workspaceId}/instructions",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.OPERATOR_WORKSPACE_INSTRUCTIONS_GET)),
    INTERNAL_WORKSPACE_INSTRUCTIONS_SYNC(Method.POST,
            "/internal/managed-workspaces/v1/workspaces/{workspaceId}/instructions",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.WORKSPACE_INSTRUCTIONS_SYNC)),
    INTERNAL_WORKSPACE_RULES_GET(Method.GET,
            "/internal/managed-workspaces/v1/workspaces/{workspaceId}/rules",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.OPERATOR_WORKSPACE_RULES_GET)),
    INTERNAL_WORKSPACE_RULES_SYNC(Method.POST,
            "/internal/managed-workspaces/v1/workspaces/{workspaceId}/rules",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.WORKSPACE_RULES_SYNC)),
    INTERNAL_MODEL_CATALOG_GET(Method.GET,
            "/internal/managed-model-catalog/v1/catalog",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.MODEL_CATALOG_GET)),
    INTERNAL_MODEL_CATALOG_PUT(Method.PUT,
            "/internal/managed-model-catalog/v1/catalog",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.MODEL_CATALOG_PUT)),
    INTERNAL_MODEL_CATALOG_DELETE(Method.DELETE,
            "/internal/managed-model-catalog/v1/catalog",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.MODEL_CATALOG_DELETE)),
    INTERNAL_OPS_CLUSTER_SUMMARY(Method.GET,
            "/internal/managed-ops/v1/cluster/summary",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.OPS_CLUSTER_SUMMARY)),
    INTERNAL_OPS_HARNESS_FLEET(Method.GET,
            "/internal/managed-ops/v1/harness/fleet",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.OPS_HARNESS_FLEET)),
    INTERNAL_OPS_HARNESS_DRAIN(Method.POST,
            "/internal/managed-ops/v1/harness/{instanceId}:drain",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.OPS_HARNESS_DRAIN)),
    INTERNAL_OPS_RECOVERY_INBOX(Method.GET,
            "/internal/managed-ops/v1/recovery/inbox",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.OPS_RECOVERY_INBOX)),
    INTERNAL_OPS_TENANTS_TOP(Method.GET,
            "/internal/managed-ops/v1/tenants/top",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.OPS_TENANTS_TOP)),
    INTERNAL_OPS_TENANT_THROTTLE(Method.POST,
            "/internal/managed-ops/v1/tenants/{tenantId}/throttle",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.OPS_TENANT_THROTTLE)),
    INTERNAL_OPS_QUEUES_SUMMARY(Method.GET,
            "/internal/managed-ops/v1/queues/summary",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.OPS_QUEUES_SUMMARY)),
    INTERNAL_OPS_RUNTIME_WORK(Method.GET,
            "/internal/managed-ops/v1/runtime/work",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.OPS_RUNTIME_WORK)),
    INTERNAL_OPS_UI_INDEX(Method.GET,
            "/internal/managed-ops/v1/ui",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR_ASSET,
            EnumSet.of(Capability.OPS_UI_INDEX)),
    INTERNAL_OPS_UI_STYLES(Method.GET,
            "/internal/managed-ops/v1/ui/styles.css",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR_ASSET,
            EnumSet.of(Capability.OPS_UI_STYLES)),
    INTERNAL_OPS_UI_SCRIPT(Method.GET,
            "/internal/managed-ops/v1/ui/app.js",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR_ASSET,
            EnumSet.of(Capability.OPS_UI_SCRIPT)),
    INTERNAL_APPROVAL_QUERY(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/approval:query",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_APPROVAL_QUERY)),
    INTERNAL_SHELL_ENVIRONMENT_QUERY(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/shell-environment:query",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_SHELL_ENVIRONMENT_QUERY)),
    INTERNAL_TURN_SETTINGS_QUERY(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/turn-settings:query",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TURN_SETTINGS_QUERY)),
    INTERNAL_SKILL_GRANTS_QUERY(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/skill-grants:query",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_SKILL_GRANTS_QUERY)),
    INTERNAL_MODEL_CONFIG_QUERY(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/model-config:query",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_MODEL_CONFIG_QUERY)),
    INTERNAL_EXECUTION_AUTHORIZE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/execution:authorize",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_EXECUTION_AUTHORIZE)),
    INTERNAL_LIFECYCLE_AUTHORIZE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/lifecycle:authorize",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_LIFECYCLE_AUTHORIZE)),
    INTERNAL_WRITER_ACQUIRE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/writers:acquire",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_WRITER_ACQUIRE)),
    INTERNAL_WRITER_RENEW(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/writers:renew",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_WRITER_RENEW)),
    INTERNAL_WRITER_SEAL(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/writers:seal",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_WRITER_SEAL)),
    INTERNAL_WRITER_QUIESCE_OWNERSHIP(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/writers:quiesce-ownership",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_WRITER_SEAL)),
    INTERNAL_WRITER_RELEASE_OWNERSHIP(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/writers:release-ownership",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_WRITER_SEAL)),
    INTERNAL_RECOVERY_BLOCK(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/recovery:block",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RECOVERY_BLOCK)),
    INTERNAL_EVENT_INGEST(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/events:ingest",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_EVENT_INGEST)),
    INTERNAL_TRANSACTION_COMMIT(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/transactions:commit",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_COMMIT)),
    INTERNAL_TRANSACTION_COMMIT_V2(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/transactions:commit-v2",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_COMMIT)),
    INTERNAL_TRANSACTION_COMMIT_BATCH(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/transactions:commit-batch",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_COMMIT)),
    INTERNAL_RECOVERY_IMAGE_GET(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/recovery-images/{imageId}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RECOVERY_IMAGE_GET)),
    INTERNAL_RECOVERY_IMAGE_PUBLISH(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/recovery-images:publish",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RECOVERY_IMAGE_PUBLISH)),
    INTERNAL_RESTORE(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/restore",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESTORE)),
    INTERNAL_TOOL_RESULT_PUBLISH(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/tool-results:publish",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TOOL_RESULT_PUBLISH)),
    INTERNAL_TRANSACTION_LIST(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/transactions",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_LIST)),
    INTERNAL_TRANSACTION_RECENT(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/transactions:recent",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_LIST)),
    INTERNAL_TRANSACTION_LOOKUP(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/transactions:lookup",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_LIST)),
    INTERNAL_RESOURCE_GET(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/resources/{resourceId}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESOURCE_GET)),
    INTERNAL_RESOURCE_READ_BATCH(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/resources:read-batch",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESOURCE_GET)),
    INTERNAL_RESOURCE_ALLOCATE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/resources:allocate",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESOURCE_ALLOCATE)),
    INTERNAL_RESOURCE_UPLOAD(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/resources/{resourceId}:upload",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESOURCE_UPLOAD)),
    INTERNAL_RESOURCE_FINALIZE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/resources/{resourceId}:finalize",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESOURCE_FINALIZE)),
    INTERNAL_SNAPSHOT_PUBLISH(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/journal-snapshots:publish",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_SNAPSHOT_PUBLISH)),
    INTERNAL_SNAPSHOT_GET(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/journal-snapshots/{snapshotId}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_SNAPSHOT_GET)),
    INTERNAL_SNAPSHOT_PAGES(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/journal-snapshots/{snapshotId}/pages",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_SNAPSHOT_PAGES)),
    // ToolPublicationController: internal publication routes.
    INTERNAL_PUB_GRANT(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/grants",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_GRANT)),
    INTERNAL_PUB_SEGMENT(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/segments"
                    + "/{streamId}/{ordinal}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_SEGMENT)),
    INTERNAL_PUB_RESOURCE(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/resources/{kind}/{slot}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_RESOURCE)),
    INTERNAL_PUB_STREAM_SEAL(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/streams/{streamId}/seal",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_STREAM_SEAL)),
    INTERNAL_PUB_STREAM_PREFIX(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/streams/{streamId}"
                    + "/prefix",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_STREAM_PREFIX)),
    INTERNAL_PUB_FINISH(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/finish",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_FINISH)),
    INTERNAL_PUB_OPERATION_GET(Method.GET,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/operations"
                    + "/{operationId}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_OPERATION_GET)),
    INTERNAL_PUB_OPERATION_RECOVER(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/operations"
                    + "/{operationId}/recover",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_OPERATION_RECOVER)),
    INTERNAL_PUB_FINISHED(Method.GET,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/finished",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_FINISHED)),
    INTERNAL_PUB_ADMISSION_PREPARE(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/admissions/prepare",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_ADMISSION_PREPARE)),
    INTERNAL_PUB_RECEIPT_VERIFY(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/receipts/verify",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_RECEIPT_VERIFY)),
    INTERNAL_PUB_RECEIPT_COMMIT(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/receipts/commit",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_RECEIPT_COMMIT)),
    INTERNAL_PUB_RANGE(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/range",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_RANGE)),
    WEBSHELL_STATUS_SUMMARY(Method.POST,
            "/api/agent/web-shell/v1/status/summary",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.STATUS_SUMMARY)),
    WEBSHELL_STATUS_SESSIONS_QUERY(Method.POST,
            "/api/agent/web-shell/v1/status/sessions/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.STATUS_SESSIONS_QUERY)),
    WEBSHELL_STATUS_INCIDENTS_QUERY(Method.POST,
            "/api/agent/web-shell/v1/status/incidents/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.STATUS_INCIDENTS_QUERY)),
    WEBSHELL_STATUS_CHANNEL_DELIVERIES_RETRY(Method.POST,
            "/api/agent/web-shell/v1/status/channel-deliveries/retry",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.STATUS_CHANNEL_DELIVERIES_RETRY)),
    WEBSHELL_STATUS_USAGE_QUERY(Method.POST,
            "/api/agent/web-shell/v1/status/usage/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.STATUS_USAGE_QUERY)),
    WEBSHELL_STATUS_PERFORMANCE_QUERY(Method.POST,
            "/api/agent/web-shell/v1/status/performance/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.STATUS_PERFORMANCE_QUERY));

    private final String method;
    private final String template;
    private final Surface surface;
    private final RuleClass ruleClass;
    private final Set<Capability> capabilities;

    SurfaceRegistry(Method method, String template, Surface surface,
            RuleClass ruleClass, Set<Capability> capabilities) {
        this.method = method.value;
        this.template = template;
        this.surface = surface;
        this.ruleClass = ruleClass;
        // An EnumSet iterates in ordinal order and unmodifiableSet
        // preserves that backing order, so a multi-capability route's
        // first capability is its lowest-ordinal one (the dual-purpose
        // events route relies on TURN_SUBMIT first; the acceptance walk
        // keys bodies and expected statuses off it, and
        // SurfaceRegistryGateTest pins it). Set.copyOf has unspecified
        // iteration order and must stay off this path.
        this.capabilities =
                java.util.Collections.unmodifiableSet(capabilities);
    }

    /** The HTTP method of the route, as the mapping declares it. */
    public String method() {
        return method;
    }

    /** The full path template, spelled as on the controller mapping. */
    public String template() {
        return template;
    }

    public Surface surface() {
        return surface;
    }

    public RuleClass ruleClass() {
        return ruleClass;
    }

    /** One or more capabilities; a dual-purpose route carries its set. */
    public Set<Capability> capabilities() {
        return capabilities;
    }

    /** The route key the gate matches against Spring handler mappings. */
    public String routeKey() {
        return method + " " + template;
    }

    /** HTTP methods as the mapping annotations declare them. */
    private enum Method {
        GET("GET"), POST("POST"), PUT("PUT"), PATCH("PATCH"), DELETE("DELETE");

        private final String value;

        Method(String value) {
            this.value = value;
        }
    }

    /** The surface a route is served on. */
    public enum Surface {
        /** The public surface ({@code /v1/agents/**}). */
        PUBLIC,
        /** The WebShell surface ({@code /api/agent/web-shell/v1/**}). */
        WEBSHELL,
        /** The internal writer surface ({@code /internal/**}). */
        INTERNAL
    }

    /**
     * A capability id: the admission-stable unit a route belongs to. The
     * public and WebShell twins of one capability share its id; the
     * dual-purpose {@code POST /v1/agents/sessions/{sessionId}/events} route
     * carries both {@link #TURN_SUBMIT} and {@link #TURN_CANCEL}.
     */
    public enum Capability {
        MANAGED_ACP,
        SIDE_QUERY_CREATE, SIDE_QUERY_LIST, SIDE_QUERY_CONTEXT, SIDE_QUERY_GET, SIDE_QUERY_CANCEL, SIDE_QUERY_STREAM,
        STORE_SIDE_QUERY,
        STORE_SESSION_IMPORT,
        SESSION_IMPORT_CREATE, SESSION_IMPORT_GET, SESSION_IMPORT_CANCEL,
        CLIENT_FILES_REGISTER, CLIENT_FILES_UNREGISTER, CLIENT_FILES_STATUS, CLIENT_FILES_STREAM, CLIENT_FILES_RESPOND,
        INTERNAL_CLIENT_FILES_MCP,
        HARNESS_WORK_POLL, HARNESS_WORK_REPLY, HARNESS_WORK_ABANDON,
        MANAGED_OPS_STATUS,
        MEMORY_STORE_CREATE, MEMORY_STORE_LIST, STORE_MEMORY_QUERY,
        SESSION_CONTEXT_USAGE, SESSION_COMPONENT_TIMINGS, SESSION_TURN_TIMELINE,
        SESSION_MODEL_STATISTICS, MODEL_HEALTH, SESSION_RESOURCES, SESSION_AGENT_TRACE,
        SESSION_ACTIVITY_STATS, SESSION_ACTIVITY, SESSION_TURN_TIMINGS,
        SESSION_WORKTREE,
        SESSION_PR_BIND, SESSION_PR_UNBIND, SESSION_PR_REFRESH,
        WORKSPACE_GIT_INSPECT, WORKSPACE_GIT_MUTATE, WORKSPACE_GIT_CLONE, WORKSPACE_GIT_READ,
        WORKSPACE_GITHUB_PRS, WORKSPACE_GITHUB_PRS_PREVIEW,
        WORKSPACE_GITHUB_PRS_PREVIEW_CHECKS, WORKSPACE_GITHUB_PR_RESOLVE, WORKSPACE_GITHUB_PR_FILES,
        WORKSPACE_GITHUB_CREDENTIALS_STATUS, WORKSPACE_GITHUB_CREDENTIALS_SET,
        STORE_SESSION_PR_RECORD,
        EXTERNAL_STORAGE_REGISTER,
        EXTERNAL_STORAGE_UPDATE_CAPABILITIES,
        EXTERNAL_WORKSPACE_MANAGE,
        EXTERNAL_WORKSPACE_MATERIALIZE,
        EXTERNAL_WORKSPACE_RELEASE,
        WORKSPACE_INSTRUCTIONS_GET, WORKSPACE_INSTRUCTIONS_SET, USER_INSTRUCTIONS_GET, USER_INSTRUCTIONS_SET,
        DEFAULT_USER_INSTRUCTIONS_GET, DEFAULT_USER_INSTRUCTIONS_SET, OPERATOR_WORKSPACE_INSTRUCTIONS_GET,
        WORKSPACE_INSTRUCTIONS_SYNC, OPERATOR_WORKSPACE_RULES_GET, WORKSPACE_RULES_SYNC,
        WORKSPACE_RULES_GET, WORKSPACE_RULES_IMPORT,
        MODEL_CATALOG_GET, MODEL_CATALOG_PUT, MODEL_CATALOG_DELETE,
        USER_MESSAGE_QUERY, USER_MESSAGE_GET, USER_MESSAGE_COMMAND, STORE_USER_MESSAGE_CLAIM,
        SESSION_CREATE,
        SESSION_LIST,
        SESSION_SEARCH,
        SESSION_GET,
        SESSION_ENVIRONMENT_GET,
        SESSION_ENVIRONMENT_REPLACE,
        SESSION_DISABLED_SKILLS_GET,
        SESSION_DISABLED_SKILLS_REPLACE,
        SESSION_INSTRUCTIONS_GET,
        SESSION_INSTRUCTIONS_REPLACE,
        SESSION_RECOVERY_QUERY,
        SESSION_RECOVERY_RECHECK,
        SESSION_RECOVERY_CONFIRM_REATTACH,
        SESSION_RUNTIME_RETRY,
        SESSION_RENAME,
        SESSION_CLOSE,
        SESSION_ARCHIVE,
        SESSION_UNARCHIVE,
        SESSION_DELETE,
        SESSION_OPERATION_GET,
        SESSION_CONTEXT_COMPRESSION,
        SESSION_TERMINAL_TICKET,
        SESSION_USER_SHELL,
        TURN_SUBMIT,
        TURN_CANCEL,
        TAIL_EVENTS,
        ITEM_LIST,
        TURN_LIST,
        TURN_GET,
        TASK_LIST,
        TASK_GET,
        TASK_EVENT_LIST,
        TASK_CANCEL,
        TRANSCRIPT_QUERY,
        ACTION_LIST,
        ACTION_GET,
        ACTION_RESPOND,
        HOOK_CATALOG,
        MCP_CATALOG,
        MCP_MANAGEMENT,
        TOOL_RESULT_GET,
        ARTIFACT_LIST,
        ARTIFACT_GET,
        ARTIFACT_CONTENT,
        DELIVERABLE_LIST,
        DELIVERABLE_GET,
        DELIVERABLE_CREATE,
        DELIVERABLE_DELETE,
        DELIVERABLE_CONTENT,
        STORE_DELIVERABLE_RECORD,
        STORE_DELIVERABLE_UPLOAD,
        WORKSPACE_ARTIFACT_LIST,
        WORKSPACE_CREATE,
        WORKSPACE_RENAME,
        WORKSPACE_REMOVE,
        WORKSPACE_REMOVED_QUERY,
        WORKSPACE_RESTORE,
        WORKSPACE_DIRECTORIES,
        WORKSPACE_FILES_QUERY,
        WORKSPACE_FILES_READ,
        WORKSPACE_FILES_SAVE,
        WORKSPACE_FILES_UPLOAD,
        WORKSPACE_FILES_UPLOAD_QUERY,
        SESSION_OPTIONS,
        SESSION_APPROVAL,
        SESSION_APPROVAL_CHANGE,
        MODEL_PREFERENCES_QUERY,
        MODEL_PREFERENCES_UPDATE,
        SESSION_MODELS,
        SESSION_SKILLS,
        SESSION_MCP,
        SESSION_MODEL_CHANGE,
        WORKSPACE_LIST,
        WORKSPACE_GET,
        EXTENSION_CONFIG_GET,
        EXTENSION_CONFIG_APPLY,
        EXTENSION_LIST,
        EXTENSION_PUBLISH,
        EXTENSION_GET,
        EXTENSION_INSPECTION,
        RUNTIME_SKILL_IMPORT,
        EXTENSION_ARCHIVE,
        EXTENSION_SETTINGS_GET,
        EXTENSION_SETTINGS_SET,
        EXTENSION_OPERATION,
        RUNTIME_NODE_LIST,
        WORKSPACE_DIRECTORY_CHECK,
        WORKSPACE_ORDER_GET,
        WORKSPACE_ORDER_SET,
        WORKSPACE_REGISTER,
        WORKSPACE_REGISTRATION_GET,
        CHANNEL_LIST,
        CHANNEL_DELIVERY_LIST,
        CHANNEL_DELIVERY_GET,
        CHANNEL_ADAPTER_REGISTER,
        CHANNEL_ADAPTER_DISCONNECT,
        CHANNEL_ADAPTER_INBOUND,
        CHANNEL_ADAPTER_DELIVERY_CLAIM,
        CHANNEL_ADAPTER_DELIVERY_RECEIPT,
        CHANNEL_ADAPTER_DELIVERY_RESEND,
        PR_WATCH_BINDING_CREATE,
        PR_WATCH_BINDING_LIST,
        PR_WATCH_BINDING_RETIRE,
        PR_WATCH_INJECT,
        AGENT_DEFINITION_CREATE,
        AGENT_DEFINITION_GET,
        AGENT_DEFINITION_UPDATE,
        AUTOMATION_CREATE,
        AUTOMATION_LIST,
        AUTOMATION_GET,
        AUTOMATION_UPDATE,
        AUTOMATION_RETIRE,
        AUTOMATION_RUN,
        AUTOMATION_RUN_LIST,
        STORE_AUTOMATION_CREATE,
        STORE_AUTOMATION_LIST,
        STORE_AUTOMATION_RETIRE,
        STORE_DELEGATION_DISPATCH,
        STORE_APPROVAL_QUERY,
        STORE_SHELL_ENVIRONMENT_QUERY,
        STORE_TURN_SETTINGS_QUERY,
        STORE_SKILL_GRANTS_QUERY,
        STORE_MODEL_CONFIG_QUERY,
        STORE_EXECUTION_AUTHORIZE,
        STORE_LIFECYCLE_AUTHORIZE,
        STORE_WRITER_ACQUIRE,
        STORE_WRITER_RENEW,
        STORE_WRITER_SEAL,
        STORE_RECOVERY_BLOCK,
        STORE_EVENT_INGEST,
        STORE_TRANSACTION_COMMIT,
        STORE_RECOVERY_IMAGE_GET,
        STORE_RECOVERY_IMAGE_PUBLISH,
        STORE_RESTORE,
        STORE_TOOL_RESULT_PUBLISH,
        STORE_TRANSACTION_LIST,
        STORE_SNAPSHOT_PUBLISH,
        STORE_SNAPSHOT_GET,
        STORE_SNAPSHOT_PAGES,
        STORE_RESOURCE_GET,
        STORE_RESOURCE_ALLOCATE,
        STORE_RESOURCE_UPLOAD,
        STORE_RESOURCE_FINALIZE,
        PUB_GRANT,
        PUB_SEGMENT,
        PUB_RESOURCE,
        PUB_STREAM_SEAL,
        PUB_STREAM_PREFIX,
        PUB_FINISH,
        PUB_OPERATION_GET,
        PUB_OPERATION_RECOVER,
        PUB_FINISHED,
        PUB_ADMISSION_PREPARE,
        PUB_RECEIPT_VERIFY,
        PUB_RECEIPT_COMMIT,
        PUB_RANGE,
        STATUS_SUMMARY,
        STATUS_SESSIONS_QUERY,
        STATUS_INCIDENTS_QUERY,
        STATUS_CHANNEL_DELIVERIES_RETRY,
        STATUS_USAGE_QUERY,
        STATUS_PERFORMANCE_QUERY,
        OPS_CLUSTER_SUMMARY,
        OPS_HARNESS_FLEET,
        OPS_HARNESS_DRAIN,
        OPS_RECOVERY_INBOX,
        OPS_TENANTS_TOP,
        OPS_TENANT_THROTTLE,
        OPS_QUEUES_SUMMARY,
        OPS_RUNTIME_WORK,
        OPS_UI_INDEX,
        OPS_UI_STYLES,
        OPS_UI_SCRIPT
    }

    /**
     * The admission rule class a route follows today. Each class names
     * today's rule as implemented and states its slice-C destination; the
     * acceptance suite walks these classes to build its probe matrix.
     */
    public enum RuleClass {
        /** An authenticated actor whose identity owns the ACP connection. */
        ACP_ACTOR,
        /** Current execution authority; busy Turns and Runtime placement do not apply. */
        SIDE_QUERY_OPERATOR,
        /** Current Session visibility and exact actor-private query ownership. */
        SIDE_QUERY_ACTOR,
        /** Query-scoped claim, boot and generation; never a Session writer grant. */
        INTERNAL_SIDE_QUERY,
        /** Operation- and generation-bound import token and live claim lease; internal store listener only. */
        INTERNAL_SESSION_IMPORT,
        /**
         * Authenticated actor-private Session import lifecycle (initiate, upload-url refresh,
         * start, status get, and cancel). Requires a trusted actor ({@code 401 actor_required}
         * without one), refuses with {@code 409 session_import_disabled} while the deployment
         * opt-in is off, and enforces exact creator actor ownership on read/mutate operations.
         */
        SESSION_IMPORT_ACTOR,
        /**
         * Client files registration and teardown: the read grant ({@code 404
         * session_not_found} below it) plus current execution authority on the
         * bound ACTIVE Workspace ({@code 403 client_files_execution_forbidden}
         * below it). The {@code 503 client_files_disabled} refusal while the
         * deployment opt-in is off is a service-layer flag check
         * ({@code requireEnabled}), not an admission arm of this rule class, so
         * the anonymous admission probes never reach it.
         */
        CLIENT_FILES_OPERATOR,
        /**
         * Client files reads and browser uplink: the read grant, then the
         * registering actor's own active binding ({@code 404
         * client_files_not_found} for any other actor or a closed binding,
         * {@code 409 client_files_generation_conflict} for a stale
         * generation). The status read answers an absent binding with an
         * empty 200.
         */
        CLIENT_FILES_ACTOR,
        /**
         * The Runtime-facing MCP leg: no actor; the session relay credential
         * issued at registration is the only admission ({@code 403
         * client_files_credential_invalid} without it). On a dedicated
         * internal listener the routing filter answers a public-connector
         * caller {@code 404}.
         */
        INTERNAL_CLIENT_FILES,
        /**
         * The Harness work poll and its request replies: no actor or tenant; the
         * Harness bearer token (with the capability digest and features for a poll)
         * is the only admission ({@code 403 harness_work_poller_refused} without it).
         */
        INTERNAL_HARNESS_WORK,
        /**
         * The internal control-plane operational status probe: no actor or tenant;
         * the Harness bearer token is its admission ({@code 403 managed_ops_refused}
         * without it).
         */
        INTERNAL_MANAGED_OPS,
        /** Authenticated tenant actor, restricted to that actor's personal Store. */
        PERSONAL_MEMORY,
        /** Authenticated tenant actor, restricted to that actor's own user instructions. */
        PERSONAL_INSTRUCTIONS,
        /** Trusted actor with a read grant on the root Workspace ({@code 404 workspace_not_found} below). */
        WORKSPACE_INSTRUCTIONS_READER,
        /**
         * Trusted actor with an operator grant on the root Workspace: {@code
         * 404 workspace_not_found} below read, {@code 403 workspace_forbidden}
         * below operator.
         */
        WORKSPACE_INSTRUCTIONS_OPERATOR,
        SESSION_WORKTREE,
        /** Trusted actor with a read grant on the persisted Workspace; operation reads also retain actor ownership. */
        SESSION_EXTENSION_READER,
        SESSION_EXTENSION_OPERATOR,
        WORKSPACE_EXTENSION_READER,
        /** ACTIVE Workspace operator plus the explicit extension publication deployment allowlist. */
        WORKSPACE_EXTENSION_OPERATOR,
        /**
         * Bound-Session creation: a trusted actor ({@code 401
         * actor_required} without one) holding READER or above ({@code
         * 404 workspace_not_found} below) and OPERATOR or above ({@code
         * 403 workspace_forbidden} below) on an {@code ACTIVE} Workspace
         * ({@code 409 workspace_unavailable} otherwise) is admitted. The
         * legacy arm — the same route with no Workspace selection, the
         * design's {@code legacy_create} — admits any tenant caller,
         * actor or not.
         */
        WORKSPACE_CREATE,
        /**
         * Reads of a Session and its records (events, items, turns, tasks,
         * Actions and catalogs, JSON and SSE): the caller needs a read
         * grant on the bound Workspace and gets {@code 404
         * session_not_found} below it — this class holds the {@code
         * 404-below-read} contract of #12867. The two Session lists carry
         * the same predicate as a filter: they answer any tenant caller
         * with the rows that caller may read. The legacy arm (the design's
         * {@code legacy_tenant}) admits every tenant caller.
         */
        READER,
        /**
         * Tool-result and artifact metadata routes: like {@link #READER},
         * but the route requires a trusted actor even on the legacy arm
         * ({@code 401 actor_required} without one) and answers {@code 404
         * artifact_not_found} when the Session is not a live bound one or
         * the deployment's artifact reads are off.
         */
        READER_ACTOR,
        /**
         * Artifact byte reads: {@link #READER_ACTOR} plus the deployment
         * content policy — with the policy off the readable actor gets
         * {@code 403 artifact_content_forbidden}.
         */
        READER_ACTOR_POLICY,
        /**
         * Workspace-wide artifact metadata: a trusted actor ({@code 401
         * actor_required} without one) holding a READER grant on the
         * Workspace ({@code 404 workspace_not_found} below it, including
         * unknown Workspaces). The page filters each row by the Session's
         * current binding and owner-only visibility, and the deployment
         * artifact gate answers {@code 404 artifact_not_found} when reads
         * are off. No legacy arm: unbound Sessions never list.
         */
        WORKSPACE_ARTIFACT,
        /**
         * The OPERATOR families. Turn submit, Turn cancel, rename and cwd
         * change admit a caller holding OPERATOR or above on the bound
         * Workspace under the unchanged shape gates (a live, ACTIVE,
         * undeleted qwen-code Session on the frozen execution profile
         * behind the deployment files opt-in), and only while the
         * Session's creator-keyed execution facts hold — the Registry
         * still backs the binding exactly, it stays ACTIVE, and the
         * create-command actor keeps OPERATOR or above (the passive-
         * attachment subset the execution authority re-verifies). Cancel
         * admits on role and shape alone — its delivery reuses the
         * admitted attachment and re-checks no grants. Action respond
         * admits OPERATOR or above, or the Session's recorded owner,
         * under no submitter shape gate — only the read grant, an ACTIVE
         * Session ({@code 409 session_inactive} otherwise) and a pending
         * Action; every bound admission additionally certifies the
         * Session's creator-keyed execution facts, whichever arm
         * admitted the caller. Below the read
         * grant: {@code 404 session_not_found}; a readable actor below
         * OPERATOR gets {@code 403 session_operation_forbidden} on the
         * Session families and {@code 403 action_forbidden} on respond;
         * an admitted OPERATOR blocked by the shape gates or the
         * creator-keyed facts keeps the family's domain {@code 409
         * workspace_unavailable}. cwd additionally requires a trusted
         * actor ({@code 401 actor_required}). The legacy arm of the
         * submitter family is tenant-wide, respond stays owner-gated plus
         * the tenant-wide ownerless fall-through for unbound Sessions,
         * and cwd has no legacy arm ({@code 400 unsupported_feature}).
         */
        OPERATOR,
        /**
         * Task cancel (H4f): the read grant ({@code 404 session_not_found}
         * below it), the task itself ({@code 404 task_not_found}), then
         * OPERATOR or above on the bound Workspace ({@code 403
         * task_forbidden} below it). No shape gate and no creator-keyed
         * facts: the delivery records a stop request on the parent's own
         * journal and runs no new work, so an admitted caller meets the
         * route's own new-request checks ({@code 409
         * session_not_active}, {@code task_action_unavailable} or {@code
         * session_operation_active}). The legacy arm admits every caller
         * that can read the Session.
         */
        TASK_OPERATOR,
        /**
         * Bound Session PR binding mutations (bind/unbind): a trusted actor
         * ({@code 401 actor_required} without one) holding the read grant
         * ({@code 404 session_not_found} below it) and OPERATOR or above on
         * the bound Workspace ({@code 403 session_operation_forbidden}
         * below). No shape gate or creator-keyed facts apply: an admitted
         * operator reaches the route's own validation.
         */
        SESSION_PR_OPERATOR,
        /**
         * The lifecycle family (close, archive, unarchive and delete —
         * D4's OWNER): the Session's recorded owner ({@code
         * owner_actor_key}; with no owner record the create-command
         * actor — H4b child Sessions register the cascade's synthetic
         * one — and a command-less pre-V40 row its creator) with a
         * current read grant is admitted. Below the Workspace read
         * grant: {@code 404
         * session_not_found}; a readable non-owner gets {@code 403
         * session_operation_forbidden}. The legacy arm is tenant-wide.
         */
        OWNER,
        /**
         * Workspace discovery lists and reads: a trusted actor is required
         * ({@code 401 actor_required} without one) and the answers are
         * filtered to the Workspaces the caller may read, so an ungranted
         * Workspace is invisible.
         */
        WORKSPACE_DISCOVERY,
        /** A trusted actor allocates an empty root, or selects an existing directory with source ROOT ownership. */
        WORKSPACE_ALLOCATION,
        /** Only the owner may manage a Workspace or see its removed registration. */
        WORKSPACE_OWNER,
        WORKSPACE_FILES,
        /** A trusted tenant actor may inspect effective creation policy for a tenant Agent. */
        SESSION_OPTIONS,
        /**
         * New-session model defaults: a trusted actor reads and writes the
         * caller's personal layer ({@code 401 actor_required} without one).
         * Supplying a Workspace requires a readable ACTIVE Workspace
         * ({@code 404 workspace_not_found}, {@code 403 workspace_forbidden})
         * that admits creation before its layer is read or written.
         */
        WORKSPACE_MODEL_PREFERENCES,
        /**
         * SSH node discovery and fresh directory registration require a
         * trusted actor ({@code 401 actor_required} without one). The
         * catalog filters administrator-configured nodes by exact tenant
         * and actor grants; checks and fresh registration answer {@code
         * 403 runtime_node_forbidden} without a node grant. Disabled
         * registration returns an empty unsupported catalog and {@code
         * 404 ssh_runtime_disabled} for checks and fresh creates. A
         * retained create key replays only for its original actor before
         * checking current node admission. No Workspace role substitutes
         * for the node grant.
         */
        RUNTIME_NODE_ACCESS,
        /**
         * Workspace registration operations belong to the exact tenant
         * and actor that admitted them: {@code 401 actor_required}
         * without an actor and {@code 404 operation_not_found} for an
         * unknown operation or another actor, regardless of Workspace
         * role. The original actor may query while new registration is
         * disabled, including terminal blocked registrations.
         */
        WORKSPACE_REGISTRATION_OWNER,
        /**
         * Tenant-scoped agent definitions: any caller of the tenant may
         * create, read and revise; no actor and no Workspace grant is
         * involved today.
         */
        TENANT_SCOPED,
        /**
         * Internal Session-store and tool-publication routes: no actor at
         * all. The nine Session-store routes plus the publication {@code
         * finished}, {@code admissions/prepare}, {@code receipts/verify},
         * {@code receipts/commit} and {@code range} routes gate on the
         * Session-scoped writer HMAC and answer a wrong token {@code 403
         * writer_credential_invalid}; the seven publication data and
         * operation routes gate on the publication token and operation id
         * and never see the writer HMAC. On the {@code grants} route —
         * and on {@code receipts/commit} when the body fails parse or
         * scope validation — payload parsing and publication-scope
         * validation run before the credential check, so the refusal
         * lands as a {@code 400} ({@code 404} on the operation-status
         * read). On a dedicated internal listener the routing filter
         * answers a public-connector caller {@code 404}.
         */
        INTERNAL_WRITER,
        /**
         * The trusted channel adapter surface: no actor and no per-request
         * credential. The tenant header is the whole request admission
         * ({@code 400 invalid_tenant} without it, {@code 403
         * actor_scope_mismatch} for a cross-tenant principal); the adapter
         * deployment on the isolated internal listener behind {@code
         * qwen.managed-agent.channels.enabled} is the trust boundary, and
         * the channel itself is the first domain gate ({@code 404
         * channel_not_found}). The PR-watch binding writes validate the
         * target Session against the channel instance's Workspace inside
         * the service; injection forces the bound Session as its target.
         */
        INTERNAL_CHANNEL_ADAPTER,
        INTERNAL_OPERATOR,
        INTERNAL_OPERATOR_ASSET
    }
}
