package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.PackageChildGrant;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.jdbc.core.JdbcTemplate;

import java.util.Optional;

/** Resolves the parent-authored grant a delegated package child Action must
 * carry: the exact parent Turn, child Run and child Turn the launch snapshot
 * pinned. */
final class PackageChildGrantAdmission {
    private final JdbcTemplate jdbc;
    private final AgentStateStore sessions;
    private final JdbcManagedExtensionRecordStore records;

    PackageChildGrantAdmission(JdbcTemplate jdbc, AgentStateStore sessions, JdbcManagedExtensionRecordStore records) {
        this.jdbc = jdbc;
        this.sessions = sessions;
        this.records = records;
    }

    Optional<PackageChildGrant> packageChildGrant(SessionPrincipal principal, String parent, String child) {
        if (principal == null) {
            return Optional.empty();
        }
        return packageChildGrant(principal.tenantId(), principal, principal.userId(), parent, child);
    }

    Optional<PackageChildGrant> packageChildGrant(String tenantId, SessionPrincipal principal,
            String actorId, String parent, String child) {
        String effectiveActor = principal != null ? principal.userId() : actorId;
        if (tenantId == null || effectiveActor == null || effectiveActor.isBlank()
                || (principal != null && !tenantId.equals(principal.tenantId()))) {
            return Optional.empty();
        }
        var lineage = sessions.findChildLineage(tenantId, child);
        if (lineage == null || !parent.equals(lineage.parentSessionId()) || !parent.equals(lineage.rootSessionId()) || lineage.depth() != 1) {
            return Optional.empty();
        }
        return packageChildGrant(tenantId, principal, effectiveActor, parent, child, lineage.parentChildRunId(), false);
    }

    SessionLineage lockPackageChildParent(String tenantId, String sessionId) {
        var lineage = sessions.findChildLineage(tenantId, sessionId);
        if (lineage != null && (ManagedReceipts.hasExternalPackageChildAdmission(jdbc, tenantId, sessionId)
                || ManagedReceipts.hasExternalPackageChildAdmission(jdbc, tenantId, lineage.parentSessionId()))) {
            // The parent owns the launch and always locks before its child, as in child admission.
            jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id=? AND session_id=? FOR UPDATE",
                    String.class, tenantId, lineage.parentSessionId());
            return lineage;
        }
        return null;
    }

    PackageChildGrant packageChildGrantLocked(String tenantId, String sessionId, SessionPrincipal principal,
            String actorId, SessionLineage lineage) {
        String effectiveActor = principal != null ? principal.userId() : actorId;
        var grant = effectiveActor == null || effectiveActor.isBlank()
                || (principal != null && !tenantId.equals(principal.tenantId())) || lineage.depth() != 1
                || !lineage.parentSessionId().equals(lineage.rootSessionId()) ? Optional.<PackageChildGrant>empty()
                : packageChildGrant(tenantId, principal, effectiveActor, lineage.parentSessionId(), sessionId,
                        lineage.parentChildRunId(), true);
        return grant.orElseThrow(() -> new ManagedAgentException(409, "child_action_unavailable",
                "The parent Turn cannot authorize this child Action."));
    }

    Optional<PackageChildGrant> packageChildGrant(String tenant, SessionPrincipal principal, String actorId,
            String parent, String child, String runId, boolean lock) {
        boolean principalPermitted = principal != null
                ? ManagedSessionPrincipal.permits(jdbc, tenant, parent, principal)
                : ManagedSessionPrincipal.permitsRawActor(jdbc, tenant, parent, actorId);
        if (!ManagedReceipts.hasExternalPackageChildAdmission(jdbc, tenant, parent)
                || !ManagedReceipts.hasExternalPackageChildAdmission(jdbc, tenant, child)
                || !ActionAdmissionGuards.ownerIdentityAdmits(ActionAdmissionGuards.ownerRow(jdbc, tenant, parent), actorId)
                || !principalPermitted) {
            return Optional.empty();
        }
        String suffix = lock ? " FOR UPDATE" : "";
        var pointers = jdbc.queryForList("SELECT record_resource_id FROM ma_session_record WHERE tenant_id=? AND session_id=?"
                        + " AND record_kind='DOMAIN' AND domain='child_run' AND record_id=?" + suffix, String.class, tenant, parent, runId);
        if (pointers.size() != 1) {
            return Optional.empty();
        }
        JsonNode run = JdbcManagedExtensionRecordStore.readBody(records.readResource(tenant, parent, pointers.getFirst()));
        if (!"child_agent".equals(run.path("kind").textValue()) || !child.equals(run.path("childSessionId").textValue())
                || !"running_attached".equals(run.path("run").path("execution").textValue()) || run.path("stopRequested").asBoolean(true)) {
            return Optional.empty();
        }
        JsonNode launch = records.readRecordResource(tenant, parent, run.required("inputRef")).path("publicLaunch");
        if (launch.path("version").asInt() != 2 || !launch.path("extensionAgent").isObject()) {
            return Optional.empty();
        }
        // Ambiguous concurrent Turns are never authority to answer on the parent's behalf.
        var turns = jdbc.query("SELECT t.turn_id,t.prompt_id,t.status FROM ma_session s JOIN ma_turn t ON t.tenant_id=s.tenant_id AND t.session_id=s.session_id"
                        + " WHERE s.tenant_id=? AND s.session_id=? AND s.status='ACTIVE' AND t.status IN ('ACCEPTED','RUNNING','CANCELLING') LIMIT 2"
                        + suffix, (row, index) -> launch.path("sourcePromptId").asText().equals(row.getString(2)) && !"CANCELLING".equals(row.getString(3))
                                ? row.getString(1) : null, tenant, parent);
        if (turns.size() != 1 || turns.getFirst() == null) {
            return Optional.empty();
        }
        var childPrompts = jdbc.query("SELECT t.prompt_id,t.status FROM ma_session s JOIN ma_turn t ON t.tenant_id=s.tenant_id"
                        + " AND t.session_id=s.session_id WHERE s.tenant_id=? AND s.session_id=? AND s.status='ACTIVE'"
                        + " AND t.status IN ('ACCEPTED','RUNNING','CANCELLING') LIMIT 2" + suffix,
                (row, index) -> "CANCELLING".equals(row.getString(2)) ? null : row.getString(1), tenant, child);
        return childPrompts.size() == 1 && childPrompts.getFirst() != null
                ? Optional.of(new PackageChildGrant(turns.getFirst(), runId, childPrompts.getFirst())) : Optional.empty();
    }
}
