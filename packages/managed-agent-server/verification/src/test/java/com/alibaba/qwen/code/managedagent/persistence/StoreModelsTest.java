package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.SessionPrincipal;
import com.alibaba.qwen.code.managedagent.model.StoreModels.CommandRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

class StoreModelsTest {
    // withStatus re-invokes the canonical constructor positionally, so a
    // dropped component between two same-typed neighbours still compiles and
    // silently shifts every later argument. Build a record with a distinct
    // value per component and pin each one through the projection.
    @Test
    void withStatusCarriesEveryComponent() {
        ContextBinding workspace = new ContextBinding("tenant-carry",
                "ws-carry", 3, "storage-carry", ".", "config-carry", 4);
        SessionRecord session = new SessionRecord("tenant-carry",
                "session-carry", "agent-carry", "revision-carry",
                "title-carry", "ACTIVE", "boot-carry", "epoch-carry", 11L,
                12L, 13L, 14L, 15L, 16L, 17L, workspace, "approval-carry",
                "profile-carry", "digest-carry");

        SessionRecord projected = session.withStatus("CLOSED");

        assertThat(projected.status()).isEqualTo("CLOSED");
        assertThat(projected.tenantId()).isEqualTo("tenant-carry");
        assertThat(projected.sessionId()).isEqualTo("session-carry");
        assertThat(projected.agentId()).isEqualTo("agent-carry");
        assertThat(projected.agentRevision()).isEqualTo("revision-carry");
        assertThat(projected.title()).isEqualTo("title-carry");
        assertThat(projected.harnessBootId()).isEqualTo("boot-carry");
        assertThat(projected.harnessEventEpoch()).isEqualTo("epoch-carry");
        assertThat(projected.harnessLastEventId()).isEqualTo(11L);
        assertThat(projected.lastSequence()).isEqualTo(12L);
        assertThat(projected.replayFloorSequence()).isEqualTo(13L);
        assertThat(projected.createdAt()).isEqualTo(14L);
        assertThat(projected.updatedAt()).isEqualTo(15L);
        assertThat(projected.deletedAt()).isEqualTo(16L);
        assertThat(projected.version()).isEqualTo(17L);
        assertThat(projected.workspace()).isSameAs(workspace);
        assertThat(projected.approvalMode()).isEqualTo("approval-carry");
        assertThat(projected.toolProfile()).isEqualTo("profile-carry");
        assertThat(projected.agentDefinitionDigest())
                .isEqualTo("digest-carry");
    }

    // The recorder half of every command replay gate. A stamped receipt
    // answers only its recorder; the UNATTRIBUTED stamp answers nobody, so
    // a server-keyed command stays on the creator gate. A missing stamp
    // cannot identify a recorder.
    @Test
    void admitsReplayByFollowsTheRecorderStamp() {
        byte[] recorder = ManagedWorkspaceRegistry.actorKey("tenant", "actor-a");

        assertThat(command(recorder).admitsReplayBy("actor-a", null)).isTrue();
        assertThat(command(recorder).admitsReplayBy("actor-b", null)).isFalse();
        assertThat(command(recorder).admitsReplayBy("bad\nactor", null)).isFalse();
        assertThat(command(recorder).admitsReplayBy(null, null)).isFalse();

        assertThat(command(ManagedReceipts.UNATTRIBUTED).admitsReplayBy("actor-a", null))
                .isFalse();
        assertThat(command(ManagedReceipts.UNATTRIBUTED).admitsReplayBy(null, null))
                .isFalse();

        assertThat(command(null).admitsReplayBy("actor-b", null)).isFalse();
        assertThat(command(null).admitsReplayBy(null, null)).isFalse();
    }

    // A rolling deploy replays through either twin: a raw-twin receipt must
    // answer the same caller carrying a principal, and a principal-twin
    // receipt must answer the same caller carrying only the raw actor id.
    @Test
    void admitsReplayByAcceptsEitherRecordingEncoding() {
        SessionPrincipal principal = SessionPrincipal.ofUser("tenant", "actor-a");
        byte[] rawStamp = ManagedWorkspaceRegistry.actorKey("tenant", "actor-a");
        byte[] principalStamp = principal.receiptActorKey();

        assertThat(command(rawStamp).admitsReplayBy(null, principal)).isTrue();
        assertThat(command(rawStamp).admitsReplayBy("actor-a", principal)).isTrue();
        assertThat(command(rawStamp).admitsReplayBy(null,
                SessionPrincipal.ofUser("tenant", "actor-b"))).isFalse();

        assertThat(command(principalStamp).admitsReplayBy("actor-a", null)).isTrue();
        assertThat(command(principalStamp).admitsReplayBy("actor-b", null)).isFalse();
        assertThat(command(principalStamp).admitsReplayBy(null, null)).isFalse();

        // Only the exact principal encoding admits; a raw caller never
        // decodes a stamp whose user it does not name, and neither the
        // raw stamp nor an arbitrary byte string decodes as a principal.
        assertThat(SessionPrincipal.replayUserId(null)).isNull();
        assertThat(SessionPrincipal.replayUserId(new byte[0])).isNull();
        assertThat(SessionPrincipal.replayUserId(rawStamp)).isNull();
        assertThat(SessionPrincipal.replayUserId(principalStamp))
                .isEqualTo("actor-a");
        assertThat(SessionPrincipal.replayUserId(new byte[] {(byte) 0xc3, 0, '0', 0}))
                .isNull();

        byte[] withSubject = SessionPrincipal.of("tenant", "actor-a", "subject")
                .receiptActorKey();
        assertThat(command(withSubject).admitsReplayBy("actor-a", null)).isFalse();
        assertThat(command(withSubject).admitsReplayBy(null,
                SessionPrincipal.of("tenant", "actor-a", "subject"))).isTrue();
    }

    @Test
    void aReceiptStampFitsTheLargestPrincipalComponents() {
        byte[] stamp = SessionPrincipal.of("tenant", "界".repeat(512),
                "界".repeat(512)).receiptActorKey();
        assertThat(stamp).hasSize(3075);
    }

    // Every command receipt this build writes carries a recorder column: an
    // actor-less insert stores the zero-byte UNATTRIBUTED stamp.
    @Test
    void anActorlessCommandReceiptIsStampedUnattributed() {
        var data = new DriverManagerDataSource("jdbc:h2:mem:receipt-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(data);
        var jdbc = new ManagedSchemaJdbcTemplate(data);
        ManagedReceipts.insertCommand(jdbc, "tenant", "CANCEL_TURN", "server-keyed",
                "digest", "session", "turn", "COMPLETED", null, 1);
        ManagedReceipts.insertCommand(jdbc, "tenant", "SUBMIT_TURN", "stamped",
                "digest", "session", "turn", "COMPLETED", null,
                ManagedWorkspaceRegistry.actorKey("tenant", "actor-a"), 1);

        byte[] unattributed = ManagedReceipts.command(jdbc, "tenant",
                "CANCEL_TURN", "server-keyed", false).actorKey();
        byte[] stamped = ManagedReceipts.command(jdbc, "tenant",
                "SUBMIT_TURN", "stamped", false).actorKey();

        assertThat(unattributed).isNotNull().isEmpty();
        assertThat(command(unattributed).admitsReplayBy("actor-b", null)).isFalse();
        assertThat(stamped).isEqualTo(
                ManagedWorkspaceRegistry.actorKey("tenant", "actor-a"));
    }

    private static CommandRecord command(byte[] actorKey) {
        return new CommandRecord("tenant", "RENAME_SESSION", "key",
                "digest", "session", null, "COMPLETED", "ACTIVE", actorKey,
                1L, 1L);
    }
}
