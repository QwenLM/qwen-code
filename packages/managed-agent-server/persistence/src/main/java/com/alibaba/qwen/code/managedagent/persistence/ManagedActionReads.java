package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.Action;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore.ScopedAction;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

import static com.alibaba.qwen.code.managedagent.persistence.ManagedActionJournalValidation.read;

/** The requested-action reads and their terminal response failure projection, split from the store. */
final class ManagedActionReads {
    private static final String RESPONSE_FAILURE_SELECT =
            ", CASE WHEN r.state = 'requested' THEN o.failure_code ELSE NULL END"
                    + " AS response_failure_code"
                    + ", CASE WHEN d.receipt_key IS NOT NULL THEN 1 ELSE 0 END"
                    + " AS decision_admitted";
    private static final String RESPONSE_FAILURE_JOIN =
            " LEFT JOIN ma_request_receipt d ON d.namespace = 'ACTION_DECISION'"
                    + " AND d.tenant_id = r.tenant_id AND d.session_id = r.session_id"
                    + " AND d.action_id = r.action_id AND d.action_version = r.action_version"
                    + " LEFT JOIN ma_operation o ON o.operation_ref = d.result_operation_ref"
                    + " AND o.tenant_id = r.tenant_id AND o.session_id = r.session_id"
                    + " AND o.operation_kind = 'ACTION_RESPONSE' AND o.state = 'FAILED'";

    private static final RowMapper<Action> ACTION = (row, index) -> new Action(
            row.getString("action_id"),
            row.getString("state"),
            read(row.getString("options_json")),
            row.getString("decision_receipt_id"),
            row.getString("decision_digest"),
            row.getString("response_failure_code"),
            row.getBoolean("decision_admitted"));

    private ManagedActionReads() { }

    static Optional<Action> find(JdbcTemplate jdbc, String tenantId, String sessionId, String id) {
        if (!ManagedActionStore.ACTION_ID.matcher(id).matches()) {
            return Optional.empty();
        }
        return jdbc
                .query(
                        "SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns("r")
                                + RESPONSE_FAILURE_SELECT
                                + " FROM ma_session_record r"
                                + RESPONSE_FAILURE_JOIN
                                + " WHERE r.record_kind = 'ACTION' AND r.tenant_id = ?"
                                + " AND r.session_id = ? AND r.action_id = ?",
                        ACTION,
                        tenantId, sessionId, id)
                .stream()
                .findFirst();
    }

    static List<ScopedAction> listWithChildren(JdbcTemplate jdbc, String tenant, String parent,
            Long before, String beforeSession, String beforeId, int limit) {
        List<Object> args = new ArrayList<>(List.of(tenant, parent, parent));
        String cursor = "";
        if (before != null) {
            cursor = " AND (r.gmt_create < ? OR r.gmt_create = ? AND (r.session_id < ?"
                    + " OR r.session_id = ? AND r.action_id < ?))";
            args.addAll(List.of(before, before, beforeSession, beforeSession, beforeId));
        }
        args.add(limit);
        return jdbc.query("SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns("r")
                        + RESPONSE_FAILURE_SELECT
                        + " FROM ma_session_record r JOIN ma_session s ON s.tenant_id=r.tenant_id"
                        + " AND s.session_id=r.session_id AND s.is_publication_retention_registered = 1"
                        + RESPONSE_FAILURE_JOIN
                        + " WHERE r.tenant_id=? AND r.record_kind='ACTION'"
                        + " AND r.state='requested' AND s.deleted_at IS NULL AND (s.session_id=?"
                        + " OR s.parent_session_id=? AND s.public_child_agents_version=1)" + cursor
                        + " ORDER BY r.gmt_create DESC, r.session_id DESC, r.action_id DESC LIMIT ?",
                (row, index) -> new ScopedAction(row.getString("session_id"),
                        ACTION.mapRow(row, index)),
                args.toArray());
    }

    static List<Action> list(JdbcTemplate jdbc, String tenantId, String sessionId, Long before,
            String beforeId, int limit) {
        List<Object> args = new ArrayList<>(List.of(tenantId, sessionId));
        String cursor = "";
        if (before != null) {
            cursor = " AND (r.gmt_create < ? OR r.gmt_create = ? AND r.action_id < ?)";
            args.add(before);
            args.add(before);
            args.add(beforeId);
        }
        args.add(limit);
        return jdbc.query(
                "SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns("r")
                        + RESPONSE_FAILURE_SELECT
                        + " FROM ma_session_record r"
                        + RESPONSE_FAILURE_JOIN
                        + " WHERE r.record_kind = 'ACTION' AND r.tenant_id = ?"
                        + " AND r.session_id = ? AND r.state = 'requested'"
                        + cursor
                        + " ORDER BY r.gmt_create DESC, r.action_id DESC LIMIT ?",
                ACTION,
                args.toArray());
    }
}
