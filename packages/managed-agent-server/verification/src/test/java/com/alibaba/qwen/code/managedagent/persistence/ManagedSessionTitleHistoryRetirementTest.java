package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedSessionTitleHistoryRetirementTest {
    @Test
    void permanentRetirementDeletesTitleHistoryOnlyForItsSession() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:title-history-retirement-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        for (String session : List.of("retiring", "protected")) {
            tx.executeWithoutResult(status ->
                    new ExtensionRecordJournal(sessions, "tenant", "workspace", session).open());
            jdbc.update(
                    "INSERT INTO ma_session_title_history"
                            + " (tenant_id, session_id, ordinal, title, title_source, recorded_at)"
                            + " VALUES (?, ?, 1, ?, 'manual', 1000)",
                    "tenant", session, "Old title");
        }
        jdbc.update("UPDATE ma_session SET retired_at = 1 WHERE tenant_id = ? AND session_id = ?",
                "tenant", "retiring");

        boolean deleted = true;
        for (int round = 0; round < 100 && deleted; round++) {
            deleted = Boolean.TRUE.equals(tx.execute(status ->
                    ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, "tenant", "retiring", 128)));
        }
        assertThat(deleted).isFalse();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_title_history WHERE tenant_id = ? AND session_id = ?",
                Long.class, "tenant", "retiring")).isZero();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_session_title_history WHERE tenant_id = ? AND session_id = ?",
                Long.class, "tenant", "protected")).isEqualTo(1);
    }
}
