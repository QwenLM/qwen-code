package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessagePage;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class MessagePageSnapshotTest {
    @Test
    void existingItemProgressBodyAndEventAdvanceTogetherBetweenPageReads() throws Exception {
        var fixture = new HistoryPageSnapshotFixture();
        fixture.seedSession();
        fixture.seedStream(10, 10);
        fixture.seedResource("body", "OLD BODY");
        fixture.seedMessage("item", "turn", "in_progress", 3, 10, "body");
        fixture.seedEvent(4, "event-1", "turn", "turn.completed", "{\"marker\":\"OLD\"}");
        byte[] newBody = HistoryPageSnapshotFixture.parts("NEW BODY!");
        fixture.afterQuery("FROM ma_session", () -> fixture.writer.executeWithoutResult(status -> {
            var jdbc = fixture.jdbc;
            assertThat(jdbc.update("UPDATE ma_message SET last_sequence=11, item_status='completed'"))
                    .isEqualTo(1);
            assertThat(jdbc.update("UPDATE ma_event_stream SET covered_sequence=11, last_sequence=11"))
                    .isEqualTo(1);
            assertThat(jdbc.update("UPDATE ma_resource SET byte_length=?, sha256=?, inline_bytes=?"
                    + " WHERE resource_id='body'", newBody.length,
                    WorkspaceEvidenceResources.digest(newBody), newBody)).isEqualTo(1);
            assertThat(jdbc.update("UPDATE ma_public_event SET data_json=? WHERE event_id='event-1'",
                    "{\"marker\":\"NEW\"}")).isEqualTo(1);
        }));

        var before = read(fixture, true);
        assertThat(before.coveredSequence()).isEqualTo(10);
        assertThat(before.items()).singleElement().satisfies(item -> {
            assertThat(item.lastSequence()).isEqualTo(10);
            assertThat(item.status()).isEqualTo("in_progress");
            assertThat(item.content()).extracting(ItemPartRecord::text).containsExactly("OLD BODY");
        });
        assertThat(before.events()).singleElement()
                .satisfies(event -> assertThat(event.data()).containsEntry("marker", "OLD"));
        assertThat(fixture.sessionSqls).singleElement().satisfies(sql -> assertThat(sql)
                .contains("LEFT JOIN ma_message m ON 1 = 0", "LEFT JOIN ma_resource r ON 1 = 0",
                        "LEFT JOIN ma_public_event e ON 1 = 0", "LEFT JOIN ma_turn t ON 1 = 0"));

        var plain = fixture.reader.execute(status -> fixture.store.requireSession(
                HistoryPageSnapshotFixture.TENANT, HistoryPageSnapshotFixture.SESSION));
        assertThat(plain.sessionId()).isEqualTo(HistoryPageSnapshotFixture.SESSION);
        assertThat(fixture.sessionSqls).hasSize(2);
        assertThat(fixture.sessionSqls.get(1)).contains("LEFT JOIN ma_event_stream es")
                .doesNotContain("LEFT JOIN ma_message m", "LEFT JOIN ma_resource r",
                        "LEFT JOIN ma_public_event e", "LEFT JOIN ma_turn t");

        var after = read(fixture, true);
        assertThat(after.coveredSequence()).isEqualTo(11);
        assertThat(after.items()).singleElement().satisfies(item -> {
            assertThat(item.lastSequence()).isEqualTo(11);
            assertThat(item.status()).isEqualTo("completed");
            assertThat(item.content()).extracting(ItemPartRecord::text).containsExactly("NEW BODY!");
        });
        assertThat(after.events()).singleElement()
                .satisfies(event -> assertThat(event.data()).containsEntry("marker", "NEW"));

        fixture.jdbc.update("UPDATE ma_message SET last_sequence=12");
        assertThatThrownBy(() -> read(fixture, true))
                .isInstanceOf(IllegalStateException.class).hasMessage("Message projection differs from its progress.");
    }

    @Test
    void nonH2SessionLookupKeepsSqlWithoutSnapshotJoins() {
        var h2 = new JdbcDataSource();
        h2.setURL("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(h2);
        var source = new MySqlEmulatingDataSource(h2);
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

    private static MessagePage read(HistoryPageSnapshotFixture fixture, boolean backward) {
        return fixture.reader.execute(status -> fixture.store.findMessagePage(
                HistoryPageSnapshotFixture.TENANT, HistoryPageSnapshotFixture.SESSION, null, 1, backward));
    }
}
