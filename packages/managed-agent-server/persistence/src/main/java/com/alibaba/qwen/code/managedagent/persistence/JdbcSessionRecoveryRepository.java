package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.SessionRecoveryRepository;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

@Repository
public class JdbcSessionRecoveryRepository implements SessionRecoveryRepository {
    private static final String MAYBE_SUBMITTED = "(status NOT IN ('CANCELLED', 'FAILED')"
            + " OR is_submission_attempted = TRUE OR harness_event_epoch IS NOT NULL)";
    private final JdbcTemplate jdbc;
    public JdbcSessionRecoveryRepository(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc) { this.jdbc = jdbc; }

    @Override
    public List<HeadRecovery> heads(String tenantId, String sessionId) {
        return jdbc.query("SELECT recovery_status, recovery_detail_code, state,"
                        + " activation_phase, activation_head_revision, journal_revision,"
                        + " is_wake_pending, wake_head_revision, wake_seal_revision,"
                        + " wake_seal_background, wake_seal_parked_owner"
                        + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?"
                        + " AND head_kind = 'MANAGED_SESSION'",
                (row, index) -> new HeadRecovery(row.getString("recovery_status"),
                        row.getString("recovery_detail_code"),
                        row.getString("state"),
                        row.getString("activation_phase"),
                        row.getObject("activation_head_revision", Long.class),
                        row.getObject("journal_revision", Long.class),
                        row.getInt("is_wake_pending") != 0,
                        row.getObject("wake_head_revision", Long.class),
                        row.getObject("wake_seal_revision", Long.class),
                        row.getInt("wake_seal_background") != 0,
                        "wake".equals(row.getString("wake_seal_parked_owner"))), tenantId, sessionId);
    }

    @Override
    public boolean hasUnsettledWork(String tenantId, String sessionId) {
        return hasUnsettledWork(tenantId, sessionId, false);
    }

    @Override
    public boolean hasUnsettledWork(String tenantId, String sessionId,
            boolean backgroundCertified) {
        // The cleanup arm is the debt scanner's own predicate: a REFERENCED
        // HOSTED_CLEANUP ref is an owed release whoever holds the writer.
        // runtime_state is non-null only while a projected run's Runtime
        // execution is live, so it names unsettled MCP, Hook, extension,
        // child and Monitor work without reading a record body.
        // The record and ref arms lead with (tenant_id, session_id), the prefix
        // of every index on those tables, and inspect() projects this onto
        // every ordinary read of a suspended Session.
        String turns = "SELECT EXISTS(SELECT 1 FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                + " AND status IN ('ACCEPTED', 'RUNNING', 'CANCELLING'))";
        if (backgroundCertified) {
            return Boolean.TRUE.equals(jdbc.queryForObject(turns, Boolean.class, tenantId, sessionId));
        }
        return Boolean.TRUE.equals(jdbc.queryForObject(
                turns
                        + " OR EXISTS(SELECT 1 FROM ma_session_record WHERE tenant_id = ? AND session_id = ?"
                        + " AND record_kind = 'DOMAIN' AND runtime_state IS NOT NULL)"
                        + " OR EXISTS(SELECT 1 FROM ma_resource_ref r JOIN ma_resource m"
                        + " ON m.tenant_id = r.tenant_id AND m.session_id = r.session_id"
                        + " AND m.resource_id = r.resource_id WHERE r.tenant_id = ? AND r.session_id = ?"
                        + " AND r.owner_kind = 'HOSTED_CLEANUP' AND m.state = 'REFERENCED')",
                Boolean.class, tenantId, sessionId, tenantId, sessionId, tenantId, sessionId));
    }

    @Override
    public boolean hasNativeTerminal(String tenantId, String sessionId, String turnId) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM ma_public_event WHERE tenant_id = ? AND session_id = ?"
                        + " AND turn_id = ? AND stream_kind = 'SESSION' AND is_terminal = 1"
                        + " AND source_key IS NOT NULL)",
                Boolean.class, tenantId, sessionId, turnId));
    }

    @Override
    public long nonInitialTurns(String tenantId, String sessionId) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?"
                        + " AND " + MAYBE_SUBMITTED,
                Long.class, tenantId, sessionId);
    }

    @Override
    public HarnessInput lastHarnessInput(String tenantId, String sessionId) {
        record Turn(HarnessInput input, boolean maybeSubmitted) { }
        // Newest first, down to the last Turn that may have been submitted.
        List<Turn> turns = jdbc.query("SELECT turn_id, prompt_id, " + MAYBE_SUBMITTED + " AS maybe_submitted"
                        + " FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND id >= COALESCE((SELECT MAX(id)"
                        + " FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND " + MAYBE_SUBMITTED + "), 0)"
                        + " ORDER BY id DESC",
                (row, index) -> new Turn(new HarnessInput(row.getString("turn_id"), row.getString("prompt_id")),
                        row.getBoolean("maybe_submitted")), tenantId, sessionId, tenantId, sessionId);
        if (turns.isEmpty()) {
            return null;
        }
        List<Object> arguments = new ArrayList<>(List.of(tenantId, sessionId));
        turns.forEach(turn -> arguments.add(ManagedSchemaKeys.identity(
                ManagedIdentityRefs.commandRef("submitInput", turn.input().promptId()))));
        Set<String> admitted = new HashSet<>(jdbc.queryForList("SELECT command_id FROM ma_session_journal_tx"
                        + " WHERE tenant_id = ? AND session_id = ? AND command_ref IN ("
                        + AgentStoreRows.placeholders(turns.size()) + ")",
                String.class, arguments.toArray()));
        return turns.stream().filter(turn -> turn.maybeSubmitted() || admitted.contains(turn.input().promptId()))
                .map(Turn::input).findFirst().orElse(null);
    }
}
