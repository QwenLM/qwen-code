package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedHarnessRequestRetirementTest {
    protected DataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:harness-request-retirement-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    @Test
    void permanentRetirementDrainsHarnessRequestsOnlyForTheirSession() {
        var source = source();
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        var sessions = VerificationFixtures.managedSessionStore(jdbc);
        for (String session : List.of("retiring", "protected")) {
            tx.executeWithoutResult(status -> new ExtensionRecordJournal(sessions, "tenant", "workspace", session).open());
            for (int item = 0; item < 2; item++) {
                jdbc.update("INSERT INTO ma_harness_request (request_id,tenant_id,session_id,placement_epoch,"
                                + "holder_boot_id,method,path,headers_json,deadline,state,gmt_create,gmt_modified)"
                                + " VALUES (?,?,?,1,'boot','GET',?,'{}',1,'PENDING',1,1)",
                        session + "-request-" + item, "tenant", session, "/session/" + session + "/status");
            }
        }
        jdbc.update("UPDATE ma_session SET retired_at=1 WHERE tenant_id='tenant' AND session_id='retiring'");

        boolean deleted = true;
        for (int round = 0; round < 100 && deleted; round++) {
            deleted = Boolean.TRUE.equals(tx.execute(status ->
                    ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, "tenant", "retiring", 1)));
        }

        assertThat(deleted).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request WHERE tenant_id='tenant'"
                + " AND session_id='retiring'", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_harness_request WHERE tenant_id='tenant'"
                + " AND session_id='protected'", Integer.class)).isEqualTo(2);
    }
}
