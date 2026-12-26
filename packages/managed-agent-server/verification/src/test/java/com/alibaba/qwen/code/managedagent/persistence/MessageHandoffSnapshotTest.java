package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels.ItemPartRecord;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class MessageHandoffSnapshotTest {
    private static final String TENANT = HistoryPageSnapshotFixture.TENANT;
    private static final String SESSION = HistoryPageSnapshotFixture.SESSION;
    private static final String TURN = HistoryPageSnapshotFixture.TURN;
    private static final String ITEM = HistoryPageSnapshotFixture.ITEM;

    @Test
    void firstPageReadsItemBodyEventTurnAndProgressFromOneSnapshot() throws Exception {
        var fixture = new HistoryPageSnapshotFixture();
        fixture.seedSession();
        fixture.seedStream(10, 10);
        fixture.seedTurn(TURN, "RUNNING");
        fixture.seedResource("body", "OLD BODY");
        fixture.seedMessage(ITEM, TURN, "in_progress", 3, 10, "body");
        fixture.seedEvent(4, "event-1", TURN, "turn.completed", "{\"usage\":{\"inputTokens\":100}}");
        byte[] newBody = HistoryPageSnapshotFixture.parts("NEW BODY!");
        fixture.afterQuery("FROM ma_session", () -> fixture.writer.executeWithoutResult(status -> {
            var jdbc = fixture.jdbc;
            assertThat(jdbc.update("UPDATE ma_message SET last_sequence=11, item_status='completed'"))
                    .isEqualTo(1);
            assertThat(jdbc.update("UPDATE ma_event_stream SET covered_sequence=11, last_sequence=11"))
                    .isEqualTo(1);
            assertThat(jdbc.update("UPDATE ma_turn SET status='COMPLETED' WHERE turn_id=?", TURN))
                    .isEqualTo(1);
            assertThat(jdbc.update("UPDATE ma_resource SET byte_length=?, sha256=?, inline_bytes=?"
                    + " WHERE resource_id='body'", newBody.length,
                    WorkspaceEvidenceResources.digest(newBody), newBody)).isEqualTo(1);
            assertThat(jdbc.update("UPDATE ma_public_event SET data_json=? WHERE event_id='event-1'",
                    "{\"usage\":{\"inputTokens\":200}}")).isEqualTo(1);
        }));

        var before = fixture.reader.execute(status -> fixture.store.findMessageHandoffPage(
                TENANT, SESSION, null, 10));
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

        var after = fixture.reader.execute(status -> fixture.store.findMessageHandoffPage(
                TENANT, SESSION, null, 10));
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

    @Test
    void cursorPageKeepsItsSnapshotWhenWriterCommitsAfterProgress() throws Exception {
        var fixture = new HistoryPageSnapshotFixture();
        fixture.seedSession();
        fixture.seedStream(10, 10);
        fixture.seedInlineMessage("item-a", "turn-a", "in_progress", 3, 10, "FIRST ITEM");
        fixture.seedInlineMessage("item-b", "turn-b", "in_progress", 5, 10, "OLD BODY");

        var first = fixture.reader.execute(status -> fixture.store.findMessageHandoffPage(
                TENANT, SESSION, null, 1));
        assertThat(first.coveredSequence()).isEqualTo(10);
        assertThat(first.items()).singleElement()
                .satisfies(item -> assertThat(item.itemId()).isEqualTo("item-a"));
        assertThat(first.hasMore()).isTrue();
        assertThat(first.nextCursor()).isNotNull();

        fixture.afterQuery("FROM ma_event_stream s", () -> fixture.writer.executeWithoutResult(status -> {
            assertThat(fixture.jdbc.update("UPDATE ma_message SET last_sequence=11, item_status='completed'"
                    + " WHERE item_id='item-b'")).isEqualTo(1);
            assertThat(fixture.jdbc.update("UPDATE ma_event_stream SET covered_sequence=11, last_sequence=11"))
                    .isEqualTo(1);
        }));

        var second = fixture.reader.execute(status -> fixture.store.findMessageHandoffPage(
                TENANT, SESSION, first.nextCursor(), 1));
        assertThat(second.coveredSequence()).isEqualTo(10);
        assertThat(second.lastSequence()).isEqualTo(10);
        assertThat(second.hasMore()).isFalse();
        assertThat(second.items()).singleElement().satisfies(item -> {
            assertThat(item.itemId()).isEqualTo("item-b");
            assertThat(item.lastSequence()).isEqualTo(10);
            assertThat(item.status()).isEqualTo("in_progress");
            assertThat(item.content()).extracting(ItemPartRecord::text).containsExactly("OLD BODY");
        });

        var fresh = fixture.reader.execute(status -> fixture.store.findMessageHandoffPage(
                TENANT, SESSION, null, 1));
        assertThat(fresh.coveredSequence()).isEqualTo(11);
        assertThat(fresh.lastSequence()).isEqualTo(11);
    }
}
