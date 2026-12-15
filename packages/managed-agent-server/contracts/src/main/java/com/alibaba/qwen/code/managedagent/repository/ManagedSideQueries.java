package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.TransactionPage;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.*;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;

public interface ManagedSideQueries {
    Context context(String tenant, String actor, String session);
    default Context context(String tenant, String actor, SessionPrincipal principal, String session) {
        return context(tenant, actor, session);
    }
    Admission admit(String tenant, String actor, String session, Create request, boolean generationAvailable);
    default Admission admit(String tenant, String actor, SessionPrincipal principal, String session,
            Create request, boolean generationAvailable) {
        return admit(tenant, actor, session, request, generationAvailable);
    }
    Query get(String tenant, String actor, String session, String queryId);
    default Query get(String tenant, String actor, SessionPrincipal principal, String session, String queryId) {
        return get(tenant, actor, session, queryId);
    }
    Page list(String tenant, String actor, String session, String cursor, int limit);
    default Page list(String tenant, String actor, SessionPrincipal principal, String session,
            String cursor, int limit) {
        return list(tenant, actor, session, cursor, limit);
    }
    Query cancel(String tenant, String actor, String session, String queryId);
    default Query cancel(String tenant, String actor, SessionPrincipal principal, String session, String queryId) {
        return cancel(tenant, actor, session, queryId);
    }
    Claim claim(String tenant, String session, String queryId, String instanceId, String bootId);
    default Claim claimOf(String tenant, String session, String queryId) {
        return null;
    }
    FrozenInput frozen(String tenant, String session, String queryId, Claim claim);
    TransactionPage transactions(String tenant, String session, String queryId, Claim claim,
            long afterRevision, int limit);
    StoredResource resource(String tenant, String session, String queryId, Claim claim, String resourceId);
    SessionModelConfig modelConfig(String tenant, String session, String queryId, Claim claim);
    void stage(String tenant, String session, String queryId, Claim claim, CommitResource resource);
    Query publishInput(String tenant, String session, String queryId, Claim claim, InputPublication input);
    boolean start(String tenant, String session, String queryId, Claim claim);
    boolean active(String tenant, String session, String queryId, Claim claim);
    Query snapshot(String tenant, String session, String queryId, Claim claim, ResultUpdate result);
    Query interrupt(String tenant, String session, String queryId, String reason);
    int reconcileExpired();
}
