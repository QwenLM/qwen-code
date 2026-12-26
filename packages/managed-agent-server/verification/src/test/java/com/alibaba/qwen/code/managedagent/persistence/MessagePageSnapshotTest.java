package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.SQLException;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class MessagePageSnapshotTest {
    @Test
    void existingItemProgressBodyAndEventAdvanceTogetherBetweenPageReads() throws Exception {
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
        List<String> sessionSqls = new ArrayList<>();
        var jdbc = new ManagedSchemaJdbcTemplate(source) {
            boolean advanced;

            @Override
            public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
                var result = super.query(sql, mapper, args);
                if (sql.contains("FROM ma_session")) {
                    sessionSqls.add(sql);
                }
                if (!advanced && sql.contains("FROM ma_session")) {
                    advanced = true;
                    writer.executeWithoutResult(status -> {
                        assertThat(update("UPDATE ma_message SET last_sequence=11, item_status='completed'"))
                                .isEqualTo(1);
                        assertThat(update("UPDATE ma_event_stream SET covered_sequence=11, last_sequence=11"))
                                .isEqualTo(1);
                        assertThat(update("UPDATE ma_resource SET byte_length=?, sha256=?, inline_bytes=?"
                                + " WHERE resource_id='body'", newBody.length,
                                WorkspaceEvidenceResources.digest(newBody), newBody)).isEqualTo(1);
                        assertThat(update("UPDATE ma_public_event SET data_json=? WHERE event_id='event-1'",
                                "{\"marker\":\"NEW\"}")).isEqualTo(1);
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
        jdbc.update("INSERT INTO ma_resource(tenant_id,session_id,resource_id,kind,schema_version,"
                + "byte_length,sha256,storage_kind,inline_bytes,state,gmt_create,last_verified_at)"
                + " VALUES('tenant','session','body','managed-message-parts',1,?,?,'MYSQL_INLINE',?,'REFERENCED',0,0)",
                oldBody.length, WorkspaceEvidenceResources.digest(oldBody), oldBody);
        jdbc.update("INSERT INTO ma_message(tenant_id,session_id,item_id,turn_id,item_type,item_status,"
                + "attributes_json,first_sequence,last_sequence,gmt_create,gmt_modified,parts_json,"
                + "body_resource_ref) VALUES('tenant','session','item','turn','message','in_progress',"
                + "'{}',3,10,0,0,'[]',?)",
                ManagedIdentityRefs.resourceRef("tenant", "session", "body"));
        jdbc.update("INSERT INTO ma_public_event(tenant_id,session_id,sequence_id,event_id,turn_id,"
                + "event_type,data_json,is_terminal,gmt_create) VALUES('tenant','session',4,'event-1',"
                + "'turn','turn.completed','{\"marker\":\"OLD\"}',TRUE,0)");

        var before = reader.execute(status -> store.findMessagePage("tenant", "session", null, 1, true));
        assertThat(before.coveredSequence()).isEqualTo(10);
        assertThat(before.items()).singleElement().satisfies(item -> {
            assertThat(item.lastSequence()).isEqualTo(10);
            assertThat(item.status()).isEqualTo("in_progress");
            assertThat(item.content()).extracting(ItemPartRecord::text).containsExactly("OLD BODY");
        });
        assertThat(before.events()).singleElement()
                .satisfies(event -> assertThat(event.data()).containsEntry("marker", "OLD"));
        assertThat(sessionSqls).singleElement().satisfies(sql -> assertThat(sql)
                .contains("LEFT JOIN ma_message m ON 1 = 0", "LEFT JOIN ma_resource r ON 1 = 0",
                        "LEFT JOIN ma_public_event e ON 1 = 0", "LEFT JOIN ma_turn t ON 1 = 0"));

        var after = reader.execute(status -> store.findMessagePage("tenant", "session", null, 1, true));
        assertThat(after.coveredSequence()).isEqualTo(11);
        assertThat(after.items()).singleElement().satisfies(item -> {
            assertThat(item.lastSequence()).isEqualTo(11);
            assertThat(item.status()).isEqualTo("completed");
            assertThat(item.content()).extracting(ItemPartRecord::text).containsExactly("NEW BODY!");
        });
        assertThat(after.events()).singleElement()
                .satisfies(event -> assertThat(event.data()).containsEntry("marker", "NEW"));

        jdbc.update("UPDATE ma_message SET last_sequence=12");
        assertThatThrownBy(() -> reader.execute(status -> store.findMessagePage("tenant", "session", null, 1, true)))
                .isInstanceOf(IllegalStateException.class).hasMessage("Message projection differs from its progress.");
    }

    @Test
    void nonH2SessionLookupKeepsSqlWithoutSnapshotJoins() {
        var h2 = new JdbcDataSource();
        h2.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(h2);
        var source = new MySqlProductDataSource(h2);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var store = new ManagedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new SdkHarnessRules());
        jdbc.update("INSERT INTO ma_session(tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                + " VALUES('tenant','session','qwen-code',0,0)");
        jdbc.update("INSERT INTO ma_event_stream(tenant_id,session_id,stream_kind,stream_id,"
                + "last_sequence,covered_sequence,gmt_modified) VALUES('tenant','session','SESSION','',3,3,0)");
        jdbc.update("INSERT INTO ma_message(tenant_id,session_id,item_id,turn_id,item_type,item_status,"
                + "attributes_json,first_sequence,last_sequence,gmt_create,gmt_modified,parts_json)"
                + " VALUES('tenant','session','item','turn','message','completed','{}',1,3,0,0,'[]')");
        var reader = new TransactionTemplate(new DataSourceTransactionManager(source));
        reader.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        reader.setReadOnly(true);

        var page = reader.execute(status -> store.findMessagePage("tenant", "session", null, 1, true));
        assertThat(page.items()).singleElement().satisfies(item -> assertThat(item.itemId()).isEqualTo("item"));
        var handoff = reader.execute(status -> store.findMessageHandoffPage("tenant", "session", null, 1));
        assertThat(handoff.items()).singleElement().satisfies(item -> assertThat(item.itemId()).isEqualTo("item"));
        assertThat(source.sqls()).filteredOn(sql -> sql.contains("FROM ma_session"))
                .hasSize(2).allSatisfy(sql -> assertThat(sql)
                        .contains("LEFT JOIN ma_event_stream es")
                        .doesNotContain("LEFT JOIN ma_message m", "LEFT JOIN ma_resource r",
                                "LEFT JOIN ma_public_event e", "LEFT JOIN ma_turn t"));
    }

    private static byte[] parts(String text) throws Exception {
        return new ObjectMapper().writeValueAsBytes(List.of(
                new ItemPartRecord("text", "text", text, 3, 10, 0, 0, 1)));
    }

    /** Reports MySQL metadata while delegating execution to H2. */
    private static final class MySqlProductDataSource extends DelegatingDataSource {
        private final List<String> sqls = new ArrayList<>();

        private MySqlProductDataSource(DataSource delegate) {
            super(delegate);
        }

        synchronized List<String> sqls() {
            return List.copyOf(sqls);
        }

        @Override
        public Connection getConnection() throws SQLException {
            return wrap(super.getConnection());
        }

        @Override
        public Connection getConnection(String username, String password) throws SQLException {
            return wrap(super.getConnection(username, password));
        }

        private Connection wrap(Connection delegate) {
            return (Connection) Proxy.newProxyInstance(
                    Connection.class.getClassLoader(),
                    new Class<?>[] {Connection.class},
                    (proxy, method, args) -> {
                        if ("getMetaData".equals(method.getName())) {
                            return wrapMetaData(delegate.getMetaData());
                        }
                        if ("prepareStatement".equals(method.getName()) && args != null && args.length > 0
                                && args[0] instanceof String sql) {
                            synchronized (this) {
                                sqls.add(sql);
                            }
                        }
                        return invoke(delegate, method, args);
                    });
        }

        private static DatabaseMetaData wrapMetaData(DatabaseMetaData delegate) {
            return (DatabaseMetaData) Proxy.newProxyInstance(
                    DatabaseMetaData.class.getClassLoader(),
                    new Class<?>[] {DatabaseMetaData.class},
                    (proxy, method, args) -> "getDatabaseProductName".equals(method.getName())
                            ? "MySQL" : invoke(delegate, method, args));
        }

        private static Object invoke(Object target, Method method, Object[] args) throws Throwable {
            try {
                return method.invoke(target, args);
            } catch (InvocationTargetException error) {
                throw error.getCause();
            }
        }
    }
}
