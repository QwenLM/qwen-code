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
public class ManagedMessageHandoffMySqlIT extends ManagedMessageHandoffTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }

    @Test
    void unprojectedTailScanUsesPublicEventBusinessKeyWithoutFilesort() {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " gmt_create, gmt_modified) VALUES ('tenant-plan', 'session-plan',"
                        + " 'qwen-code', 'ACTIVE', 1000, 1000)");
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, covered_sequence, projection_due_at, gmt_modified)"
                        + " VALUES ('tenant-plan', 'session-plan', 'SESSION', '', 200, 190, 50000, 1000)");
        String[] types = {
            "turn.accepted", "item.reasoning.delta", "item.output_text.delta",
            "item.tool_call.updated", "turn.completed"
        };
        for (int seq = 1; seq <= 200; seq++) {
            String type = seq > 190 ? "item.output_text.delta" : types[seq % types.length];
            jdbc.update("INSERT INTO ma_public_event (tenant_id, session_id, sequence_id, event_id,"
                            + " turn_id, event_type, data_json, is_terminal, source_key, gmt_create,"
                            + " schema_version, projection_version)"
                            + " VALUES ('tenant-plan', 'session-plan', ?, ?, ?, ?,"
                            + " '{\"text\":\"x\"}', 0, ?, 1000, 1, 1)",
                    seq, "evt-plan-" + seq, "turn-" + (seq / 5), type, "src-plan-" + seq);
        }
        jdbc.execute("ANALYZE TABLE ma_public_event");

        List<Map<String, Object>> plan = jdbc.queryForList(
                "EXPLAIN SELECT event_type, turn_id FROM ma_public_event"
                        + " WHERE stream_kind = 'SESSION' AND stream_id = ''"
                        + " AND tenant_id = ? AND session_id = ?"
                        + " AND sequence_id > ? AND sequence_id <= ?"
                        + " ORDER BY sequence_id ASC LIMIT ?",
                "tenant-plan", "session-plan", 190L, 200L, 257);
        Map<String, Object> row = plan.getFirst();
        assertThat(row.get("key")).isEqualTo("uk_ma_public_event_business_key");
        assertThat(String.valueOf(row.get("Extra"))).doesNotContain("Using filesort");
    }

    @Test
    void activeTurnLookupWalksTheSessionTurnIndexWithoutSorting() {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                        + " gmt_create, gmt_modified) VALUES ('tenant-plan', 'session-plan',"
                        + " 'qwen-code', 'ACTIVE', 1000, 1000)");
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                        + " last_sequence, covered_sequence, projection_due_at, gmt_modified)"
                        + " VALUES ('tenant-plan', 'session-plan', 'SESSION', '', 0, 0, 0, 1000)");
        // Other Sessions' Turns keep the session index selective, as in a shared table.
        for (int index = 1; index <= 600; index++) {
            jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json,"
                            + " payload_digest, status, harness_event_epoch, dispatch_owner,"
                            + " dispatch_lease_until, gmt_create, gmt_modified)"
                            + " VALUES ('tenant-plan', ?, ?, ?, '[]', 'digest', 'COMPLETED',"
                            + " 'epoch', 'owner', 0, ?, ?)",
                    index % 3 == 0 ? "session-plan" : "session-other-" + (index % 3),
                    "turn-" + index, "prompt-" + index, 1000L + index, 1000L + index);
        }
        jdbc.execute("ANALYZE TABLE ma_turn");

        List<Map<String, Object>> plan = jdbc.queryForList("EXPLAIN " + MessageHandoffReader.FIRST_PAGE_PROGRESS_SQL,
                "tenant-plan", "session-plan", "tenant-plan", "session-plan");
        Map<String, Object> turns = plan.stream()
                .filter(row -> "t".equals(row.get("table")))
                .findFirst()
                .orElseThrow();
        assertThat(turns.get("key")).as("plan %s", plan).isEqualTo("idx_ma_turn_session_created");
        assertThat(String.valueOf(turns.get("Extra"))).as("plan %s", plan).doesNotContain("Using filesort");
    }
}
