package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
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

class MessageHandoffSnapshotTest {
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final String TURN = "turn-1";
    private static final String ITEM = EventIdentity.assistantItemId(TURN);

    @Test
    void firstPageReadsItemBodyEventTurnAndProgressFromOneSnapshot() throws Exception {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        var manager = new DataSourceTransactionManager(source);
        var writer = new TransactionTemplate(manager);
        writer.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        var reader = new TransactionTemplate(manager);
        reader.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        reader.setReadOnly(true);
        byte[] oldBody = parts("OLD BODY");
        byte[] newBody = parts("NEW BODY!");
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
                        assertThat(update("UPDATE ma_turn SET status='COMPLETED' WHERE turn_id=?", TURN))
                                .isEqualTo(1);
                        assertThat(update("UPDATE ma_resource SET byte_length=?, sha256=?, inline_bytes=?"
                                + " WHERE resource_id='body'", newBody.length,
                                WorkspaceEvidenceResources.digest(newBody), newBody)).isEqualTo(1);
                        assertThat(update("UPDATE ma_public_event SET data_json=? WHERE event_id='event-1'",
                                "{\"usage\":{\"inputTokens\":200}}")).isEqualTo(1);
                    });
                }
                return result;
            }
        };
        var store = new ManagedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new SdkHarnessRules());
        jdbc.update("INSERT INTO ma_session(tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                + " VALUES(?,?,?,0,0)", TENANT, SESSION, "qwen-code");
        jdbc.update("INSERT INTO ma_event_stream(tenant_id,session_id,stream_kind,stream_id,"
                + "last_sequence,covered_sequence,gmt_modified) VALUES(?,?,'SESSION','',10,10,0)", TENANT, SESSION);
        jdbc.update("INSERT INTO ma_turn(tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                + "status,gmt_create,gmt_modified) VALUES(?,?,?,'prompt-1','[]','digest','RUNNING',5,5)",
                TENANT, SESSION, TURN);
        jdbc.update("INSERT INTO ma_resource(tenant_id,session_id,resource_id,kind,schema_version,"
                + "byte_length,sha256,storage_kind,inline_bytes,state,gmt_create,last_verified_at)"
                + " VALUES(?,?,'body','managed-message-parts',1,?,?,'MYSQL_INLINE',?,'REFERENCED',0,0)",
                TENANT, SESSION, oldBody.length, WorkspaceEvidenceResources.digest(oldBody), oldBody);
        jdbc.update("INSERT INTO ma_message(tenant_id,session_id,item_id,turn_id,item_type,item_role,"
                + "item_status,attributes_json,first_sequence,last_sequence,gmt_create,gmt_modified,"
                + "parts_json,body_resource_ref) VALUES(?,?,?,?,'message','assistant','in_progress',"
                + "'{}',3,10,0,0,'[]',?)",
                TENANT, SESSION, ITEM, TURN, ManagedIdentityRefs.resourceRef(TENANT, SESSION, "body"));
        jdbc.update("INSERT INTO ma_public_event(tenant_id,session_id,sequence_id,event_id,turn_id,"
                + "event_type,data_json,is_terminal,gmt_create) VALUES(?,?,4,'event-1',?,"
                + "'turn.completed','{\"usage\":{\"inputTokens\":100}}',TRUE,0)", TENANT, SESSION, TURN);

        var before = reader.execute(status -> store.findMessageHandoffPage(TENANT, SESSION, null, 10));
        assertThat(before.coveredSequence()).isEqualTo(10);
        assertThat(before.lastSequence()).isEqualTo(10);
        assertThat(before.activeTurnId()).isEqualTo(TURN);
        assertThat(before.items()).singleElement().satisfies(item -> {
            assertThat(item.itemId()).isEqualTo(ITEM);
            assertThat(item.lastSequence()).isEqualTo(10);
            assertThat(item.status()).isEqualTo("in_progress");
            assertThat(item.content()).extracting(ItemPartRecord::text).containsExactly("OLD BODY");
        });
        assertThat(before.usage().get(ITEM)).containsEntry("inputTokens", 100);

        var after = reader.execute(status -> store.findMessageHandoffPage(TENANT, SESSION, null, 10));
        assertThat(after.coveredSequence()).isEqualTo(11);
        assertThat(after.lastSequence()).isEqualTo(11);
        assertThat(after.activeTurnId()).isNull();
        assertThat(after.items()).singleElement().satisfies(item -> {
            assertThat(item.lastSequence()).isEqualTo(11);
            assertThat(item.status()).isEqualTo("completed");
            assertThat(item.content()).extracting(ItemPartRecord::text).containsExactly("NEW BODY!");
        });
        assertThat(after.usage().get(ITEM)).containsEntry("inputTokens", 200);
    }

    private static byte[] parts(String text) throws Exception {
        return new ObjectMapper().writeValueAsBytes(List.of(
                new ItemPartRecord("text", "text", text, 3, 10, 0, 0, 1)));
    }
}
