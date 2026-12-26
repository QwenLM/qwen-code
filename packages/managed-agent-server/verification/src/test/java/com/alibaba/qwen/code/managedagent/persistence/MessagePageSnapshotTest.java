package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MessagePage;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class MessagePageSnapshotTest {
    private static final String TENANT = HistoryPageSnapshotFixture.TENANT;
    private static final String SESSION = HistoryPageSnapshotFixture.SESSION;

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

        var plain = fixture.reader.execute(status -> fixture.store.requireSession(TENANT, SESSION));
        assertThat(plain.sessionId()).isEqualTo(SESSION);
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
    void nonH2SessionLookupKeepsSqlWithoutSnapshotJoins() throws Exception {
        var fixture = new HistoryPageSnapshotFixture(
                new MySqlEmulatingDataSource(HistoryPageSnapshotFixture.inMemoryH2Source()));
        fixture.seedSession();
        fixture.seedStream(3, 3);
        fixture.seedInlineMessage("item", "turn", "completed", 1, 3, "COMPLETE BODY");

        var page = fixture.reader.execute(status -> fixture.store.findMessagePage(
                TENANT, SESSION, null, 1, true));
        assertThat(page.items()).singleElement().satisfies(item -> assertThat(item.itemId()).isEqualTo("item"));
        var handoff = fixture.reader.execute(status -> fixture.store.findMessageHandoffPage(
                TENANT, SESSION, null, 1));
        assertThat(handoff.items()).singleElement().satisfies(item -> assertThat(item.itemId()).isEqualTo("item"));
        assertThat(fixture.sessionSqls).hasSize(2).allSatisfy(sql -> assertThat(sql)
                .contains("LEFT JOIN ma_event_stream es")
                .doesNotContain("LEFT JOIN ma_message m", "LEFT JOIN ma_resource r",
                        "LEFT JOIN ma_public_event e", "LEFT JOIN ma_turn t"));
    }

    @Test
    void cursorPageKeepsItsSnapshotWhenWriterCommitsAfterProgress() throws Exception {
        var fixture = new HistoryPageSnapshotFixture();
        fixture.seedSession();
        fixture.seedStream(10, 10);
        fixture.seedInlineMessage("item-a", "turn-a", "in_progress", 3, 10, "FIRST ITEM");
        fixture.seedInlineMessage("item-b", "turn-b", "in_progress", 5, 10, "OLD BODY");

        var first = forward(fixture, null);
        assertThat(first.coveredSequence()).isEqualTo(10);
        assertThat(first.items()).singleElement()
                .satisfies(item -> assertThat(item.itemId()).isEqualTo("item-a"));
        assertThat(first.hasMore()).isTrue();
        assertThat(first.nextCursor()).isNotNull();

        fixture.afterQuery("FROM ma_event_stream", () -> fixture.writer.executeWithoutResult(status -> {
            assertThat(fixture.jdbc.update("UPDATE ma_message SET last_sequence=11, item_status='completed'"
                    + " WHERE item_id='item-b'")).isEqualTo(1);
            assertThat(fixture.jdbc.update("UPDATE ma_event_stream SET covered_sequence=11, last_sequence=11"))
                    .isEqualTo(1);
        }));

        var second = forward(fixture, first.nextCursor());
        assertThat(second.coveredSequence()).isEqualTo(10);
        assertThat(second.throughSequence()).isEqualTo(10);
        assertThat(second.hasMore()).isFalse();
        assertThat(second.items()).singleElement().satisfies(item -> {
            assertThat(item.itemId()).isEqualTo("item-b");
            assertThat(item.lastSequence()).isEqualTo(10);
            assertThat(item.status()).isEqualTo("in_progress");
            assertThat(item.content()).extracting(ItemPartRecord::text).containsExactly("OLD BODY");
        });

        var fresh = forward(fixture, first.nextCursor());
        assertThat(fresh.coveredSequence()).isEqualTo(11);
        assertThat(fresh.items()).singleElement().satisfies(item -> {
            assertThat(item.itemId()).isEqualTo("item-b");
            assertThat(item.lastSequence()).isEqualTo(11);
            assertThat(item.status()).isEqualTo("completed");
        });
    }

    private static MessagePage read(HistoryPageSnapshotFixture fixture, boolean backward) {
        return fixture.reader.execute(status -> fixture.store.findMessagePage(
                TENANT, SESSION, null, 1, backward));
    }

    private static MessagePage forward(HistoryPageSnapshotFixture fixture, String cursor) {
        return fixture.reader.execute(status -> fixture.store.findMessagePage(
                TENANT, SESSION, cursor, 1, false));
    }
}
