package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

final class HistoryPageSnapshotFixture {
    static final String TENANT = "tenant";
    static final String SESSION = "session";
    static final String TURN = "turn-1";
    static final String ITEM = EventIdentity.assistantItemId(TURN);

    final TransactionTemplate writer;
    final TransactionTemplate reader;
    final ManagedSchemaJdbcTemplate jdbc;
    final ManagedAgentStore store;
    final List<String> sessionSqls = new ArrayList<>();
    private final List<AfterQueryHook> hooks = new ArrayList<>();

    HistoryPageSnapshotFixture() {
        this(inMemoryH2Source());
    }

    static JdbcDataSource inMemoryH2Source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        return source;
    }

    HistoryPageSnapshotFixture(DataSource source) {
        var manager = new DataSourceTransactionManager(source);
        writer = new TransactionTemplate(manager);
        writer.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        reader = new TransactionTemplate(manager);
        reader.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        reader.setReadOnly(true);
        jdbc = new ManagedSchemaJdbcTemplate(source) {
            @Override
            public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
                var result = super.query(sql, mapper, args);
                afterQuery(sql);
                return result;
            }

            @Override
            public Map<String, Object> queryForMap(String sql, Object... args) {
                var result = super.queryForMap(sql, args);
                afterQuery(sql);
                return result;
            }
        };
        store = new ManagedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new SdkHarnessRules());
    }

    void afterQuery(String fragment, Runnable action) {
        hooks.add(new AfterQueryHook(fragment, action));
    }

    private void afterQuery(String sql) {
        if (sql.contains("FROM ma_session")) {
            sessionSqls.add(sql);
        }
        AfterQueryHook hook = takeMatchingHook(sql);
        if (hook != null) {
            hook.action().run();
        }
    }

    private AfterQueryHook takeMatchingHook(String sql) {
        for (int index = 0; index < hooks.size(); index++) {
            if (sql.contains(hooks.get(index).fragment())) {
                return hooks.remove(index);
            }
        }
        return null;
    }

    void seedSession() {
        jdbc.update("INSERT INTO ma_session(tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                + " VALUES(?,?,?,0,0)", TENANT, SESSION, "qwen-code");
    }

    void seedStream(long coveredSequence, long lastSequence) {
        jdbc.update("INSERT INTO ma_event_stream(tenant_id,session_id,stream_kind,stream_id,"
                + "last_sequence,covered_sequence,gmt_modified) VALUES(?,?,'SESSION','',?,?,0)",
                TENANT, SESSION, lastSequence, coveredSequence);
    }

    void seedTurn(String turnId, String status) {
        jdbc.update("INSERT INTO ma_turn(tenant_id,session_id,turn_id,prompt_id,input_json,payload_digest,"
                + "status,gmt_create,gmt_modified) VALUES(?,?,?,?,'[]','digest',?,5,5)",
                TENANT, SESSION, turnId, "prompt-" + turnId, status);
    }

    void seedResource(String resourceId, String text) throws Exception {
        byte[] body = parts(text);
        jdbc.update("INSERT INTO ma_resource(tenant_id,session_id,resource_id,kind,schema_version,"
                + "byte_length,sha256,storage_kind,inline_bytes,state,gmt_create,last_verified_at)"
                + " VALUES(?,?,?,'managed-message-parts',1,?,?,'MYSQL_INLINE',?,'REFERENCED',0,0)",
                TENANT, SESSION, resourceId, body.length, WorkspaceEvidenceResources.digest(body), body);
    }

    void seedMessage(String itemId, String turnId, String status,
            long firstSequence, long lastSequence, String bodyResourceId) {
        jdbc.update("INSERT INTO ma_message(tenant_id,session_id,item_id,turn_id,item_type,item_role,"
                + "item_status,attributes_json,first_sequence,last_sequence,gmt_create,gmt_modified,"
                + "parts_json,body_resource_ref) VALUES(?,?,?,?,'message','assistant',?,'{}',?,?,0,0,'[]',?)",
                TENANT, SESSION, itemId, turnId, status, firstSequence, lastSequence,
                ManagedIdentityRefs.resourceRef(TENANT, SESSION, bodyResourceId));
    }

    void seedInlineMessage(String itemId, String turnId, String status,
            long firstSequence, long lastSequence, String text) throws Exception {
        jdbc.update("INSERT INTO ma_message(tenant_id,session_id,item_id,turn_id,item_type,item_role,"
                + "item_status,attributes_json,first_sequence,last_sequence,gmt_create,gmt_modified,"
                + "parts_json) VALUES(?,?,?,?,'message','assistant',?,'{}',?,?,0,0,?)",
                TENANT, SESSION, itemId, turnId, status, firstSequence, lastSequence,
                new String(parts(text), StandardCharsets.UTF_8));
    }

    void seedEvent(long sequence, String eventId, String turnId, String eventType, String dataJson) {
        jdbc.update("INSERT INTO ma_public_event(tenant_id,session_id,sequence_id,event_id,turn_id,"
                + "event_type,data_json,is_terminal,gmt_create) VALUES(?,?,?,?,?,?,?,TRUE,0)",
                TENANT, SESSION, sequence, eventId, turnId, eventType, dataJson);
    }

    static byte[] parts(String text) throws Exception {
        return new ObjectMapper().writeValueAsBytes(List.of(
                new ItemPartRecord("text", "text", text, 3, 10, 0, 0, 1)));
    }

    private record AfterQueryHook(String fragment, Runnable action) {}
}
