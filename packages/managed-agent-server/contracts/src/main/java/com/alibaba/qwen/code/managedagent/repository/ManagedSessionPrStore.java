package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionPr;

import java.util.List;
import java.util.Map;

/** Durable session PR bindings projected onto WebShell session summaries. */
public interface ManagedSessionPrStore {
    int MAX_SESSION_PRS = 10;

    List<WebShellSessionPr> findSessionPrs(String tenantId, String sessionId);

    Map<String, List<WebShellSessionPr>> findSessionPrs(String tenantId, List<String> sessionIds);

    List<WebShellSessionPr> upsertPrs(String tenantId, String sessionId, String workspaceId,
            List<WebShellSessionPr> additions);

    List<WebShellSessionPr> upsertPrsAuthorized(String tenantId, String sessionId, String workspaceId,
            List<WebShellSessionPr> additions, Runnable authorizeInTransaction);

    List<WebShellSessionPr> unbindPr(String tenantId, String sessionId, String workspaceId,
            int number, String url);

    List<WebShellSessionPr> applyRefreshUpdates(String tenantId, String sessionId, String workspaceId,
            Map<String, WebShellSessionPr> updatesByRequestedUrl);
}
