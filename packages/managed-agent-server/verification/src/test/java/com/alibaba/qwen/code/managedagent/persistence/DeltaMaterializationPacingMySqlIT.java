package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

@Execution(ExecutionMode.SAME_THREAD)
public class DeltaMaterializationPacingMySqlIT extends DeltaMaterializationPacingTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }

    @Test
    void targetScanUsesStreamProjectionIndexWithoutFilesort() {
        for (int index = 0; index < 100; index++) {
            String sessionId = "session-plan-" + index;
            long lastSequence = index < 40 ? 2L : 1L;
            long dueAt = index < 20 ? 0L : 50_000L;
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                            + " gmt_create, gmt_modified) VALUES ('tenant-1', ?, 'qwen-code',"
                            + " 'ACTIVE', 1000, 1000)",
                    sessionId);
            jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind,"
                            + " stream_id, last_sequence, covered_sequence, projection_due_at,"
                            + " gmt_modified) VALUES ('tenant-1', ?, 'SESSION', '', ?, 1, ?, ?)",
                    sessionId, lastSequence, dueAt, 1000L + index);
        }
        jdbc.execute("ANALYZE TABLE ma_session, ma_event_stream");

        List<Map<String, Object>> plan = jdbc.queryForList(
                "EXPLAIN SELECT s.tenant_id, s.session_id FROM ma_session s"
                        + " JOIN ma_event_stream p ON p.tenant_id = s.tenant_id"
                        + " AND p.session_id = s.session_id AND p.stream_kind = 'SESSION'"
                        + " AND p.stream_id = '' WHERE s.session_kind = 'PUBLIC'"
                        + " AND s.retired_at IS NULL AND s.status <> 'DELETED'"
                        + " AND p.is_projection_pending = TRUE AND p.projection_due_at <= ?"
                        + " ORDER BY p.projection_due_at ASC, p.gmt_modified ASC LIMIT 33",
                10_000L);
        Map<String, Object> streamRow = plan.stream()
                .filter(row -> "p".equals(row.get("table")))
                .findFirst()
                .orElseThrow();
        assertThat(streamRow.get("key")).isEqualTo("idx_ma_stream_projection");
        assertThat(String.valueOf(streamRow.get("Extra"))).doesNotContain("Using filesort");
    }
}
