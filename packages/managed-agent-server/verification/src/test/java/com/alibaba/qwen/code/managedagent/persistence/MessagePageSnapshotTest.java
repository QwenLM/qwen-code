package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class MessagePageSnapshotTest {
    @Test
    void existingItemAndProgressAdvanceTogetherBetweenPageReads() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        var manager = new DataSourceTransactionManager(source);
        var writer = new TransactionTemplate(manager);
        writer.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        var reader = new TransactionTemplate(manager);
        reader.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        reader.setReadOnly(true);
        var jdbc = new ManagedSchemaJdbcTemplate(source) {
            boolean advanced;

            @Override
            public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
                var result = super.query(sql, mapper, args);
                if (!advanced && sql.contains("FROM ma_session")) {
                    advanced = true;
                    writer.executeWithoutResult(status -> {
                        assertThat(update("UPDATE ma_message SET last_sequence=11, item_status='completed'"))
                                .isEqualTo(1);
                        assertThat(update("UPDATE ma_event_stream SET covered_sequence=11, last_sequence=11"))
                                .isEqualTo(1);
                    });
                }
                return result;
            }
        };
        var store = new ManagedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new SdkHarnessRules());
        jdbc.update("INSERT INTO ma_session(tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                + " VALUES('tenant','session','qwen-code',0,0)");
        jdbc.update("INSERT INTO ma_event_stream(tenant_id,session_id,stream_kind,stream_id,"
                + "last_sequence,covered_sequence,gmt_modified) VALUES('tenant','session','SESSION','',10,10,0)");
        jdbc.update("INSERT INTO ma_message(tenant_id,session_id,item_id,turn_id,item_type,item_status,"
                + "attributes_json,first_sequence,last_sequence,gmt_create,gmt_modified,parts_json)"
                + " VALUES('tenant','session','item','turn','message','in_progress','{}',3,10,0,0,'[]')");

        var before = reader.execute(status -> store.findMessagePage("tenant", "session", null, 1, true));
        assertThat(before.coveredSequence()).isEqualTo(10);
        assertThat(before.items()).singleElement().satisfies(item -> {
            assertThat(item.lastSequence()).isEqualTo(10);
            assertThat(item.status()).isEqualTo("in_progress");
        });
        var after = reader.execute(status -> store.findMessagePage("tenant", "session", null, 1, false, 1));
        assertThat(after.coveredSequence()).isEqualTo(11);
        assertThat(after.items()).singleElement().satisfies(item -> {
            assertThat(item.lastSequence()).isEqualTo(11);
            assertThat(item.status()).isEqualTo("completed");
        });

        jdbc.update("UPDATE ma_message SET last_sequence=12");
        assertThatThrownBy(() -> reader.execute(status -> store.findMessagePage("tenant", "session", null, 1, true)))
                .isInstanceOf(IllegalStateException.class).hasMessage("Message projection differs from its progress.");
    }
}
