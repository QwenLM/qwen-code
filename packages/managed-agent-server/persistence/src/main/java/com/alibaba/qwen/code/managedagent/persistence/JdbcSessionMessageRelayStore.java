package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.SessionMessageRelayStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;

/**
 * H4d-b: the JDBC side of the session message relay — its V64 ledger plus the reads its worker
 * needs beyond the child result relay's: outbox entries over the delivery-pending index, one
 * record's committed delivery state in either journal, and a child Session's recorded lineage. The
 * ledger's classifications (`orphaned`, `unknown`) are terminal: they never represent delivery and
 * never authorize a second one.
 */
@Repository
public class JdbcSessionMessageRelayStore
        implements SessionMessageRelayStore {
    /** The failed steps after which the relay gives an entry up. */

    /** Over a ledger row `l` joined to its entry: the row still owes work —
     * none opened yet, or one neither classified nor past the attempt
     * bound. A sender that takes no further revision never lets the
     * give-up's own step land, so the bound is the only proof the entry
     * stops; the relay then owes it nothing but that give-up. The child
     * relay's hold on a child's own outbox and the send-order hold on a
     * younger message both end here. */

    /** One outbox entry the delivery-pending index surfaced. H4e-b3 adds
     * the domain: command entries share every field and never collide
     * with message ids, which would duplicate across the ledger. */

    /** One relay ledger row. */

    /** A child Session's recorded lineage edge. */

    /** One outbox entry as committed now: its delivery and its body. */

    /** The domains this ledger drives: H4d-b's channel and H4e-b3's. */
    private static final List<String> DOMAINS = List.of("session_message",
            "session_command");

    // The relay works one Session tree at a time, so each entry names its
    // sender's root.
    private static final String ROOT_SESSION =
            "COALESCE(s.root_session_id, r.session_id) AS root_session_id";
    private static final String SENDER_JOIN = " LEFT JOIN ma_session s"
            + " ON s.tenant_id = r.tenant_id AND s.session_id = r.session_id";

    // The entries still owing a handover. Only outbox entries reach these
    // states (a receipt opens accepted; a command receipt opens consumed),
    // and a terminal ledger row means the relay already finished with the
    // entry. The query's domain binds one channel: session_message, or
    // H4e-b3's session_command, which discovery drives independently.
    private static final String HANDOVER_SQL =
            "SELECT r.tenant_id, r.session_id, " + ROOT_SESSION + ", r.record_id, r.domain,"
                    + " r.delivery_state, r.record_resource_id"
                    + " FROM ma_session_record r"
                    + " LEFT JOIN ma_delivery l"
                    + " ON l.delivery_kind = 'SESSION_MESSAGE'"
                    + " AND l.tenant_id = r.tenant_id AND l.source_session_id = r.session_id"
                    + " AND l.delivery_id = r.record_id"
                    + SENDER_JOIN
                    + " WHERE r.domain = ?"
                    + " AND r.delivery_state IN ('planned', 'accepting',"
                    + " 'unknown')"
                    + " AND (l.transport_state IS NULL OR l.transport_state NOT IN ('done',"
                    + " 'orphaned', 'unknown'))"
                    + " AND (l.available_at IS NULL OR l.available_at <= " + ManagedSchemaTime.SQL_NOW + ")"
                    + " AND (l.claim_until IS NULL OR l.claim_until <= " + ManagedSchemaTime.SQL_NOW
                    + " OR l.claim_owner = ?)"
                    + " ORDER BY r.gmt_create, r.session_id, r.first_sequence,"
                    + " r.record_id LIMIT ?";

    // Start from open ledger rows so a recovered sender can finish its
    // relay even after its journal has advanced past handover. A receipt
    // in the target Session has no matching source ledger row.
    private static final String OPEN_LEDGER_SQL =
            "SELECT r.tenant_id, r.session_id, " + ROOT_SESSION + ", r.record_id, r.domain,"
                    + " r.delivery_state, r.record_resource_id"
                    + " FROM ma_delivery l"
                    + " CROSS JOIN (SELECT 'session_message' AS domain UNION ALL SELECT 'session_command') d"
                    + " JOIN ma_session_record r"
                    + " ON r.tenant_id = l.tenant_id"
                    + " AND r.session_id = l.source_session_id"
                    + " AND r.domain = d.domain"
                    + " AND r.record_id = l.delivery_id"
                    + SENDER_JOIN
                    + " WHERE l.delivery_kind = 'SESSION_MESSAGE' AND l.transport_state IN ('relaying', 'delivered')"
                    + " AND l.available_at <= " + ManagedSchemaTime.SQL_NOW
                    + " AND (l.claim_until IS NULL OR l.claim_until <= " + ManagedSchemaTime.SQL_NOW
                    + " OR l.claim_owner = ?)"
                    + " AND ((r.domain = 'session_message' AND r.delivery_state = 'accepted')"
                    + " OR (r.domain = 'session_command' AND r.delivery_state IN"
                    + " ('accepted', 'consumed', 'cancelled', 'rejected')))"
                    + " ORDER BY l.available_at, l.source_session_id,"
                    + " l.delivery_id LIMIT ?";

    private final JdbcTemplate jdbc;

    public JdbcSessionMessageRelayStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    /** Due handovers, messages awaiting consumption, and settled commands
     * whose ledger row still needs classification. */
    public List<PendingMessage> findPendingMessages(String workerId, int limit) {
        List<PendingMessage> page = new ArrayList<>(jdbc.query(
                HANDOVER_SQL, this::pending, "session_message",
                workerId, limit));
        page.addAll(jdbc.query(OPEN_LEDGER_SQL, this::pending,
                workerId, limit));
        page.addAll(jdbc.query(HANDOVER_SQL, this::pending,
                "session_command", workerId, limit));
        return page;
    }

    private PendingMessage pending(ResultSet result, int row)
            throws SQLException {
        return new PendingMessage(result.getString("tenant_id"),
                result.getString("session_id"),
                result.getString("root_session_id"),
                result.getString("record_id"), result.getString("domain"),
                result.getString("delivery_state"),
                result.getString("record_resource_id"));
    }

    /** One outbox entry's delivery and body as committed now, for the
     * worker that claimed it: the page's own snapshot can be a revision
     * behind, and a body without the target it fixed reads wrong. */
    public CurrentRecord currentRecord(String tenantId, String sessionId,
            String domain, String messageId) {
        List<CurrentRecord> rows = jdbc.query(
                "SELECT delivery_state, record_resource_id FROM"
                        + " ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = ? AND record_id = ?",
                (result, row) -> new CurrentRecord(
                        result.getString("delivery_state"),
                        result.getString("record_resource_id")),
                tenantId, sessionId, domain, messageId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** One record's delivery state as committed now, in any journal. */
    public String deliveryState(String tenantId, String sessionId,
            String domain, String messageId) {
        List<String> rows = jdbc.query(
                "SELECT delivery_state FROM ma_session_record"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND domain = ? AND record_id = ?",
                (result, row) -> result.getString("delivery_state"),
                tenantId, sessionId, domain, messageId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** The lineage a child Session was created with, or null for a root. */
    public Lineage lineage(String tenantId, String sessionId) {
        List<Lineage> rows = jdbc.query("SELECT parent_session_id,"
                        + " parent_child_run_id FROM ma_session"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND parent_session_id IS NOT NULL",
                (result, row) -> new Lineage(
                        result.getString("parent_session_id"),
                        result.getString("parent_child_run_id")),
                tenantId, sessionId);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    /** Whether an older command of the same sender is still unclassified:
     * one sender's commands pass strictly in order. Older is the sender's
     * own commit order — each outbound's first_sequence in its journal,
     * never its hashed id. The open window is the outbound's
     * planned/accepting span, on an unclassified row or before discovery
     * has opened one — a terminal record never blocks again, whatever row
     * state its last step left, and a terminal row never blocks again,
     * whatever the record says. */
    public boolean olderOpenCommand(String tenantId, String senderSessionId,
            String commandId) {
        return !jdbc.query("SELECT 1 FROM"
                        + " ma_session_record r"
                        + " JOIN ma_session_record c"
                        + " ON c.tenant_id = r.tenant_id"
                        + " AND c.session_id = r.session_id"
                        + " AND c.domain = r.domain"
                        + " AND c.record_id = ?"
                        + " LEFT JOIN ma_delivery l"
                        + " ON l.delivery_kind = 'SESSION_MESSAGE' AND l.source_scope_id = ? AND l.tenant_id = r.tenant_id"
                        + " AND l.source_session_id = r.session_id"
                        + " AND l.delivery_id = r.record_id"
                        + " WHERE r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.domain = 'session_command'"
                        + " AND r.first_sequence < c.first_sequence"
                        + " AND r.delivery_state IN ('planned', 'accepting')"
                        + " AND (l.transport_state IS NULL"
                        + " OR l.transport_state NOT IN ('done', 'unknown', 'orphaned'))"
                        + " LIMIT 1",
                (result, row) -> result.getInt(1), commandId, ManagedSchemaKeys.identity(senderSessionId), tenantId,
                senderSessionId).isEmpty();
    }

    /** The record resource ids of a sender's messages older than this one,
     * by its own commit order, that still owe their handover or receipt:
     * planned, accepting or unknown, on a ledger row still owing work
     * ({@link #LEDGER_OWES_WORK}). The relay keeps the ones to the same run
     * ahead of it. */
    public List<String> olderOwedMessages(String tenantId,
            String senderSessionId, String messageId) {
        return jdbc.query("SELECT r.record_resource_id FROM"
                        + " ma_session_record r"
                        + " JOIN ma_session_record c"
                        + " ON c.tenant_id = r.tenant_id"
                        + " AND c.session_id = r.session_id"
                        + " AND c.domain = r.domain"
                        + " AND c.record_id = ?"
                        + " LEFT JOIN ma_delivery l"
                        + " ON l.delivery_kind = 'SESSION_MESSAGE' AND l.source_scope_id = ? AND l.tenant_id = r.tenant_id"
                        + " AND l.source_session_id = r.session_id"
                        + " AND l.delivery_id = r.record_id"
                        + " WHERE r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.domain = 'session_message'"
                        + " AND r.first_sequence < c.first_sequence"
                        + " AND r.delivery_state IN ('planned', 'accepting', 'unknown')"
                        + " AND " + LEDGER_OWES_WORK,
                (result, row) -> result.getString("record_resource_id"), messageId,
                ManagedSchemaKeys.identity(senderSessionId), tenantId, senderSessionId);
    }

    /** Insert-or-claim: returns the row this worker now owns, or null when
     * another live claim holds it or its retry is not due yet. */
    public MessageRow claim(String tenantId, String senderSessionId,
            String messageId, String owner, long leaseMillis, long now) {
        jdbc.update("INSERT IGNORE INTO ma_delivery (delivery_kind, tenant_id, source_scope_id,"
                        + " source_session_id, delivery_id, payload_json, transport_state, reception_state,"
                        + " consumption_state, claim_owner, claim_until, available_at, gmt_create, gmt_modified)"
                        + " VALUES ('SESSION_MESSAGE', ?, ?, ?, ?, '{\"version\":1}', 'relaying', 'pending',"
                        + " 'pending', ?, " + ManagedSchemaTime.SQL_NOW + " + ?, " + ManagedSchemaTime.SQL_NOW + ", ?, ?)",
                tenantId, ManagedSchemaKeys.identity(senderSessionId), senderSessionId, messageId, owner, leaseMillis, now, now);
        int claimed = jdbc.update("UPDATE ma_delivery SET claim_owner = ?, claim_until = " + ManagedSchemaTime.SQL_NOW + " + ?,"
                        + " claim_generation = claim_generation + 1, gmt_modified = ? WHERE delivery_kind = 'SESSION_MESSAGE'"
                        + " AND tenant_id = ? AND source_scope_id = ? AND delivery_id = ?"
                        + " AND available_at <= " + ManagedSchemaTime.SQL_NOW + " AND (claim_owner = ? OR claim_until < " + ManagedSchemaTime.SQL_NOW + ")",
                owner, leaseMillis, now, tenantId, ManagedSchemaKeys.identity(senderSessionId), messageId, owner);
        return claimed == 1 ? find(tenantId, senderSessionId, messageId) : null;
    }

    public boolean renew(MessageRow row, String owner, long leaseMillis) {
        return jdbc.update("UPDATE ma_delivery SET claim_until = " + ManagedSchemaTime.SQL_NOW + " + ?"
                        + " WHERE delivery_kind = 'SESSION_MESSAGE' AND tenant_id = ? AND source_scope_id = ?"
                        + " AND delivery_id = ? AND claim_owner = ? AND claim_generation = ?",
                leaseMillis, row.tenantId(), ManagedSchemaKeys.identity(row.senderSessionId()),
                row.messageId(), owner, row.claimGeneration()) == 1;
    }

    public MessageRow find(String tenantId, String senderSessionId, String messageId) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.DELIVERY.columns() + " FROM ma_delivery WHERE source_scope_id = ?"
                        + " AND delivery_kind = 'SESSION_MESSAGE' AND tenant_id = ? AND source_session_id = ?"
                        + " AND delivery_id = ?",
                (result, index) -> new MessageRow(result.getString("tenant_id"), result.getString("source_session_id"),
                        result.getString("delivery_id"), result.getString("target_session_id"),
                        result.getString("transport_state"), result.getString("claim_owner"),
                        result.getLong("claim_until"), result.getInt("attempt_count"), result.getLong("available_at"),
                        result.getString("last_error"), result.getLong("claim_generation")),
                ManagedSchemaKeys.identity(senderSessionId), tenantId, senderSessionId, messageId)
                .stream().findFirst().orElse(null);
    }

    public void advance(MessageRow row, String owner, String state, String targetSessionId,
            long retryDelayMillis, long leaseMillis, long now) {
        if (!List.of("relaying", "delivered").contains(state)) {
            throw new IllegalArgumentException("Unknown message delivery state " + state);
        }
        jdbc.update("UPDATE ma_delivery SET transport_state = ?, target_session_id = ?, attempt_count = ?,"
                        + " reception_state = CASE WHEN ? = 'delivered' THEN 'accepted' ELSE reception_state END,"
                        + " available_at = " + ManagedSchemaTime.SQL_NOW + " + ?, claim_until = " + ManagedSchemaTime.SQL_NOW + " + ?, gmt_modified = ? WHERE delivery_kind = 'SESSION_MESSAGE'"
                        + " AND tenant_id = ? AND source_scope_id = ? AND delivery_id = ?"
                        + " AND claim_owner = ? AND claim_generation = ?",
                state, targetSessionId, Math.max(row.attempts(), 0), state, retryDelayMillis, leaseMillis, now,
                row.tenantId(), ManagedSchemaKeys.identity(row.senderSessionId()), row.messageId(), owner, row.claimGeneration());
    }

    public void scheduleRetry(MessageRow row, String owner, long retryDelayMillis, long leaseMillis, long now) {
        jdbc.update("UPDATE ma_delivery SET available_at = " + ManagedSchemaTime.SQL_NOW + " + ?, claim_until = " + ManagedSchemaTime.SQL_NOW + " + ?, gmt_modified = ?"
                        + " WHERE delivery_kind = 'SESSION_MESSAGE' AND tenant_id = ? AND source_scope_id = ?"
                        + " AND delivery_id = ? AND claim_owner = ? AND claim_generation = ?",
                retryDelayMillis, leaseMillis, now, row.tenantId(), ManagedSchemaKeys.identity(row.senderSessionId()),
                row.messageId(), owner, row.claimGeneration());
    }

    public void defer(MessageRow row, String owner, long retryDelayMillis, String lastError, long leaseMillis, long now) {
        jdbc.update("UPDATE ma_delivery SET attempt_count = ?, available_at = " + ManagedSchemaTime.SQL_NOW + " + ?, last_error = ?,"
                        + " claim_until = " + ManagedSchemaTime.SQL_NOW + " + ?, gmt_modified = ? WHERE delivery_kind = 'SESSION_MESSAGE'"
                        + " AND tenant_id = ? AND source_scope_id = ? AND delivery_id = ?"
                        + " AND claim_owner = ? AND claim_generation = ?",
                row.attempts() + 1, retryDelayMillis, StringUtils.truncate(lastError, 1024), leaseMillis, now,
                row.tenantId(), ManagedSchemaKeys.identity(row.senderSessionId()), row.messageId(), owner, row.claimGeneration());
    }

    public void classify(MessageRow row, String owner, String state, String lastError, long now) {
        if (!List.of("done", "orphaned", "unknown").contains(state)) {
            throw new IllegalArgumentException("Unknown message delivery classification " + state);
        }
        jdbc.update("UPDATE ma_delivery SET transport_state = ?, claim_owner = NULL, claim_until = NULL,"
                        + " consumption_state = CASE WHEN ? = 'done' THEN 'consumed' ELSE consumption_state END,"
                        + " last_error = ?, gmt_modified = ? WHERE delivery_kind = 'SESSION_MESSAGE'"
                        + " AND tenant_id = ? AND source_scope_id = ? AND delivery_id = ?"
                        + " AND claim_owner = ? AND claim_generation = ?",
                state, state, StringUtils.truncate(lastError, 1024), now, row.tenantId(),
                ManagedSchemaKeys.identity(row.senderSessionId()), row.messageId(), owner, row.claimGeneration());
    }
}
