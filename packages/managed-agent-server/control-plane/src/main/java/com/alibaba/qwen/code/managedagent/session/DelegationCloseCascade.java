package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.Row;
import com.alibaba.qwen.code.managedagent.repository.SessionDelegationStore.TargetTurn;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.util.Map;
import java.util.function.Consumer;

/**
 * Stops the open delegations of a Session that closes. Unlike a child, the
 * target Session stays open: only the Turn that the delegation started is
 * cancelled. The relay classifies the ledger rows once their records ended.
 */
@Service
public class DelegationCloseCascade {
    private static final Logger LOG = LoggerFactory.getLogger(DelegationCloseCascade.class);

    private final SessionDelegationStore delegations;
    private final ChildResultRelayStore records;
    private final ManagedAgentService sessions;

    public DelegationCloseCascade(SessionDelegationStore delegations, ChildResultRelayStore records,
            ManagedAgentService sessions) {
        this.delegations = delegations;
        this.records = records;
        this.sessions = sessions;
    }

    /** Throws while any delegation still runs, so that the close is retried. */
    void stop(String tenantId, String sessionId, Consumer<Map<String, Object>> send) {
        boolean owed = false;
        for (String childRunId : delegations.findLive(tenantId, sessionId)) {
            try {
                owed |= !stop(tenantId, sessionId, childRunId, send);
            } catch (RuntimeException error) {
                owed = true;
                LOG.warn("Managed Session close could not stop a delegation tenant={} session={} childRun={}",
                        tenantId, sessionId, childRunId, error);
            }
        }
        if (owed) {
            throw new IllegalStateException("The Session still has open delegations");
        }
    }

    private boolean stop(String tenantId, String sessionId, String childRunId, Consumer<Map<String, Object>> send) {
        send.accept(DelegationOperations.of("cancel", childRunId));
        delegations.recordWithoutTarget(tenantId, sessionId, childRunId, SessionDelegationStore.STOP_REQUESTED, null);
        Row row = delegations.find(tenantId, sessionId, childRunId);
        if (row.hasTarget()) {
            TargetTurn turn = delegations.targetTurn(tenantId, row.targetSessionId(), row.targetTurnId());
            if (turn != null && !turn.ended()) {
                if (!turn.cancelling()) {
                    sessions.cancelChildTurn(tenantId, sessionId, row.targetSessionId(), childRunId,
                            row.targetTurnId());
                }
                return false;
            }
            DelegationOperations.attach(records.childRunBody(tenantId, sessionId, childRunId), row, send);
        }
        send.accept(DelegationOperations.cancelled(row));
        return true;
    }
}
