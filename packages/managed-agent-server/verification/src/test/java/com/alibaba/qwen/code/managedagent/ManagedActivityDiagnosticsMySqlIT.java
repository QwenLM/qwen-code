package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaMySqlDatabase;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.RegisterExtension;
import org.junit.jupiter.api.parallel.Execution;
import org.junit.jupiter.api.parallel.ExecutionMode;

import javax.sql.DataSource;

import static org.assertj.core.api.Assertions.assertThat;

@Execution(ExecutionMode.SAME_THREAD)
class ManagedActivityDiagnosticsMySqlIT extends ManagedActivityDiagnosticsTest {
    @RegisterExtension
    static final ManagedSchemaMySqlDatabase database = new ManagedSchemaMySqlDatabase();

    @Override
    protected DataSource dataSource() {
        return database.initializedSource();
    }

    @Test
    void activityIndexSupportsSessionDomainKeysetReads() {
        var jdbc = new org.springframework.jdbc.core.JdbcTemplate(database.source());
        var plan = jdbc.queryForList("EXPLAIN SELECT record_resource_id, gmt_create, record_id FROM ma_session_record"
                + " WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ? AND domain = ? AND delivery_state IS NULL"
                + " ORDER BY gmt_create DESC, record_id DESC LIMIT 512", "tenant", "session",
                "hosted_tool_diagnostic");
        assertThat(plan).hasSize(1);
        // possible_keys still lists the index even when the planner chooses
        // another one plus a filesort, so pin the chosen key and the absence
        // of a filesort instead.
        assertThat(String.valueOf(plan.getFirst().get("key"))).isEqualTo("idx_ma_record_session_delivery");
        assertThat(String.valueOf(plan.getFirst().get("Extra"))).doesNotContain("Using filesort");
    }
}
