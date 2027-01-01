package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetailsBatchResponse;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolDetailsStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import org.apache.commons.lang3.StringUtils;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;

@Service
public class ManagedToolDetailsService {
    private final ManagedAgentService sessions;
    private final ManagedToolDetailsStore details;

    public ManagedToolDetailsService(ManagedAgentService sessions,
            ManagedToolDetailsStore details) {
        this.sessions = sessions;
        this.details = details;
    }

    public WebShellToolDetails get(TenantContext tenant, String sessionId, String itemId) {
        SessionRecord session = authorize(tenant, sessionId);
        String workspaceId = session.workspace() == null ? null : session.workspace().getWorkspaceId();
        WebShellToolDetails result = details.read(tenant.tenantId(), workspaceId,
                session.sessionId(), itemId);
        authorize(tenant, sessionId);
        return result;
    }

    public WebShellToolDetailsBatchResponse getBatch(TenantContext tenant, String sessionId,
            List<String> itemIds) {
        List<String> uniqueIds = validateAndDeduplicate(itemIds);
        SessionRecord session = authorize(tenant, sessionId);
        String workspaceId = session.workspace() == null ? null : session.workspace().getWorkspaceId();
        WebShellToolDetailsBatchResponse result = details.readBatch(tenant.tenantId(),
                workspaceId, session.sessionId(), uniqueIds);
        authorize(tenant, sessionId);
        return result;
    }

    private static List<String> validateAndDeduplicate(List<String> itemIds) {
        if (itemIds == null || itemIds.isEmpty()
                || itemIds.size() > ApiModels.MAX_TOOL_DETAILS_BATCH_ITEMS) {
            throw new ManagedAgentException(400, "invalid_request",
                    "itemIds must contain between 1 and "
                            + ApiModels.MAX_TOOL_DETAILS_BATCH_ITEMS + " entries.");
        }
        LinkedHashSet<String> unique = new LinkedHashSet<>(itemIds.size());
        for (String itemId : itemIds) {
            if (StringUtils.isBlank(itemId) || itemId.length() > 128) {
                throw new ManagedAgentException(400, "invalid_request",
                        "Each itemId must be a non-blank string of at most 128 characters.");
            }
            unique.add(itemId);
        }
        return new ArrayList<>(unique);
    }

    private SessionRecord authorize(TenantContext tenant, String sessionId) {
        tenant.requireActorId();
        SessionRecord session = sessions.requireReadableSession(tenant.tenantId(), tenant.actorId(), sessionId);
        if ("DELETING".equals(session.status())) {
            throw new ManagedAgentException(404, "tool_details_not_found", "Tool details are unavailable.");
        }
        return session;
    }
}
